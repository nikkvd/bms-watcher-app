import { useEffect, useMemo, useState, type FormEvent } from "react";

type Channel = "ntfy" | "telegram" | "webhook";
type WatchStatus = "active" | "paused" | "triggered" | "blocked";

interface WatchItem {
  id: string;
  movieName: string;
  targetUrl: string;
  theatreQuery: string;
  dateQuery: string;
  showtimeQuery: string;
  channel: Channel;
  destination: string;
  intervalSec: number;
  status: WatchStatus;
  matchedTheatre: string | null;
  matchedShowtimes: string[];
  lastCheckedAt: number | null;
  lastSummary: string;
}

interface CheckLogItem {
  id: number;
  outcome: "ok" | "blocked" | "error";
  venuesFound: number;
  durationMs: number;
  summary: string;
  createdAt: number;
}

interface DeliveryItem {
  id: number;
  channel: Channel;
  destination: string;
  status: "sent" | "failed";
  attempts: number;
  error: string | null;
  createdAt: number;
}

interface Stats {
  totalWatches: number;
  activeWatches: number;
  triggeredWatches: number;
  activeTargets: number;
  blockedTargets: number;
}

interface HealthInfo {
  ok: boolean;
  workerRunning: boolean;
  checkerMode: "http" | "playwright" | "auto" | "mock";
  dbDialect: string;
}

interface EarlyAccessInfo {
  currentUsers: number;
  maxUsers: number;
  isFull: boolean;
  hasSpot: boolean;
}

const INTERVAL_PRESETS = [
  { sec: 20, label: "20s" },
  { sec: 30, label: "30s" },
  { sec: 60, label: "60s" },
  { sec: 120, label: "2m" },
  { sec: 900, label: "15m" },
  { sec: 1800, label: "30m" },
  { sec: 3600, label: "1h" }
] as const;

function formatInterval(sec: number): string {
  if (sec === 3600) return "1h";
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}
const SUBSCRIBER_STORAGE_KEY = "bms_watcher_subscriber_key";

function getOrCreateSubscriberKey(): string {
  try {
    const existing = window.localStorage.getItem(SUBSCRIBER_STORAGE_KEY);
    if (existing && existing.length >= 6) return existing;
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `usr_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
    window.localStorage.setItem(SUBSCRIBER_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `usr_${Math.random().toString(36).slice(2)}`;
  }
}

function parseBmsUrlHint(raw: string): { movieName?: string; dateQuery?: string } {
  try {
    const u = new URL(raw.trim());
    if (!u.hostname.endsWith("bookmyshow.com")) return {};
    const parts = u.pathname.split("/").filter(Boolean);
    const buyticketsIdx = parts.indexOf("buytickets");
    const result: { movieName?: string; dateQuery?: string } = {};

    if (buyticketsIdx > 0) {
      const slug = parts[buyticketsIdx - 1];
      if (slug && !slug.startsWith("ET")) {
        result.movieName = slug
          .split("-")
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");
      }
    }

    const lastPart = parts[parts.length - 1];
    if (/^\d{8}$/.test(lastPart)) {
      result.dateQuery = lastPart;
    }
    return result;
  } catch {
    return {};
  }
}

function TicketIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
      <path d="M13 5v2" />
      <path d="M13 17v2" />
      <path d="M13 11v2" />
    </svg>
  );
}

function BellIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

function RefreshIcon({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={spinning ? "spin" : undefined}
    >
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 0.15s ease" }}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function ChannelSetupGuide({ channel }: { channel: Channel }) {
  const [open, setOpen] = useState(true);

  return (
    <div className="guide-card">
      <button type="button" className="guide-toggle" onClick={() => setOpen((v) => !v)}>
        <span className="guide-title-group">
          <InfoIcon />
          <span>
            {channel === "ntfy"
              ? "How to get your ntfy topic"
              : channel === "telegram"
                ? "How to get your Telegram Chat ID"
                : "How to set up a Webhook URL"}
          </span>
        </span>
        <ChevronIcon open={open} />
      </button>

      {open && channel === "ntfy" && (
        <>
          <ol className="guide-steps">
            <li>
              Download the free <strong>ntfy</strong> app from the App Store (iPhone) or Google Play Store (Android).
            </li>
            <li>
              Open the app, tap the <strong>+</strong> button, and type a unique private name like{" "}
              <code>bms-alex-9482</code>, then tap <strong>Subscribe</strong>.
            </li>
            <li>
              Type that exact same name in the box above and tap <strong>Test</strong> to check your phone buzzes.
            </li>
          </ol>
          <p className="guide-note">
            Choose a name with random numbers at the end so nobody else guesses your alert channel.
          </p>
        </>
      )}

      {open && channel === "telegram" && (
        <>
          <ol className="guide-steps">
            <li>
              Open{" "}
              <a
                href="https://t.me/bms_web_ticket_alerts_bot"
                target="_blank"
                rel="noreferrer"
                className="guide-link"
              >
                @bms_web_ticket_alerts_bot
              </a>{" "}
              in Telegram and tap <strong>Start</strong> at the bottom of the chat.
            </li>
            <li>
              Next, search for <code>@userinfobot</code> in Telegram and tap <strong>Start</strong> — it will immediately reply with your personal <strong>Id</strong> number (for example, <code>518293041</code>).
            </li>
            <li>
              Copy that number, paste it into the box above, and tap <strong>Test</strong> to receive a sample message.
            </li>
          </ol>
          <p className="guide-note">
            Be sure to tap Start on our bot first, otherwise Telegram will not allow it to message you.
          </p>
        </>
      )}

      {open && channel === "webhook" && (
        <>
          <ol className="guide-steps">
            <li>
              <strong>Discord:</strong> Open your server → <strong>Channel Settings</strong> →{" "}
              <strong>Integrations</strong> → <strong>Webhooks</strong> → <strong>New Webhook</strong> →{" "}
              <strong>Copy Webhook URL</strong>.
            </li>
            <li>
              <strong>Slack:</strong> Open your workspace Apps → add <strong>Incoming WebHooks</strong> → pick a channel → copy the generated URL.
            </li>
            <li>
              Paste the copied link into the box above and tap <strong>Test</strong> to confirm a test alert arrives.
            </li>
          </ol>
          <p className="guide-note">
            Works with Discord, Slack, Zapier, Make, or any automation tool that gives you an incoming link.
          </p>
        </>
      )}
    </div>
  );
}

export function App() {
  const [subscriberKey] = useState<string>(() => getOrCreateSubscriberKey());
  const [watches, setWatches] = useState<WatchItem[]>([]);
  const [stats, setStats] = useState<Stats>({
    totalWatches: 0,
    activeWatches: 0,
    triggeredWatches: 0,
    activeTargets: 0,
    blockedTargets: 0
  });
  const [health, setHealth] = useState<HealthInfo>({
    ok: true,
    workerRunning: true,
    checkerMode: "http",
    dbDialect: "sqlite"
  });
  const [earlyAccess, setEarlyAccess] = useState<EarlyAccessInfo>({
    currentUsers: 0,
    maxUsers: 10,
    isFull: false,
    hasSpot: false
  });
  const [switchingMode, setSwitchingMode] = useState(false);

  const [movieName, setMovieName] = useState("");
  const [targetUrl, setTargetUrl] = useState("");
  const [theatreQuery, setTheatreQuery] = useState("");
  const [dateQuery, setDateQuery] = useState("");
  const [showtimeQuery, setShowtimeQuery] = useState("");
  const [channel, setChannel] = useState<Channel>("ntfy");
  const [destination, setDestination] = useState("");
  const [intervalSec, setIntervalSec] = useState(120);
  const [autoDetectedHint, setAutoDetectedHint] = useState(false);

  const [filter, setFilter] = useState<"all" | WatchStatus>("all");
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailsByWatch, setDetailsByWatch] = useState<
    Record<string, { logs: CheckLogItem[]; deliveries: DeliveryItem[] }>
  >({});

  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  async function refresh(manual = false) {
    if (manual) setRefreshing(true);
    try {
      const [watchRes, healthRes] = await Promise.all([
        fetch("/api/watches", { headers: { "X-Subscriber-Key": subscriberKey } }),
        fetch("/api/health")
      ]);
      if (watchRes.ok) {
        const data = await watchRes.json();
        setWatches(data.watches || []);
        if (data.stats) setStats(data.stats);
        if (data.earlyAccess) setEarlyAccess(data.earlyAccess);
      }
      if (healthRes.ok) {
        const h = await healthRes.json();
        setHealth({
          ok: Boolean(h.ok),
          workerRunning: Boolean(h.workerRunning),
          checkerMode: (h.checkerMode || "http") as HealthInfo["checkerMode"],
          dbDialect: String(h.dbDialect || "sqlite")
        });
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      if (manual) setRefreshing(false);
    }
  }

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), 5000);
    return () => clearInterval(id);
  }, []);

  function handleUrlChange(nextUrl: string) {
    setTargetUrl(nextUrl);
    const hint = parseBmsUrlHint(nextUrl);
    let filled = false;
    if (hint.movieName && !movieName.trim()) {
      setMovieName(hint.movieName);
      filled = true;
    }
    if (hint.dateQuery && !dateQuery.trim()) {
      setDateQuery(hint.dateQuery);
      filled = true;
    }
    setAutoDetectedHint(filled);
  }

  async function switchCheckerMode(mode: "http" | "playwright" | "auto") {
    if (switchingMode || health.checkerMode === mode) return;
    setSwitchingMode(true);
    try {
      const res = await fetch("/api/config/checker", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode })
      });
      if (res.ok) {
        const data = await res.json();
        setHealth((prev) => ({ ...prev, checkerMode: data.checkerMode }));
      }
    } catch {
      // Ignore
    } finally {
      setSwitchingMode(false);
    }
  }

  async function toggleLogs(watchId: string) {
    if (expandedId === watchId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(watchId);
    try {
      const res = await fetch(`/api/watches/${watchId}`, {
        headers: { "X-Subscriber-Key": subscriberKey }
      });
      if (res.ok) {
        const data = await res.json();
        setDetailsByWatch((prev) => ({
          ...prev,
          [watchId]: { logs: data.logs || [], deliveries: data.deliveries || [] }
        }));
      }
    } catch {
      // Ignore
    }
  }

  function cloneToForm(w: WatchItem) {
    setTargetUrl(w.targetUrl);
    setMovieName(w.movieName);
    setTheatreQuery(w.theatreQuery);
    setDateQuery(w.dateQuery);
    setShowtimeQuery(w.showtimeQuery);
    setChannel(w.channel);
    setDestination(w.destination);
    setIntervalSec(w.intervalSec);
    setAutoDetectedHint(false);
    document.getElementById("create-watch-panel")?.scrollIntoView({ behavior: "smooth" });
  }

  async function handleTestNotification() {
    if (!destination.trim()) {
      setFeedback({ ok: false, text: "Enter a notification destination first" });
      return;
    }
    setTesting(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, destination })
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, text: data.error || "Test delivery failed" });
      } else {
        setFeedback({ ok: true, text: "Test alert sent. Check your phone or channel" });
      }
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : "Network error" });
    } finally {
      setTesting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/watches", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Subscriber-Key": subscriberKey
        },
        body: JSON.stringify({
          movieName,
          targetUrl,
          theatreQuery,
          dateQuery,
          showtimeQuery,
          channel,
          destination,
          intervalSec
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, text: data.error || "Could not create watch" });
        return;
      }
      setFeedback({ ok: true, text: `Monitoring "${movieName}" at ${theatreQuery}` });
      setMovieName("");
      setTheatreQuery("");
      setShowtimeQuery("");
      setAutoDetectedHint(false);
      await refresh();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : "Network error" });
    } finally {
      setSubmitting(false);
    }
  }

  async function toggleStatus(w: WatchItem) {
    const nextStatus = w.status === "active" ? "paused" : "active";
    const res = await fetch(`/api/watches/${w.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": subscriberKey
      },
      body: JSON.stringify({ status: nextStatus })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setFeedback({ ok: false, text: data.error || "Could not update watch status" });
    }
    await refresh();
  }

  async function deleteWatch(id: string) {
    await fetch(`/api/watches/${id}`, {
      method: "DELETE",
      headers: { "X-Subscriber-Key": subscriberKey }
    });
    if (expandedId === id) setExpandedId(null);
    await refresh();
  }

  const filteredWatches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return watches.filter((w) => {
      if (filter !== "all" && w.status !== filter) return false;
      if (!q) return true;
      return (
        w.movieName.toLowerCase().includes(q) ||
        w.theatreQuery.toLowerCase().includes(q) ||
        w.destination.toLowerCase().includes(q)
      );
    });
  }, [watches, filter, search]);

  return (
    <>
      <div className="topbar-wrap">
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark">
              <TicketIcon />
            </div>
            <div>
              <h1 className="brand-title">BMS Show Watcher</h1>
              <p className="brand-subtitle">24/7 BookMyShow showtime alerts</p>
            </div>
          </div>

          <div className="topbar-actions">
            <div className="mode-switch" role="group" aria-label="Checker engine mode">
              {(
                [
                  { id: "http", label: "HTTP" },
                  { id: "playwright", label: "Browser" },
                  { id: "auto", label: "Auto" }
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  disabled={switchingMode}
                  className={`mode-btn ${health.checkerMode === m.id ? "active" : ""}`}
                  onClick={() => void switchCheckerMode(m.id)}
                  title={
                    m.id === "http"
                      ? "Path 1: Lightweight HTTP + Cheerio (for Render 512MB)"
                      : m.id === "playwright"
                        ? "Previous method: Full Playwright Chromium browser"
                        : "Auto: Try HTTP first, fallback to Playwright if blocked"
                  }
                >
                  {m.label}
                </button>
              ))}
            </div>
            <div className="worker-pill">
              <span className={`dot ${health.workerRunning ? "live" : "warn"}`} />
              <span>
                {health.workerRunning ? "Worker active" : "Worker paused"} ({health.dbDialect})
              </span>
            </div>
            <a href="#create-watch-panel" className="btn btn-primary btn-sm mobile-jump">
              New alert
            </a>
          </div>
        </header>
      </div>

      <div className="app-shell">
        <section className="metrics-strip">
          <div className="metric-card">
            <span className="metric-label">Active watches</span>
            <span className="metric-value">{stats.activeWatches}</span>
          </div>
          <div className="metric-card">
            <span className="metric-label">Shared targets</span>
            <span className="metric-value">{stats.activeTargets}</span>
          </div>
          <div className="metric-card accent">
            <span className="metric-label">Alerts sent</span>
            <span className="metric-value">{stats.triggeredWatches}</span>
          </div>
          <div className="metric-card">
            <span className="metric-label">Blocked targets</span>
            <span className="metric-value">{stats.blockedTargets}</span>
          </div>
        </section>

        <main className="workspace">
          <section id="create-watch-panel" className="panel">
            <div>
              <h2 className="panel-title">New show alert</h2>
              <p className="panel-caption">
                Paste a BookMyShow showtimes link to auto-fill movie and date.
              </p>
            </div>

            <form className="form" onSubmit={handleSubmit}>
              <div className="field">
                <label className="field-label" htmlFor="targetUrl">
                  <span>BookMyShow showtimes URL</span>
                  {autoDetectedHint && <span className="field-hint">Auto-filled from URL</span>}
                </label>
                <input
                  id="targetUrl"
                  required
                  type="url"
                  className="mono-input"
                  value={targetUrl}
                  onChange={(e) => handleUrlChange(e.target.value)}
                  placeholder="https://in.bookmyshow.com/movies/.../buytickets/..."
                />
              </div>

              <div className="field">
                <label className="field-label" htmlFor="movieName">
                  Movie name
                </label>
                <input
                  id="movieName"
                  required
                  value={movieName}
                  onChange={(e) => setMovieName(e.target.value)}
                  placeholder="Avengers: Doomsday"
                />
              </div>

              <div className="field">
                <label className="field-label" htmlFor="theatreQuery">
                  Theatre name
                </label>
                <input
                  id="theatreQuery"
                  required
                  value={theatreQuery}
                  onChange={(e) => setTheatreQuery(e.target.value)}
                  placeholder="PVR, INOX, Broadway Cinemas"
                />
              </div>

              <div className="field-row">
                <div className="field">
                  <label className="field-label" htmlFor="dateQuery">
                    Date (optional)
                  </label>
                  <input
                    id="dateQuery"
                    className="mono-input"
                    value={dateQuery}
                    onChange={(e) => setDateQuery(e.target.value)}
                    placeholder="20261217 or 17 Dec"
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="showtimeQuery">
                    Time or format (optional)
                  </label>
                  <input
                    id="showtimeQuery"
                    value={showtimeQuery}
                    onChange={(e) => setShowtimeQuery(e.target.value)}
                    placeholder="07:30 PM or IMAX"
                  />
                </div>
              </div>

              <div className="field">
                <label className="field-label">
                  <span>Check interval</span>
                  <span className="field-hint">Free plan: 2m, 15m, 30m, 1h</span>
                </label>
                <div className="preset-row">
                  {INTERVAL_PRESETS.map(({ sec, label }) => {
                    const isAllowed = sec >= 120;
                    return (
                      <button
                        key={sec}
                        type="button"
                        disabled={!isAllowed}
                        title={isAllowed ? "Available on Free plan" : "Locked on Free plan"}
                        className={`preset-btn ${intervalSec === sec ? "active" : ""}`}
                        onClick={() => setIntervalSec(sec)}
                      >
                        {label}
                      </button>
                    );
                  })}
                  <input
                    id="intervalSec"
                    type="number"
                    disabled
                    title="Custom intervals are disabled on the Free plan"
                    aria-label="Custom interval in seconds"
                    className="mono-input"
                    style={{ width: "86px", height: "28px", fontSize: "12px", opacity: 0.45 }}
                    min={120}
                    max={3600}
                    value={intervalSec}
                    onChange={(e) => setIntervalSec(Number(e.target.value))}
                  />
                </div>
              </div>

              <div className="field">
                <span className="field-label">Alert channel</span>
                <div className="segmented" role="tablist" aria-label="Alert channel">
                  {(["ntfy", "telegram", "webhook"] as const).map((ch) => (
                    <button
                      key={ch}
                      type="button"
                      role="tab"
                      aria-selected={channel === ch}
                      className={`segmented-btn ${channel === ch ? "active" : ""}`}
                      onClick={() => setChannel(ch)}
                    >
                      {ch === "ntfy" ? "ntfy" : ch === "telegram" ? "Telegram" : "Webhook"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="destination">
                  {channel === "ntfy"
                    ? "ntfy topic or URL"
                    : channel === "telegram"
                      ? "Telegram Chat ID"
                      : "Webhook URL"}
                </label>
                <div className="input-action">
                  <input
                    id="destination"
                    required
                    className="mono-input"
                    value={destination}
                    onChange={(e) => setDestination(e.target.value)}
                    placeholder={
                      channel === "ntfy"
                        ? "bms-alex-9482"
                        : channel === "telegram"
                          ? "518293041"
                          : "https://discord.com/api/webhooks/..."
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleTestNotification}
                    disabled={testing}
                  >
                    <BellIcon />
                    {testing ? "Sending" : "Test"}
                  </button>
                </div>
              </div>

              <ChannelSetupGuide channel={channel} />

              {feedback && (
                <div className={`banner ${feedback.ok ? "banner-ok" : "banner-err"}`}>
                  <span>{feedback.text}</span>
                  <button
                    type="button"
                    className="banner-close"
                    aria-label="Dismiss message"
                    onClick={() => setFeedback(null)}
                  >
                    ×
                  </button>
                </div>
              )}

              <div className="plan-note">
                <span>
                  <strong>Early access ({earlyAccess.currentUsers}/{earlyAccess.maxUsers} users):</strong>{" "}
                  1 active watch • 2m–1h checks
                </span>
                <span className="mono">{stats.activeWatches}/1 used</span>
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                disabled={
                  submitting ||
                  stats.activeWatches >= 1 ||
                  (earlyAccess.isFull && !earlyAccess.hasSpot)
                }
              >
                {submitting
                  ? "Creating watch..."
                  : earlyAccess.isFull && !earlyAccess.hasSpot
                    ? `Early access full (${earlyAccess.currentUsers}/${earlyAccess.maxUsers})`
                    : stats.activeWatches >= 1
                      ? "Active limit reached (1/1)"
                      : "Start monitoring"}
              </button>
            </form>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Monitored shows</h2>
                <p className="panel-caption">Auto-refreshes every 5 seconds.</p>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void refresh(true)}
                disabled={refreshing}
              >
                <RefreshIcon spinning={refreshing} />
                {refreshing ? "Refreshing" : "Refresh"}
              </button>
            </div>

            <div className="toolbar">
              <div className="filter-tabs">
                {(["all", "active", "triggered", "paused"] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    className={`filter-tab ${filter === tab ? "active" : ""}`}
                    onClick={() => setFilter(tab)}
                  >
                    {tab.charAt(0).toUpperCase() + tab.slice(1)}
                  </button>
                ))}
              </div>
              <input
                type="search"
                className="search-box"
                placeholder="Filter movie or theatre"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            {filteredWatches.length === 0 ? (
              <div className="empty-state">
                {watches.length === 0
                  ? "No watches configured yet. Create one to start monitoring."
                  : "No watches match the current filter."}
              </div>
            ) : (
              <div className="watch-list">
                {filteredWatches.map((w) => {
                  const details = detailsByWatch[w.id];
                  return (
                    <article
                      key={w.id}
                      className={`watch-row ${w.status === "triggered" ? "triggered" : ""}`}
                    >
                      <div className="watch-top">
                        <div className="watch-identity">
                          <div className="watch-name">{w.movieName}</div>
                          <div className="watch-theatre">
                            {w.matchedTheatre || w.theatreQuery}
                          </div>
                        </div>
                        <span className={`status-badge ${w.status}`}>
                          <span
                            className={`dot ${
                              w.status === "active"
                                ? "live"
                                : w.status === "triggered"
                                  ? "red"
                                  : w.status === "blocked"
                                    ? "warn"
                                    : ""
                            }`}
                          />
                          {w.status}
                        </span>
                      </div>

                      <div className="watch-tags">
                        <span className="tag">
                          {w.channel}: {w.destination}
                        </span>
                        <span className="tag">every {formatInterval(w.intervalSec)}</span>
                        {w.dateQuery && <span className="tag">date: {w.dateQuery}</span>}
                        {w.showtimeQuery && <span className="tag">filter: {w.showtimeQuery}</span>}
                      </div>

                      {w.status === "triggered" && w.matchedShowtimes.length > 0 && (
                        <div className="showtime-strip">
                          <span className="showtime-label">Showtimes open:</span>
                          {w.matchedShowtimes.map((time) => (
                            <span key={time} className="showtime-pill">
                              {time}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="watch-footer">
                        <div className="watch-telemetry">
                          <span>{w.lastSummary}</span>
                          <span>•</span>
                          <span className="mono">
                            {w.lastCheckedAt
                              ? new Date(w.lastCheckedAt).toLocaleTimeString([], {
                                  hour: "2-digit",
                                  minute: "2-digit",
                                  second: "2-digit"
                                })
                              : "Pending"}
                          </span>
                        </div>

                        <div className="watch-actions">
                          <a
                            href={w.targetUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="btn btn-ghost"
                          >
                            BookMyShow
                          </a>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => cloneToForm(w)}
                          >
                            Clone
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => void toggleLogs(w.id)}
                          >
                            {expandedId === w.id ? "Hide logs" : "Logs"}
                          </button>
                          {w.status !== "triggered" && (
                            <button
                              type="button"
                              className="btn btn-ghost"
                              onClick={() => void toggleStatus(w)}
                            >
                              {w.status === "active" ? "Pause" : "Resume"}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-danger-ghost"
                            onClick={() => void deleteWatch(w.id)}
                          >
                            Delete
                          </button>
                        </div>
                      </div>

                      {expandedId === w.id && (
                        <div className="logs-panel">
                          <div className="logs-heading">Recent checks</div>
                          {!details || details.logs.length === 0 ? (
                            <div className="log-row">No check logs recorded yet.</div>
                          ) : (
                            details.logs.slice(0, 5).map((log) => (
                              <div key={log.id} className="log-row">
                                <span>
                                  [{log.outcome.toUpperCase()}] {log.summary}
                                </span>
                                <span>
                                  {log.durationMs}ms •{" "}
                                  {new Date(log.createdAt).toLocaleTimeString([], {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    second: "2-digit"
                                  })}
                                </span>
                              </div>
                            ))
                          )}

                          {details && details.deliveries.length > 0 && (
                            <>
                              <div className="logs-heading">Notification deliveries</div>
                              {details.deliveries.slice(0, 3).map((d) => (
                                <div key={d.id} className="log-row">
                                  <span>
                                    [{d.status.toUpperCase()}] {d.channel} → {d.destination} (
                                    {d.attempts} attempt{d.attempts === 1 ? "" : "s"})
                                    {d.error ? ` — ${d.error}` : ""}
                                  </span>
                                  <span>
                                    {new Date(d.createdAt).toLocaleTimeString([], {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                      second: "2-digit"
                                    })}
                                  </span>
                                </div>
                              ))}
                            </>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </main>
      </div>
    </>
  );
}
