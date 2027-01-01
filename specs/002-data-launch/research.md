# Research: Football Data Provider & AI Drafting (`specs/002-data-launch`)

## Selected Sports Data Provider
- **Provider:** `football-data.org` (v4 REST API)
- **Base URL:** `https://api.football-data.org/v4`
- **Auth Header:** `X-Auth-Token` (stored strictly in server environment as `env.FOOTBALL_DATA_TOKEN`)
- **Direct browser calls:** **Not allowed (CORS & security).** All requests MUST go through Cloudflare Pages Functions (`functions/_provider/football-data.js`).

## Endpoints Used
| Feature | Endpoint | Cache TTL |
|---|---|---|
| Daily matches | `GET /matches?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD` | 30s |
| Match detail | `GET /matches/{id}` | 20s |
| Standings | `GET /competitions/{code}/standings` | 120s |
| Competitions | `GET /competitions` | 3600s |

## Free Tier Limitations to Verify Before Production
- **Rate limit:** 10 requests/minute on free plan (mitigate with Cloudflare Cache headers / KV cache).
- **Competitions:** Limited subset of major European leagues on free tier (e.g., PL, PD, BL1, SA, FL1, CL).
- **Missing fields on free tier:** Broadcasters (TV channels), detailed live lineups, xG, and granular minute-by-minute events may require a paid tier or separate provider.
- **Commercial licensing:** Confirm `football-data.org` Terms of Service before monetizing or scaling traffic.

## AI Drafting Provider (Server-Side Only)
- **Provider:** Google Gemini API (`gemini-2.5-flash`)
- **Endpoint:** `functions/api/admin/draft.js`
- **Auth:** `env.GEMINI_API_KEY` (Cloudflare Pages Secret only — never shipped to browser).
- **Editorial guardrail:** Drafts return `reviewRequired: true` and must pass human review / fact-checking before publication.

## Cloud Sync (Client-Side Public Config)
- **Project:** Firebase `bolavex-dev-722d4`
- **Usage:** Public web `firebaseConfig` in frontend only; Firestore access restricted by `firebase/firestore.rules`.
- **Fallback:** Local storage / in-memory fallback when offline or unconfigured.

## Free-Tier Competitions Configured (`FREE_TIER_COMPETITIONS`)
`PL`, `PD`, `BL1`, `SA`, `FL1`, `CL`, `DED`, `PPL`, `ELC`, `BSA`, `EC`, `WC`

## Editorial Gemini Strategy
`functions/api/admin/draft.js` generates exclusive **team**, **player**, and **club news** articles (FR/EN) in structured JSON (`title`, `excerpt`, `body`, `tags`), strictly excluding match reports and requiring verified facts.
