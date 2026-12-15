import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import fs from "node:fs";
import path from "node:path";
import helmet from "helmet";
import { z } from "zod";
import { config } from "./config.js";
import type { WatchRepository } from "./db/database.js";
import { logger } from "./logger.js";
import { sendNotificationWithRetry } from "./notifier/notifier.js";
import type { ConfigurableShowChecker } from "./scraper/configurableChecker.js";
import type { WatcherWorker } from "./worker/scheduler.js";

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  // Block private IPv4 ranges & cloud metadata IP (169.254.169.254)
  if (/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) {
    return true;
  }
  return false;
}

function validateDestination(channel: "ntfy" | "telegram" | "webhook", destination: string): string | null {
  const dest = destination.trim();
  if (channel === "telegram") {
    if (!/^-?\d{5,20}$/.test(dest)) {
      return "Telegram Chat ID must be a numeric ID (e.g. 518293041)";
    }
    return null;
  }

  if (channel === "webhook") {
    try {
      const u = new URL(dest);
      if (u.protocol !== "https:") {
        return "Webhook URL must use https://";
      }
      if (isPrivateOrLocalHost(u.hostname)) {
        return "Webhook URL cannot point to private or local addresses";
      }
      return null;
    } catch {
      return "Webhook must be a valid https:// URL";
    }
  }

  // ntfy: either a safe topic name or an https:// URL (non-private)
  if (dest.startsWith("http://") || dest.startsWith("https://")) {
    try {
      const u = new URL(dest);
      if (u.protocol !== "https:") {
        return "Custom ntfy URL must use https://";
      }
      if (isPrivateOrLocalHost(u.hostname)) {
        return "Custom ntfy URL cannot point to private or local addresses";
      }
      return null;
    } catch {
      return "Invalid ntfy URL";
    }
  }

  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(dest)) {
    return "ntfy topic must be 3-80 characters (letters, numbers, - or _)";
  }
  return null;
}

const createWatchSchema = z
  .object({
    subscriberKey: z.string().trim().min(1).max(80).optional(),
    movieName: z.string().trim().min(1, "Movie name is required").max(120),
    targetUrl: z
      .string()
      .trim()
      .url("Must be a valid URL")
      .refine((u) => {
        try {
          const parsed = new URL(u);
          return parsed.protocol === "https:" && parsed.hostname.endsWith("bookmyshow.com");
        } catch {
          return false;
        }
      }, "URL must be an https://*.bookmyshow.com link"),
    theatreQuery: z.string().trim().min(2, "Theatre name is required").max(120),
    dateQuery: z.string().trim().max(40).optional().default(""),
    showtimeQuery: z.string().trim().max(40).optional().default(""),
    channel: z.enum(["ntfy", "telegram", "webhook"]).default("ntfy"),
    destination: z.string().trim().min(2, "Notification destination is required").max(300),
    intervalSec: z.coerce
      .number()
      .int()
      .min(15)
      .max(3600)
      .optional()
  })
  .superRefine((data, ctx) => {
    if (data.intervalSec !== undefined && data.intervalSec < config.minCheckIntervalSec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["intervalSec"],
        message: `Free plan minimum interval is ${config.minCheckIntervalSec}s`
      });
    }
    const destErr = validateDestination(data.channel, data.destination);
    if (destErr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["destination"],
        message: destErr
      });
    }
  });

const patchWatchSchema = z.object({
  status: z.enum(["active", "paused"])
});

const testNotificationSchema = z
  .object({
    channel: z.enum(["ntfy", "telegram", "webhook"]).default("ntfy"),
    destination: z.string().trim().min(2).max(300)
  })
  .superRefine((data, ctx) => {
    const destErr = validateDestination(data.channel, data.destination);
    if (destErr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["destination"],
        message: destErr
      });
    }
  });

const patchCheckerModeSchema = z.object({
  mode: z.enum(["http", "playwright", "auto", "mock"])
});

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

function requireSubscriberKey(req: Request): string {
  const key = (req.header("x-subscriber-key") || "").trim();
  if (key.length < 6 || key.length > 80 || !/^[a-zA-Z0-9_-]+$/.test(key)) {
    throw new HttpError(400, "Valid X-Subscriber-Key header is required");
  }
  return key;
}

export function createApp(
  repo: WatchRepository,
  worker?: WatcherWorker,
  checker?: ConfigurableShowChecker
): express.Express {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      frameguard: { action: "deny" },
      referrerPolicy: { policy: "no-referrer" }
    })
  );
  app.use(cors({ origin: config.corsOrigin }));
  app.use(express.json({ limit: "32kb" }));

  const globalApiLimiter = rateLimit({
    windowMs: 60_000,
    limit: 100,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many requests. Please slow down." }
  });

  const createWatchLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 15,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many watch requests. Please try again in a few minutes." }
  });

  const testNotifyLimiter = rateLimit({
    windowMs: 10 * 60_000,
    limit: 6,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Test notification limit reached. Please wait a few minutes." }
  });

  const adminConfigLimiter = rateLimit({
    windowMs: 10 * 60_000,
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many config updates." }
  });

  app.use("/api", globalApiLimiter);

  app.get("/api/health", async (_req, res, next) => {
    try {
      const dbOk = await repo.ping();
      const [stats, earlyAccess] = await Promise.all([
        repo.getStats(),
        repo.getEarlyAccessStatus(config.maxEarlyAccessUsers)
      ]);
      res.status(dbOk ? 200 : 503).json({
        ok: dbOk,
        dbDialect: repo.dialect,
        workerRunning: worker?.isRunning() ?? false,
        checkerMode: checker?.getMode() ?? config.checkerMode,
        limits: {
          maxActiveWatches: config.maxActiveWatchesPerUser,
          minIntervalSec: config.minCheckIntervalSec,
          maxEarlyAccessUsers: config.maxEarlyAccessUsers
        },
        earlyAccess,
        stats,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/config", (_req, res) => {
    res.json({
      checkerMode: checker?.getMode() ?? config.checkerMode,
      dbDialect: repo.dialect,
      workerRunning: worker?.isRunning() ?? false,
      limits: {
        maxActiveWatches: config.maxActiveWatchesPerUser,
        minIntervalSec: config.minCheckIntervalSec
      }
    });
  });

  app.patch("/api/config/checker", adminConfigLimiter, (req, res) => {
    if (config.nodeEnv === "production" && !config.adminApiKey) {
      throw new HttpError(403, "Engine switching is disabled in production");
    }
    if (config.adminApiKey && req.header("x-admin-key") !== config.adminApiKey) {
      throw new HttpError(403, "Forbidden");
    }

    const parsed = patchCheckerModeSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "Validation failed", parsed.error.flatten());
    }
    if (!checker) {
      throw new HttpError(503, "Configurable checker is not attached");
    }
    checker.setMode(parsed.data.mode);
    res.json({ checkerMode: checker.getMode() });
  });

  app.get("/api/watches", async (req, res, next) => {
    try {
      const subscriberKey = requireSubscriberKey(req);
      const status = req.query.status as "active" | "paused" | "triggered" | "blocked" | undefined;
      const [watches, stats, earlyAccess] = await Promise.all([
        repo.listWatches({ status, subscriberKey }),
        repo.getStats(subscriberKey),
        repo.getEarlyAccessStatus(config.maxEarlyAccessUsers, subscriberKey)
      ]);
      res.json({ watches, stats, earlyAccess });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/watches", createWatchLimiter, async (req, res, next) => {
    try {
      const subscriberKey = requireSubscriberKey(req);
      const parsed = createWatchSchema.safeParse(req.body);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0]?.message || "Validation failed";
        throw new HttpError(400, firstIssue, parsed.error.flatten());
      }

      const spot = await repo.claimEarlyAccessSpot(subscriberKey, config.maxEarlyAccessUsers);
      if (!spot.allowed) {
        throw new HttpError(
          403,
          `Early access is currently full (${spot.currentUsers}/${spot.maxUsers} users). Please check back soon.`
        );
      }

      const activeCount = await repo.countActiveWatchesForSubscriber(subscriberKey);
      if (activeCount >= config.maxActiveWatchesPerUser) {
        throw new HttpError(
          403,
          `Free plan allows ${config.maxActiveWatchesPerUser} active movie watch at a time. Pause or delete your active watch first.`
        );
      }

      const watch = await repo.createWatch({
        ...parsed.data,
        intervalSec: parsed.data.intervalSec ?? config.minCheckIntervalSec,
        subscriberKey
      });
      res.status(201).json({ watch });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/watches/:id", async (req, res, next) => {
    try {
      const subscriberKey = requireSubscriberKey(req);
      const watch = await repo.getWatchById(req.params.id);
      if (!watch || watch.subscriberKey !== subscriberKey) {
        throw new HttpError(404, "Watch not found");
      }
      const [logs, deliveries] = await Promise.all([
        repo.getCheckLogsForWatch(watch.id),
        repo.getDeliveriesForWatch(watch.id)
      ]);
      res.json({ watch, logs, deliveries });
    } catch (err) {
      next(err);
    }
  });

  app.patch("/api/watches/:id", async (req, res, next) => {
    try {
      const subscriberKey = requireSubscriberKey(req);
      const existing = await repo.getWatchById(req.params.id);
      if (!existing || existing.subscriberKey !== subscriberKey) {
        throw new HttpError(404, "Watch not found");
      }
      const parsed = patchWatchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "Validation failed", parsed.error.flatten());
      }

      if (parsed.data.status === "active" && existing.status !== "active") {
        const activeCount = await repo.countActiveWatchesForSubscriber(subscriberKey);
        if (activeCount >= config.maxActiveWatchesPerUser) {
          throw new HttpError(
            403,
            `Free plan allows ${config.maxActiveWatchesPerUser} active movie watch at a time. Pause or delete your active watch first.`
          );
        }
      }

      const watch = await repo.updateWatchStatus(req.params.id, parsed.data.status);
      res.json({ watch });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/watches/:id", async (req, res, next) => {
    try {
      const subscriberKey = requireSubscriberKey(req);
      const existing = await repo.getWatchById(req.params.id);
      if (!existing || existing.subscriberKey !== subscriberKey) {
        throw new HttpError(404, "Watch not found");
      }
      await repo.deleteWatch(req.params.id);
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/notifications/test", testNotifyLimiter, async (req, res, next) => {
    try {
      const parsed = testNotificationSchema.safeParse(req.body);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0]?.message || "Validation failed";
        throw new HttpError(400, firstIssue, parsed.error.flatten());
      }
      const result = await sendNotificationWithRetry(
        parsed.data.channel,
        parsed.data.destination,
        {
          title: "BMS Watcher - Test Alert",
          message: "Your alert channel is connected! You will get an urgent ping here when shows open.",
          priority: "default",
          tags: "white_check_mark,movie_camera"
        },
        2
      );
      if (!result.ok) {
        throw new HttpError(502, `Delivery failed: ${result.error}`);
      }
      res.json({ ok: true, attempts: result.attempts });
    } catch (err) {
      next(err);
    }
  });

  // Serve built frontend in production
  const webDistDir = path.resolve(process.cwd(), "dist/web");
  if (fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api")) return next();
      res.sendFile(path.join(webDistDir, "index.html"));
    });
  }

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({
        error: err.message,
        details: err.details
      });
      return;
    }

    logger.error({ err }, "Unhandled request error");
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
