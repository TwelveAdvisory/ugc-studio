# UGC Studio

Raymond's UGC campaign app: scripts, video tracking, payouts, invoices, and an editing queue for the editor.

- **Owner** (`OWNER_EMAILS`): the full app at `/`.
- **Editor** (`EDITOR_EMAILS`): only the editing queue at `/editor`. No earnings, campaigns, invoices or settings.
- Sign-in is handled by **Cloudflare Access** (one-time code by email). The app never stores passwords.
- Data lives in **D1** (`DB`), video files in **R2** (`MEDIA`), uploaded in 20 MB pieces so any file size works.

## Settings (Cloudflare dashboard → this Worker → Settings → Variables and secrets)

| Name | Example | What it is |
| --- | --- | --- |
| `OWNER_EMAILS` | `raymond@…` | Emails with full access, comma-separated |
| `EDITOR_EMAILS` | `editor@…` | Emails that only see the editing queue |
| `ACCESS_TEAM` | `twelve` | Your Cloudflare Zero Trust team name |
| `ACCESS_AUD` | `4f…` | The Access application's audience (AUD) tag |

Without valid Access settings the app refuses everyone (fail-closed).

## Local development

```
npm install
npx wrangler dev   # uses .dev.vars: DEV_EMAIL + ALLOW_DEV=yes-local-only (never set these in production)
```

## Moving data across

In the app: Campaigns and settings → **Import data file** (JSON with `collections`), and **Download backup** to export everything.
