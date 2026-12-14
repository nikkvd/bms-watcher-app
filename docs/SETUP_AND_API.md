# Setup, Operations & API Reference

This document covers local setup, environment configuration, deployment, testing, and the REST API for **BMS Show Watcher**.

---

## Tech Stack

- **Runtime & Backend:** Node.js 22+/24, TypeScript, Express, Zod, Pino, Helmet, `express-rate-limit`
- **Database:** SQLite (`node:sqlite` in WAL mode) or Turso (`@libsql/client`)
- **Checker Engines:** Cheerio (`http` mode) and Playwright Chromium (`playwright` mode)
- **Frontend:** React 19, Vite, TypeScript

---

## Local Development

```bash
git clone https://github.com/nikkvd/bms-watcher-app.git
cd bms-watcher-app
cp .env.example .env
npm install
```

### Option A: Lightweight HTTP Mode (`CHECKER_MODE=http`)
```bash
npm run dev
```

### Option B: Full Browser Mode (`CHECKER_MODE=playwright`)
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
| `LOG_LEVEL` | `info` | Pino log level (`debug`, `info`, `warn`, `error`) |
| `CORS_ORIGIN` | `*` | Allowed CORS origin |
| `DATABASE_PATH` | `./data/bms-watcher.db` | Local SQLite file path (used when Turso is unset) |
| `TURSO_DATABASE_URL` | — | Optional Turso `libsql://` URL |
| `TURSO_AUTH_TOKEN` | — | Optional Turso auth token |
| `CHECKER_MODE` | `http` | `http`, `playwright`, `auto`, or `mock` |
| `WORKER_ENABLED` | `true` | Enable background polling worker |
| `WORKER_CONCURRENCY` | `3` | Max concurrent target checks per tick |
| `WORKER_POLL_MS` | `3000` | Scheduler loop poll interval in ms |
| `MIN_CHECK_INTERVAL_SEC` | `20` | Minimum allowed watch interval in seconds |
| `MAX_CONSECUTIVE_BLOCKS` | `3` | Circuit-breaker threshold for anti-bot blocks |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token from `@BotFather` |
| `WEBHOOK_SIGNING_SECRET` | — | Optional HMAC-SHA256 secret for webhook payloads (`X-BMS-Signature`) |
| `SCRAPER_API_KEY` | — | Optional ScraperAPI key for `http` mode |
| `ZENROWS_API_KEY` | — | Optional ZenRows key for `http` mode |
| `PROXY_FETCH_TEMPLATE` | — | Custom proxy URL template containing `{URL}` |
| `PROXY_URLS` | — | Comma-separated proxy URLs for `playwright` mode |

---

## Deployment

### Render (Free Tier) + Turso
1. Create a free database on [app.turso.tech](https://app.turso.tech) and generate a Read & Write token.
2. On [dashboard.render.com](https://dashboard.render.com), click **New + -> Blueprint** and select this repository (`render.yaml` is included).
3. Add `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, and `TELEGRAM_BOT_TOKEN` in Render's **Environment** tab.
4. Keep the free Render service awake 24/7 by pinging `/api/health` every 5 minutes using [uptimerobot.com](https://uptimerobot.com).

### Docker Compose (VPS / Self-Hosted)
```bash
cp .env.example .env
docker compose up --build -d
```

---

## REST API Reference

### Health & Configuration
- `GET /api/health` — Returns server liveness, `dbDialect` (`sqlite` or `turso`), `workerRunning`, `checkerMode`, and aggregate `stats`.
- `GET /api/config` — Returns active `checkerMode`, `dbDialect`, and `workerRunning`.
- `PATCH /api/config/checker` — Switches the active checker engine at runtime:
  ```json
  { "mode": "http" }
  ```
  Supported values: `"http"`, `"playwright"`, `"auto"`, `"mock"`.

### Watches
- `GET /api/watches` — Lists watches with optional query params `?status=active|paused|triggered|blocked` and `?subscriberKey=...`.
- `POST /api/watches` — Creates a new watch (automatically deduplicates into `watch_targets` by `(targetUrl, dateQuery)`):
  ```json
  {
    "movieName": "Avengers: Doomsday",
    "targetUrl": "https://in.bookmyshow.com/movies/coimbatore/avengers-doomsday/buytickets/ET00526287/20261217",
    "theatreQuery": "PVR: Brookefields",
    "dateQuery": "20261217",
    "showtimeQuery": "07:30 PM",
    "channel": "telegram",
    "destination": "518293041",
    "intervalSec": 30
  }
  ```
- `GET /api/watches/:id` — Returns the watch record, recent `logs` (`check_logs`), and `deliveries` (`notification_deliveries`).
- `PATCH /api/watches/:id` — Pause or resume a watch:
  ```json
  { "status": "paused" }
  ```
- `DELETE /api/watches/:id` — Deletes a watch and cleans up orphaned `watch_targets`.

### Notifications
- `POST /api/notifications/test` — Sends a test alert before saving a watch:
  ```json
  {
    "channel": "ntfy",
    "destination": "bms-alex-9482"
  }
  ```

---

## Testing & Verification

```bash
npm run typecheck
npm run build
npm test
```
