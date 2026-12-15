import "dotenv/config";
import path from "node:path";

function parseProxies(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || "development",
  logLevel: process.env.LOG_LEVEL || "info",
  corsOrigin: process.env.CORS_ORIGIN || "*",
  databasePath: path.resolve(process.env.DATABASE_PATH || "./data/bms-watcher.db"),
  tursoDatabaseUrl: (process.env.TURSO_DATABASE_URL || "").trim(),
  tursoAuthToken: (process.env.TURSO_AUTH_TOKEN || "").trim(),
  workerEnabled: process.env.WORKER_ENABLED !== "false",
  workerConcurrency: Math.max(1, Number(process.env.WORKER_CONCURRENCY || 3)),
  workerPollMs: Math.max(1000, Number(process.env.WORKER_POLL_MS || 3000)),
  minCheckIntervalSec: Math.max(15, Number(process.env.MIN_CHECK_INTERVAL_SEC || 120)),
  maxActiveWatchesPerUser: Math.max(1, Number(process.env.MAX_ACTIVE_WATCHES_PER_USER || 1)),
  maxEarlyAccessUsers: Math.max(1, Number(process.env.MAX_EARLY_ACCESS_USERS || 10)),
  adminApiKey: (process.env.ADMIN_API_KEY || "").trim(),
  maxConsecutiveBlocks: Math.max(1, Number(process.env.MAX_CONSECUTIVE_BLOCKS || 3)),
  checkerMode: (process.env.CHECKER_MODE || "http") as "http" | "playwright" | "auto" | "mock",
  scraperApiKey: (process.env.SCRAPER_API_KEY || "").trim(),
  zenrowsApiKey: (process.env.ZENROWS_API_KEY || "").trim(),
  proxyFetchTemplate: (process.env.PROXY_FETCH_TEMPLATE || "").trim(),
  proxyUrls: parseProxies(process.env.PROXY_URLS),
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || "",
  webhookSigningSecret: process.env.WEBHOOK_SIGNING_SECRET || ""
};
