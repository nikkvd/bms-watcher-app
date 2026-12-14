# BMS Show Watcher

A production-grade, deduplicated **BookMyShow** showtime monitoring platform with multi-channel instant alerts (**ntfy**, **Telegram**, **Webhooks**), built with **TypeScript, Node.js, Express, SQLite / Turso (libSQL), Playwright, Cheerio, and React**.

## Features

- **Deduplicated Polling (`watch_targets`):** Multiple subscribers watching the same BookMyShow URL and date share one target. The worker checks the page once per interval and fans out alerts to every matching subscriber concurrently.
- **Configurable Checker Engines:**
  - `http` — Lightweight `fetch` + Cheerio HTML parser (optimized for 512 MB free cloud tiers like Render, with optional `SCRAPER_API_KEY` / `ZENROWS_API_KEY` support).
  - `playwright` — Full headless Chromium browser with asset blocking (`image`, `font`, `media` aborted) and optional rotating `PROXY_URLS`.
  - `auto` — Tries `http` first and automatically falls back to `playwright` if blocked or empty.
  - Switchable via `.env` (`CHECKER_MODE`) or live in the UI top bar (`PATCH /api/config/checker`).
- **Dual Database Support:** Automatically uses **Turso (`@libsql/client`)** when `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are set, or falls back to local **SQLite (WAL)** (`node:sqlite`).
- **Multi-Channel Notifications with Retries:**
  - **ntfy** (`ntfy.sh` or custom URL, with ISO-8859-1 header sanitization)
  - **Telegram Bot** (`TELEGRAM_BOT_TOKEN` + user Chat ID)
  - **Webhooks** (Discord, Slack, Zapier, Make, or custom JSON endpoints with optional HMAC-SHA256 `X-BMS-Signature`)
  - 3-attempt exponential backoff retries and delivery audit logging (`notification_deliveries`).
- **Circuit Breaker & Backoff:** Detects Cloudflare/CAPTCHA challenges, applies exponential backoff, and pauses targets after `MAX_CONSECUTIVE_BLOCKS`.
- **Interactive Dashboard:** Responsive black & crimson React UI with smart BookMyShow URL auto-fill, interval presets, inline customer setup guides for each channel, filter/search, cloning, and expandable check & delivery logs.

---

## Tech Stack

- **Backend:** Node.js 22+/24, TypeScript, Express, Zod, Pino, Helmet, `express-rate-limit`
- **Database:** SQLite (`node:sqlite` WAL) / Turso (`@libsql/client`)
- **Scrapers:** Cheerio (`http` mode) & Playwright Chromium (`playwright` mode)
- **Frontend:** React 19, Vite, TypeScript

---

## Quick Start (Local)

```bash
git clone https://github.com/nikkvd/bms-watcher-app.git
cd bms-watcher-app
cp .env.example .env
npm install
```

- **Option A — Lightweight HTTP mode (`CHECKER_MODE=http`):**
  ```bash
  npm run dev
  ```
- **Option B — Full Browser mode (`CHECKER_MODE=playwright`):**
  ```bash
  npx playwright install chromium
  npm run dev
  ```

- **Frontend UI:** `http://localhost:5173`
- **API Health:** `http://localhost:3000/api/health`

### Production Build & Start
```bash
npm run build
npm start
```

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `NODE_ENV` | `development` | `development` or `production` |
| `CORS_ORIGIN` | `*` | Allowed CORS origin |
| `DATABASE_PATH` | `./data/bms-watcher.db` | Local SQLite file path (used when Turso is unset) |
| `TURSO_DATABASE_URL` | — | Optional Turso `libsql://` URL |
| `TURSO_AUTH_TOKEN` | — | Optional Turso auth token |
| `CHECKER_MODE` | `http` | `http`, `playwright`, `auto`, or `mock` |
| `WORKER_ENABLED` | `true` | Enable background polling worker |
| `WORKER_CONCURRENCY` | `3` | Max concurrent target checks per tick |
| `MIN_CHECK_INTERVAL_SEC` | `20` | Minimum allowed watch interval in seconds |
| `MAX_CONSECUTIVE_BLOCKS` | `3` | Circuit-breaker threshold for anti-bot blocks |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token from `@BotFather` |
| `WEBHOOK_SIGNING_SECRET` | — | Optional HMAC-SHA256 secret for webhook payloads |
| `SCRAPER_API_KEY` | — | Optional ScraperAPI key for `http` mode |
| `ZENROWS_API_KEY` | — | Optional ZenRows key for `http` mode |
| `PROXY_URLS` | — | Comma-separated proxy URLs for `playwright` mode |

---

## Deployment

### Render (Free Tier) + Turso
1. Create a free database on [app.turso.tech](https://app.turso.tech) and generate a Read & Write token.
2. On [dashboard.render.com](https://dashboard.render.com), click **New + → Blueprint** and connect this repository (`render.yaml` is included).
3. Add `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, and `TELEGRAM_BOT_TOKEN` in Render's **Environment** tab.
4. Keep the free Render service awake 24/7 by pinging `/api/health` every 5 minutes using [uptimerobot.com](https://uptimerobot.com).

### Docker Compose (VPS / Self-Hosted)
```bash
cp .env.example .env
docker compose up --build -d
```

---

## API Endpoints

- `GET /api/health` — Liveness, database dialect, worker status, and aggregate stats
- `GET /api/config` — Active checker mode and runtime configuration
- `PATCH /api/config/checker` — Switch checker mode (`http`, `playwright`, `auto`, `mock`)
- `GET /api/watches` — List watches (supports `status` and `subscriberKey` filters)
- `POST /api/watches` — Create a new watch
- `GET /api/watches/:id` — Get watch details, recent check logs, and delivery records
- `PATCH /api/watches/:id` — Pause or resume a watch
- `DELETE /api/watches/:id` — Delete a watch
- `POST /api/notifications/test` — Send a test notification to `ntfy`, `telegram`, or `webhook`

---

## Testing & Verification

```bash
npm run typecheck
npm run build
npm test
```
