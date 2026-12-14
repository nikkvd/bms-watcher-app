# BMS Show Watcher

**BMS Show Watcher** is a 24/7 BookMyShow showtime monitoring platform that watches for newly opened movie bookings at specific theatres and dates, then delivers instant push alerts to your phone or team channels the moment tickets go live.

---

## What It Is

BMS Show Watcher replaces manual page-refreshing and fragile single-user browser extensions with a centralized, always-on monitoring service.

Users paste a BookMyShow showtimes link, choose their target theatre, optional date/time/format filter (such as `IMAX` or `07:30 PM`), and select how they want to be notified:
- **ntfy** (free iOS & Android push notifications)
- **Telegram** (instant bot message)
- **Webhooks** (Discord, Slack, Zapier, Make, or custom endpoints)

Once tickets open, the system sends an alert with the exact theatre name, available showtimes, and a direct booking link—then automatically marks the watch as triggered so nobody gets spammed.

---

## Why It Exists

Getting good seats (like center IMAX rows or opening-day shows) on BookMyShow is a timing problem:
- **Showtimes drop unpredictably:** Theatres open bookings days or hours apart without any built-in "notify me when this theatre opens" feature.
- **Browser extensions don't work when your PC is off:** Client-side extensions stop running as soon as your laptop sleeps or Chrome closes.
- **Naive polling doesn't scale:** If 200 people all watch the same movie and date independently, they send 200x the traffic to BookMyShow.

BMS Show Watcher solves this with **deduplicated target polling**: if 200 subscribers watch the same movie URL and date, the backend checks BookMyShow **once** per interval and fans out notifications to every matching subscriber simultaneously.

---

## Who It Is For

- **Moviegoers & Fans:** Anyone waiting for First-Day-First-Show (FDFS), IMAX, Dolby, or specific multiplexes to open bookings without staring at their phone or refreshing a browser tab all day.
- **Friend Groups & Communities:** Groups coordinating bookings together via Discord, Slack, or Telegram who want an instant ping the second seats drop.
- **Builders & Operators:** Developers or indie founders looking to run a reliable, multi-user ticket-alert service with audit logs, anti-bot circuit breaking, and flexible cloud or self-hosted deployment.

---

## How It Works

1. **Create a Watch:** A user submits a BookMyShow `/buytickets/` URL, theatre name, optional date/showtime filter, check interval, and alert destination (`ntfy`, `Telegram`, or `Webhook`).
2. **Target Deduplication:** The backend groups watches sharing the same `(targetUrl, dateQuery)` into a single `watch_targets` record.
3. **Configurable Checking:** A background worker pool polls due targets using your chosen engine:
   - **`http` (Lightweight):** Fast `fetch` + Cheerio HTML parsing designed for free 512 MB cloud tiers.
   - **`playwright` (Full Browser):** Headless Chromium with asset blocking and optional proxy rotation.
   - **`auto` (Hybrid):** Tries lightweight `http` first and falls back to `playwright` if needed.
4. **Anti-Bot Protection:** If Cloudflare or a CAPTCHA appears, the target backs off exponentially and trips a circuit breaker after consecutive blocks.
5. **Instant Fan-Out:** When a theatre's showtimes appear, all matching subscribers are notified concurrently with automatic retries, and every check and delivery is recorded for inspection in the UI.

---

## Documentation

For local installation, environment variables, deployment guides (Render Free + Turso, Docker Compose), and the full REST API reference, see:

- **[Setup, Operations & API Reference](docs/SETUP_AND_API.md)**
