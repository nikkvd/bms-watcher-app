import { config } from "../config.js";
import type { WatchRepository } from "../db/database.js";
import { logger } from "../logger.js";
import { sendNotificationWithRetry, type NotificationPayload } from "../notifier/notifier.js";
import type { ShowChecker } from "../scraper/checker.js";
import { matchWatchAgainstVenues } from "../scraper/matcher.js";
import type { Watch, WatchTarget } from "../types.js";

export type NotifyFn = (
  watch: Watch,
  payload: NotificationPayload
) => Promise<{ ok: boolean; attempts: number; error: string | null }>;

export class WatcherWorker {
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private running = false;
  private readonly notifyFn: NotifyFn;

  constructor(
    private readonly repo: WatchRepository,
    private readonly checker: ShowChecker,
    notifyFn?: NotifyFn
  ) {
    this.notifyFn =
      notifyFn ??
      ((watch, payload) => sendNotificationWithRetry(watch.channel, watch.destination, payload));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    logger.info(
      { concurrency: config.workerConcurrency, pollMs: config.workerPollMs },
      "Watcher worker started"
    );
    this.timer = setInterval(() => {
      void this.tick();
    }, config.workerPollMs);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.checker.close();
    logger.info("Watcher worker stopped");
  }

  isRunning(): boolean {
    return this.running;
  }

  async tick(): Promise<void> {
    if (this.isTicking) return;
    this.isTicking = true;
    try {
      const targets = await this.repo.claimDueTargets(config.workerConcurrency);
      if (targets.length === 0) return;
      await Promise.allSettled(targets.map((t) => this.processTarget(t)));
    } catch (err) {
      logger.error({ err }, "Worker tick failed");
    } finally {
      this.isTicking = false;
    }
  }

  async processTarget(target: WatchTarget): Promise<void> {
    const started = Date.now();
    try {
      const result = await this.checker.checkPage(target.targetUrl, target.dateQuery);
      const now = Date.now();

      if (result.blocked) {
        const blocks = target.consecutiveBlocks + 1;
        const tripped = blocks >= config.maxConsecutiveBlocks;
        const backoffSec = Math.min(900, target.intervalSec * Math.pow(2, blocks));
        await this.repo.recordTargetCheck({
          targetId: target.id,
          outcome: "blocked",
          venuesFound: 0,
          durationMs: result.durationMs,
          summary: tripped
            ? `Paused after ${blocks} consecutive blocks (${result.summary})`
            : `Blocked (${blocks}/${config.maxConsecutiveBlocks}): ${result.summary}`,
          nextCheckAt: now + backoffSec * 1000,
          status: tripped ? "blocked" : "active",
          consecutiveBlocks: blocks
        });
        logger.warn({ targetId: target.id, blocks, tripped }, "Target blocked by anti-bot");
        return;
      }

      const activeWatches = await this.repo.getActiveWatchesForTarget(target.id);
      let triggeredCount = 0;

      if (result.dateMatched && result.venues.length > 0) {
        await Promise.allSettled(
          activeWatches.map(async (watch) => {
            const match = matchWatchAgainstVenues(watch, result.venues);
            if (!match.matched) return;

            triggeredCount += 1;
            await this.repo.markWatchTriggered(watch.id, match.matchedTheatre, match.matchedShowtimes);

            const body = [
              `Movie: ${watch.movieName}`,
              `Theatre: ${match.matchedTheatre}`,
              `Showtimes: ${match.matchedShowtimes.slice(0, 8).join(", ")}`,
              watch.dateQuery ? `Date: ${watch.dateQuery}` : null,
              `Book now: ${watch.targetUrl}`
            ]
              .filter(Boolean)
              .join("\n");

            const delivery = await this.notifyFn(watch, {
              title: `Tickets Open: ${watch.movieName}`,
              message: body,
              clickUrl: watch.targetUrl,
              priority: "urgent",
              tags: "ticket,tada",
              metadata: {
                watchId: watch.id,
                movieName: watch.movieName,
                theatre: match.matchedTheatre,
                showtimes: match.matchedShowtimes
              }
            });

            await this.repo.recordDelivery({
              watchId: watch.id,
              channel: watch.channel,
              destination: watch.destination,
              status: delivery.ok ? "sent" : "failed",
              attempts: delivery.attempts,
              error: delivery.error
            });
          })
        );
      }

      const jitterFactor = 0.9 + Math.random() * 0.2;
      const nextCheckAt = now + Math.round(target.intervalSec * 1000 * jitterFactor);

      await this.repo.recordTargetCheck({
        targetId: target.id,
        outcome: "ok",
        venuesFound: result.venues.length,
        durationMs: result.durationMs,
        summary:
          triggeredCount > 0
            ? `${result.summary} - notified ${triggeredCount} subscriber(s)`
            : result.summary,
        nextCheckAt,
        consecutiveBlocks: 0,
        consecutiveErrors: 0
      });
    } catch (err) {
      const errors = target.consecutiveErrors + 1;
      const backoffSec = Math.min(600, target.intervalSec * Math.pow(2, Math.min(errors, 4)));
      const msg = err instanceof Error ? err.message : String(err);

      await this.repo.recordTargetCheck({
        targetId: target.id,
        outcome: "error",
        venuesFound: 0,
        durationMs: Date.now() - started,
        summary: `Check error: ${msg}`,
        nextCheckAt: Date.now() + backoffSec * 1000,
        consecutiveErrors: errors
      });
      logger.error({ err, targetId: target.id }, "Target check errored");
    }
  }
}
