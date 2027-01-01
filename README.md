# BolaVex — Complete Automated Launch Package

## Included Files
- `dist/bolavex.html` — Single-file frontend web app (Firebase `bolavex-dev-722d4` config, live `/api/*` + demo fallback).
- `dist/manifest.webmanifest`, `dist/icon.svg`, `dist/sw.js` — PWA assets.
- `functions/_provider/football-data.js` — `football-data.org` v4 adapter with all 12 free-tier leagues (`PL`, `PD`, `BL1`, `SA`, `FL1`, `CL`, `DED`, `PPL`, `ELC`, `BSA`, `EC`, `WC`).
- `functions/api/*` — Complete proxy API (`matches`, `match`, `standings`, `leagues`, `teams`, `broadcasts`, `articles`, `admin/draft`).
- `workers/auto-news/index.js` & `wrangler.toml` — Automated Cron Worker (every 6h): uses Gemini with Google Search grounding + `football-data.org` context to write exclusive **team & player** articles (FR/EN) with `source_urls` and `image_prompt`, saving directly to Firestore (`bolavex-dev-722d4/articles`) — **no manual admin page required**.
- `firebase/firestore.rules` & `firebase/README_SETUP.md` — Firestore security rules and setup.
- `specs/002-data-launch/research.md` — Provider research and free-tier limits.
- `wrangler.toml`, `.dev.vars.example`, `.gitignore`, `deploy/CLOUDFLARE_DEPLOY.md`.

> **Security:** Never hardcode `FOOTBALL_DATA_TOKEN`, `GEMINI_API_KEY`, or `FIRESTORE_ADMIN_TOKEN`. Rotate keys before adding them as Cloudflare Secrets.
