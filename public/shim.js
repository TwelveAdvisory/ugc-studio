// Lets the UGC Studio page run on its own server: provides the same claude.use(...) API
// the page was built on (db, user, assets, downloads), backed by this app's /api.
(() => {
  async function api(path, opts = {}) {
    const r = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
    if (!r.ok) {
      let msg = r.statusText;
      try { msg = (await r.json()).error || msg; } catch (e) {}
      const err = new Error(msg);
      err.code = r.status === 401 || r.status === 403 ? 'revoked' : r.status === 413 ? 'quota_exceeded' : r.status === 400 ? 'invalid_argument' : 'unavailable';
      throw err;
    }
    return r.json();
  }
  window.ugcApi = api;

  let me = null;
  const meP = api('/api/me').then((m) => (me = m)).catch(() => null);

  // --- db: collections and documents, refreshed every 20 s and after every change ---
  const listeners = new Set();
  let timer = null;
  const refreshAll = () => { for (const run of listeners) run(); };
  const soon = () => setTimeout(refreshAll, 250);
  const ensureTimer = () => { if (!timer) timer = setInterval(() => { if (!document.hidden) refreshAll(); }, 20000); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAll(); });
  const snap = (id, data) => ({ id, exists: data != null, data: () => (data == null ? undefined : data), metadata: { fromCache: false, hasPendingWrites: false } });
  const enc = encodeURIComponent;

  function docRef(path) {
    const i = path.indexOf('/');
    const coll = path.slice(0, i), id = path.slice(i + 1);
    const ref = {
      id, path,
      async get() { const r = await api(`/api/c/${coll}/${enc(id)}`); return snap(id, r.data); },
      async set(data) { await api(`/api/c/${coll}/${enc(id)}`, { method: 'PUT', body: JSON.stringify(data) }); soon(); },
      async update(data) { const cur = (await ref.get()).data(); if (!cur) { const e = new Error('Missing'); e.code = 'invalid_argument'; throw e; } await ref.set({ ...cur, ...data }); },
      async delete() { await api(`/api/c/${coll}/${enc(id)}`, { method: 'DELETE' }); soon(); },
      onSnapshot(next, err) {
        let last = '';
        const run = async () => { try { const s = await ref.get(); const k = JSON.stringify(s.data() ?? null); if (k !== last) { last = k; next(s); } } catch (e) { if (err) err(e); } };
        listeners.add(run); run(); ensureTimer();
        return () => listeners.delete(run);
      },
    };
    return ref;
  }
  function collRef(coll) {
    const ref = {
      path: coll,
      doc: (id) => docRef(`${coll}/${id || (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36))}`),
      async get() { const rows = await api(`/api/c/${coll}`); const docs = rows.map((r) => snap(r.id, r.data)); return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [] }; },
      async add(data) { const d = ref.doc(); await d.set(data); return d; },
      onSnapshot(next, err) {
        let last = '';
        const run = async () => { try { const s = await ref.get(); const k = JSON.stringify(s.docs.map((d) => [d.id, d.data()])); if (k !== last) { last = k; next(s); } } catch (e) { if (err) err(e); } };
        listeners.add(run); run(); ensureTimer();
        return () => listeners.delete(run);
      },
    };
    return ref;
  }
  const db = { collection: collRef, doc: docRef };

  // --- uploads to the app's file storage, any size, in 20 MB pieces ---
  const CHUNK = 20 * 1024 * 1024;
  async function upload(file, { kind = 'asset', videoId = '', onProgress } = {}) {
    const s = await api('/api/up/start', { method: 'POST', body: JSON.stringify({ name: file.name, type: file.type, size: file.size, kind, videoId }) });
    const total = Math.max(1, Math.ceil(file.size / CHUNK));
    const parts = [];
    try {
      for (let n = 1; n <= total; n++) {
        const piece = file.slice((n - 1) * CHUNK, n * CHUNK);
        let ok = false, lastErr;
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
          try {
            const r = await fetch(`/api/up/part?key=${enc(s.key)}&uploadId=${enc(s.uploadId)}&n=${n}`, { method: 'PUT', body: piece, credentials: 'same-origin' });
            if (!r.ok) throw new Error(`Upload stopped (${r.status})`);
            parts.push(await r.json()); ok = true;
          } catch (e) { lastErr = e; await new Promise((res) => setTimeout(res, 1500 * (attempt + 1))); }
        }
        if (!ok) throw lastErr;
        if (onProgress) onProgress(n / total);
      }
      await api('/api/up/complete', { method: 'POST', body: JSON.stringify({ key: s.key, uploadId: s.uploadId, parts }) });
    } catch (e) {
      api('/api/up/abort', { method: 'POST', body: JSON.stringify({ key: s.key, uploadId: s.uploadId }) }).catch(() => {});
      throw e;
    }
    return { id: s.key, url: `/_blob/${s.key}`, sizeBytes: file.size, contentType: file.type };
  }
  window.ugcUpload = upload;

  const assets = { upload: (blob) => upload(blob, { kind: 'shot' }), async list() { return { assets: [], usage: {} }; }, async delete() {} };

  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const u = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = u; a.download = filename || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 10000);
      return { status: 'saved' };
    },
  };

  const user = { async id() { await meP; return me ? me.email : null; }, async role() { await meP; return me ? me.role : null; } };

  window.claude = {
    async use(name) {
      await meP;
      if (!me) return null;
      return { db, assets, downloads, user }[name] || null;
    },
  };
})();
