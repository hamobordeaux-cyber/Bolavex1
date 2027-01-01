# Cloudflare Pages Deployment Guide — BolaVex

## 1. Upload Extracted Files to GitHub Root (CRITICAL)
Do **NOT** upload a `.zip` file to GitHub.
Upload the **contents** of this folder directly to the root of your repository so that GitHub contains:
- `wrangler.toml`
- `dist/` (`index.html`, `bolavex.html`, `manifest.webmanifest`, `sw.js`, `icon.svg`)
- `functions/`
- `workers/`
- `firebase/`

## 2. Cloudflare Pages Build Settings
- **Root directory:** `/` (default)
- **Build command:** *(leave empty)*
- **Build output directory:** `dist`
- **Functions directory:** `functions` (auto-detected)

## 3. Rotate & Add Server Secrets
In **Cloudflare Dashboard → Pages → Settings → Environment variables (Encrypted / Secrets)**:
- `FOOTBALL_DATA_TOKEN` = `<your rotated football-data.org token>`
- `GEMINI_API_KEY` = `<your rotated Google AI Studio key>`
- `ADMIN_API_SECRET` = `<long random secret protecting POST /api/admin/draft>`

## 4. Deploy Auto-News Cron Worker (Optional, Separate)
`workers/auto-news` is a standalone Cloudflare Worker that runs every 6 hours:
```bash
cd workers/auto-news
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put FOOTBALL_DATA_TOKEN
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
npx wrangler deploy
```

## 5. Live API Mode & PWA
- `window.BV_API_MODE = 'live';` is already enabled in `dist/index.html` and `dist/bolavex.html`.
- If an API request fails or secrets are not set yet, the app falls back gracefully to offline demo data (`BV.MOCK`).
- Service worker `/sw.js` and `manifest.webmanifest` are registered automatically on HTTP/HTTPS.
