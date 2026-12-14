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

const createWatchSchema = z.object({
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
    .min(config.minCheckIntervalSec, `Minimum interval is ${config.minCheckIntervalSec}s`)
    .max(3600)
    .default(30)
});

const patchWatchSchema = z.object({
  status: z.enum(["active", "paused"])
});

const testNotificationSchema = z.object({
  channel: z.enum(["ntfy", "telegram", "webhook"]).default("ntfy"),
  destination: z.string().trim().min(2).max(300)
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
  if (key.length < 6 || key.length > 80) {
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

  app.use(
    helmet({
      contentSecurityPolicy: false
    })
  );
  app.use(cors({ origin: config.corsOrigin }));
  app.use(express.json({ limit: "64kb" }));

  const apiLimiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: "draft-7",
    legacyHeaders: false
  });
  app.use("/api", apiLimiter);

  app.get("/api/health", async (_req, res, next) => {
    try {
      const dbOk = await repo.ping();
      const stats = await repo.getStats();
      res.status(dbOk ? 200 : 503).json({
        ok: dbOk,
        dbDialect: repo.dialect,
        workerRunning: worker?.isRunning() ?? false,
        checkerMode: checker?.getMode() ?? config.checkerMode,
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
      workerRunning: worker?.isRunning() ?? false
    });
  });

  app.patch("/api/config/checker", (req, res) => {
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
      const [watches, stats] = await Promise.all([
        repo.listWatches({ status, subscriberKey }),
        repo.getStats(subscriberKey)
      ]);
      res.json({ watches, stats });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/watches", async (req, res, next) => {
    try {
      const subscriberKey = requireSubscriberKey(req);
      const parsed = createWatchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "Validation failed", parsed.error.flatten());
      }
      const watch = await repo.createWatch({ ...parsed.data, subscriberKey });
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

  app.post("/api/notifications/test", async (req, res, next) => {
    try {
      const parsed = testNotificationSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "Validation failed", parsed.error.flatten());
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
