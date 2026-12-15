// UGC Studio — Cloudflare Worker
// Serves the app, checks who is signed in (Cloudflare Access), stores data in D1 and video files in R2.
//
// Roles come from two settings (Cloudflare dashboard → Worker → Settings → Variables):
//   OWNER_EMAILS  = your email(s), comma-separated  → full app
//   EDITOR_EMAILS = your editor's email(s)          → editing queue only
// Access settings: ACCESS_TEAM (team name, e.g. "twelve") and ACCESS_AUD (the Access app's audience tag).

const COLLECTIONS = new Set(['campaigns', 'formats', 'scripts', 'videos', 'invoices', 'settings', 'refs']);
const QUEUE_STATUSES = ['Filmed', 'Editing', 'Changes requested'];
const EDITOR_PAGES = new Set(['/editor', '/editor.html', '/shim.js', '/favicon.ico']);
const CHUNK_MAX = 95 * 1024 * 1024;

let schemaReady = false;
async function init(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS docs (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (coll, id))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS files (key TEXT PRIMARY KEY, name TEXT, type TEXT, size INTEGER, by_email TEXT, created INTEGER)'),
  ]);
  schemaReady = true;
}

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const deny = (msg = 'Not allowed', s = 403) => json({ error: msg }, s);

// ---------- sign-in check (Cloudflare Access JWT) ----------
let certs = { at: 0, keys: null };
const b64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const dec = (u8) => JSON.parse(new TextDecoder().decode(u8));
async function signedInEmail(req, env) {
  if (env.DEV_EMAIL && env.ALLOW_DEV === 'yes-local-only') return env.DEV_EMAIL.toLowerCase(); // local `wrangler dev` only
  const tok = req.headers.get('cf-access-jwt-assertion');
  if (!tok || !env.ACCESS_TEAM || !env.ACCESS_AUD) return null;
  const [h, p, s] = tok.split('.');
  if (!h || !p || !s) return null;
  let head, pay;
  try { head = dec(b64u(h)); pay = dec(b64u(p)); } catch { return null; }
  if (!certs.keys || Date.now() - certs.at > 3600e3) {
    const r = await fetch(`https://${env.ACCESS_TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`);
    if (!r.ok) return null;
    certs = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = certs.keys.find((k) => k.kid === head.kid);
  if (!jwk) { certs.at = 0; return null; }
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(s), new TextEncoder().encode(`${h}.${p}`));
  const aud = Array.isArray(pay.aud) ? pay.aud : [pay.aud];
  if (!ok || !aud.includes(env.ACCESS_AUD) || !pay.exp || pay.exp * 1000 < Date.now()) return null;
  return String(pay.email || '').toLowerCase() || null;
}
const emails = (v) => String(v || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
function roleOf(email, env) {
  if (!email) return null;
  if (emails(env.OWNER_EMAILS).includes(email)) return 'owner';
  if (emails(env.EDITOR_EMAILS).includes(email)) return 'editor';
  return null;
}

// ---------- data helpers ----------
async function listDocs(env, coll) {
  const { results } = await env.DB.prepare('SELECT id, data, updated FROM docs WHERE coll = ?').bind(coll).all();
  return results.map((r) => ({ id: r.id, data: JSON.parse(r.data), updated: r.updated }));
}
async function getDoc(env, coll, id) {
  const r = await env.DB.prepare('SELECT data FROM docs WHERE coll = ? AND id = ?').bind(coll, id).first();
  return r ? JSON.parse(r.data) : null;
}
async function putDoc(env, coll, id, data) {
  await env.DB.prepare('INSERT INTO docs (coll, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(coll, id) DO UPDATE SET data = excluded.data, updated = excluded.updated')
    .bind(coll, id, JSON.stringify(data), Date.now()).run();
}
const validId = (s) => typeof s === 'string' && /^[A-Za-z0-9_.:@+~-]{1,200}$/.test(s);

// What the editor is allowed to see: no money, no campaigns' pay settings, no invoices.
async function editorQueue(env) {
  const [videos, scripts, formats, campaigns, refs] = await Promise.all(['videos', 'scripts', 'formats', 'campaigns', 'refs'].map((c) => listDocs(env, c)));
  const byId = (arr) => Object.fromEntries(arr.map((x) => [x.id, x.data]));
  const S = byId(scripts), F = byId(formats), C = byId(campaigns);
  const since = Date.now() - 14 * 864e5;
  return videos
    .filter((v) => QUEUE_STATUSES.includes(v.data.status) || (v.data.status === 'Edited' && (v.data.editedAt || 0) > since))
    .map((v) => {
      const d = v.data, s = S[d.scriptId] || {}, f = F[d.formatId] || {};
      return {
        id: v.id, code: d.code || '', title: d.title || '', status: d.status, campaign: (C[d.campaignId] || {}).name || '',
        raw: d.raw || '', rawFile: d.rawFile || null, draftFile: d.draftFile || null, editFile: d.editFile || null,
        editorNote: d.editorNote || '', editorReply: d.editorReply || '', editedAt: d.editedAt || null, due: d.editDue || '',
        script: { hook: s.hook || '', body: s.body || '', cta: s.cta || '', caption: s.caption || '' },
        format: { name: f.name || '', rules: f.rules || '', link: f.link || '' },
        refs: refs.filter((r) => r.data.formatId && r.data.formatId === d.formatId).map((r) => ({ title: r.data.title || '', url: r.data.url || '' })),
      };
    });
}

// ---------- uploads (R2 multipart, any size) ----------
const safeName = (n) => String(n || 'file').replace(/[^\w.-]+/g, '_').slice(-80);
async function canTouchFile(env, role, key) {
  if (role === 'owner') return true;
  const m = /^(raw|draft|edit)\/([^/]+)\//.exec(key);
  if (!m) return false;
  const v = await getDoc(env, 'videos', m[2]);
  return !!v && (QUEUE_STATUSES.includes(v.status) || v.status === 'Edited');
}

async function serveFile(req, env, key) {
  const range = req.headers.get('range');
  const obj = await env.MEDIA.get(key, range ? { range: req.headers } : {});
  if (!obj) return new Response('Not found', { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set('etag', obj.httpEtag);
  h.set('accept-ranges', 'bytes');
  h.set('cache-control', 'private, max-age=3600');
  const row = await env.DB.prepare('SELECT name FROM files WHERE key = ?').bind(key).first();
  if (row && new URL(req.url).searchParams.get('dl')) h.set('content-disposition', `attachment; filename="${safeName(row.name)}"`);
  if (range && obj.range) {
    const { offset = 0, length = obj.size - offset } = obj.range;
    h.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    h.set('content-length', String(length));
    return new Response(obj.body, { status: 206, headers: h });
  }
  h.set('content-length', String(obj.size));
  return new Response(obj.body, { headers: h });
}

// ---------- router ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    const email = await signedInEmail(req, env);
    const role = roleOf(email, env);

    if (!role) {
      if (path.startsWith('/api/') || path.startsWith('/_blob/')) return deny('Please sign in', 401);
      return new Response('<!doctype html><meta charset=utf-8><title>UGC Studio</title><body style="font:16px system-ui;background:#070B1A;color:#E8EEFF;display:grid;place-items:center;min-height:100vh;margin:0"><p>This account doesn\'t have access to UGC Studio. Ask the owner to add your email.</p>', { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    await init(env);

    try {
      if (path === '/api/me') return json({ email, role });

      // files
      if (path.startsWith('/_blob/')) {
        const key = decodeURIComponent(path.slice(7));
        if (!(await canTouchFile(env, role, key))) return deny();
        return serveFile(req, env, key);
      }
      if (path === '/api/up/start' && req.method === 'POST') {
        const b = await req.json();
        const kind = ['raw', 'draft', 'edit', 'cover', 'shot', 'asset', 'ref'].includes(b.kind) ? b.kind : 'asset';
        if (role === 'editor' && kind !== 'edit') return deny();
        const vid = validId(b.videoId) ? b.videoId : 'misc';
        if (role === 'editor') { const v = await getDoc(env, 'videos', vid); if (!v || !QUEUE_STATUSES.includes(v.status)) return deny(); }
        const key = `${kind}/${vid}/${Date.now()}-${safeName(b.name)}`;
        const mp = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: b.type || 'application/octet-stream' } });
        await env.DB.prepare('INSERT OR REPLACE INTO files (key, name, type, size, by_email, created) VALUES (?, ?, ?, ?, ?, ?)').bind(key, String(b.name || ''), String(b.type || ''), Number(b.size) || 0, email, Date.now()).run();
        return json({ key, uploadId: mp.uploadId });
      }
      if (path === '/api/up/part' && req.method === 'PUT') {
        const key = url.searchParams.get('key'), uploadId = url.searchParams.get('uploadId'), n = Number(url.searchParams.get('n'));
        if (!key || !uploadId || !(n >= 1 && n <= 10000)) return deny('Bad upload', 400);
        if (!(await canTouchFile(env, role, key))) return deny();
        const len = Number(req.headers.get('content-length') || 0);
        if (len > CHUNK_MAX) return deny('Chunk too large', 413);
        const part = await env.MEDIA.resumeMultipartUpload(key, uploadId).uploadPart(n, req.body);
        return json(part);
      }
      if (path === '/api/up/complete' && req.method === 'POST') {
        const b = await req.json();
        if (!(await canTouchFile(env, role, b.key))) return deny();
        await env.MEDIA.resumeMultipartUpload(b.key, b.uploadId).complete(b.parts);
        return json({ key: b.key });
      }
      if (path === '/api/up/abort' && req.method === 'POST') {
        const b = await req.json();
        if (!(await canTouchFile(env, role, b.key))) return deny();
        await env.MEDIA.resumeMultipartUpload(b.key, b.uploadId).abort();
        await env.DB.prepare('DELETE FROM files WHERE key = ?').bind(b.key).run();
        return json({ ok: true });
      }

      // editor
      if (path === '/api/queue' && req.method === 'GET') return json(await editorQueue(env));
      const qm = /^\/api\/queue\/([^/]+)$/.exec(path);
      if (qm && req.method === 'POST') {
        const id = decodeURIComponent(qm[1]);
        const v = await getDoc(env, 'videos', id);
        if (!v || !QUEUE_STATUSES.includes(v.status)) return deny('This video is no longer in the queue');
        const b = await req.json();
        if (b.action === 'start') v.status = 'Editing';
        else if (b.action === 'done') {
          if (!b.editFile || !String(b.editFile).startsWith(`edit/${id}/`)) return deny('Upload the finished edit first', 400);
          Object.assign(v, { status: 'Edited', editFile: b.editFile, editedAt: Date.now(), editedBy: email });
        } else return deny('Unknown action', 400);
        if (typeof b.reply === 'string') v.editorReply = b.reply.slice(0, 2000);
        await putDoc(env, 'videos', id, v);
        return json({ ok: true });
      }

      // owner-only data API
      if (path.startsWith('/api/')) {
        if (role !== 'owner') return deny();
        if (path === '/api/import' && req.method === 'POST') {
          const b = await req.json();
          let n = 0;
          for (const [coll, rows] of Object.entries(b.collections || {})) {
            if (!COLLECTIONS.has(coll) || !Array.isArray(rows)) continue;
            for (const r of rows) { if (!validId(r.id)) continue; const { id, ...data } = r; await putDoc(env, coll, id, data); n++; }
          }
          return json({ imported: n });
        }
        if (path === '/api/export' && req.method === 'GET') {
          const out = {};
          for (const c of COLLECTIONS) out[c] = (await listDocs(env, c)).map((d) => ({ id: d.id, ...d.data }));
          return json({ exportedAt: new Date().toISOString(), collections: out });
        }
        const m = /^\/api\/c\/([a-z]+)(?:\/([^/]+))?$/.exec(path);
        if (!m || !COLLECTIONS.has(m[1])) return deny('Not found', 404);
        const coll = m[1], id = m[2] ? decodeURIComponent(m[2]) : null;
        if (!id && req.method === 'GET') return json(await listDocs(env, coll));
        if (!id || !validId(id)) return deny('Bad id', 400);
        if (req.method === 'GET') return json({ id, data: await getDoc(env, coll, id) });
        if (req.method === 'PUT') {
          const body = await req.text();
          if (body.length > 256 * 1024) return deny('Too large', 413);
          const data = JSON.parse(body);
          if (!data || typeof data !== 'object' || Array.isArray(data)) return deny('Bad data', 400);
          await putDoc(env, coll, id, data);
          return json({ ok: true });
        }
        if (req.method === 'DELETE') { await env.DB.prepare('DELETE FROM docs WHERE coll = ? AND id = ?').bind(coll, id).run(); return json({ ok: true }); }
        return deny('Method not allowed', 405);
      }

      // pages
      if (role === 'editor') {
        if (path === '/' || path === '/index.html') return Response.redirect(new URL('/editor', url).toString(), 302);
        if (!EDITOR_PAGES.has(path)) return deny();
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      return json({ error: 'Something went wrong', detail: String(e && e.message || e) }, 500);
    }
  },
};
