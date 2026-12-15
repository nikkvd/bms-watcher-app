import { createClient, type Client as LibsqlClient, type InValue } from "@libsql/client";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  CheckLog,
  NotificationChannel,
  NotificationDelivery,
  TargetStatus,
  Watch,
  WatchStatus,
  WatchTarget,
  WatchWithTarget
} from "../types.js";

export interface CreateWatchInput {
  subscriberKey?: string;
  movieName: string;
  targetUrl: string;
  theatreQuery: string;
  dateQuery?: string;
  showtimeQuery?: string;
  channel: NotificationChannel;
  destination: string;
  intervalSec: number;
}

type SqlParam = string | number | null;

interface DbAdapter {
  exec(sql: string): Promise<void>;
  queryAll(sql: string, params?: SqlParam[]): Promise<Record<string, unknown>[]>;
  queryOne(sql: string, params?: SqlParam[]): Promise<Record<string, unknown> | undefined>;
  run(sql: string, params?: SqlParam[]): Promise<{ lastInsertRowid: number; changes: number }>;
  close(): Promise<void>;
}

class LocalSqliteAdapter implements DbAdapter {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async queryAll(sql: string, params: SqlParam[] = []): Promise<Record<string, unknown>[]> {
    return this.db.prepare(sql).all(...(params as SQLInputValue[])) as Record<string, unknown>[];
  }

  async queryOne(
    sql: string,
    params: SqlParam[] = []
  ): Promise<Record<string, unknown> | undefined> {
    return this.db.prepare(sql).get(...(params as SQLInputValue[])) as
      | Record<string, unknown>
      | undefined;
  }

  async run(
    sql: string,
    params: SqlParam[] = []
  ): Promise<{ lastInsertRowid: number; changes: number }> {
    const res = this.db.prepare(sql).run(...(params as SQLInputValue[]));
    return {
      lastInsertRowid: Number(res.lastInsertRowid ?? 0),
      changes: Number(res.changes ?? 0)
    };
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

class TursoAdapter implements DbAdapter {
  private readonly client: LibsqlClient;

  constructor(url: string, authToken?: string) {
    this.client = createClient({
      url,
      authToken: authToken || undefined
    });
  }

  async exec(sql: string): Promise<void> {
    const statements = sql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await this.client.execute(stmt);
    }
  }

  async queryAll(sql: string, params: SqlParam[] = []): Promise<Record<string, unknown>[]> {
    const res = await this.client.execute({ sql, args: params as InValue[] });
    return res.rows.map((row) => ({ ...row }) as Record<string, unknown>);
  }

  async queryOne(
    sql: string,
    params: SqlParam[] = []
  ): Promise<Record<string, unknown> | undefined> {
    const rows = await this.queryAll(sql, params);
    return rows[0];
  }

  async run(
    sql: string,
    params: SqlParam[] = []
  ): Promise<{ lastInsertRowid: number; changes: number }> {
    const res = await this.client.execute({ sql, args: params as InValue[] });
    return {
      lastInsertRowid: Number(res.lastInsertRowid ?? 0),
      changes: Number(res.rowsAffected ?? 0)
    };
  }

  async close(): Promise<void> {
    this.client.close();
  }
}

function normalizeUrl(raw: string): string {
  const u = new URL(raw.trim());
  u.hash = "";
  return u.toString();
}

export function buildTargetKey(targetUrl: string, dateQuery: string): string {
  const normUrl = normalizeUrl(targetUrl).toLowerCase();
  const normDate = (dateQuery || "").trim().toLowerCase();
  return crypto.createHash("sha256").update(`${normUrl}::${normDate}`).digest("hex").slice(0, 24);
}

export class WatchRepository {
  private readonly adapter: DbAdapter;
  readonly dialect: "sqlite" | "turso";

  constructor(opts: string | { dbPath: string; tursoUrl?: string; tursoAuthToken?: string }) {
    if (typeof opts === "string") {
      this.adapter = new LocalSqliteAdapter(opts);
      this.dialect = "sqlite";
    } else if (opts.tursoUrl) {
      this.adapter = new TursoAdapter(opts.tursoUrl, opts.tursoAuthToken);
      this.dialect = "turso";
    } else {
      this.adapter = new LocalSqliteAdapter(opts.dbPath);
      this.dialect = "sqlite";
    }
  }

  async init(): Promise<void> {
    await this.migrate();
  }

  async close(): Promise<void> {
    await this.adapter.close();
  }

  async ping(): Promise<boolean> {
    const row = await this.adapter.queryOne("SELECT 1 AS ok");
    return Number(row?.ok) === 1;
  }

  private async migrate(): Promise<void> {
    await this.adapter.exec(`
      CREATE TABLE IF NOT EXISTS subscribers (
        subscriber_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watch_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_key TEXT NOT NULL UNIQUE,
        target_url TEXT NOT NULL,
        date_query TEXT NOT NULL DEFAULT '',
        interval_sec INTEGER NOT NULL DEFAULT 30,
        status TEXT NOT NULL DEFAULT 'active',
        consecutive_blocks INTEGER NOT NULL DEFAULT 0,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_checked_at INTEGER,
        next_check_at INTEGER NOT NULL,
        last_summary TEXT NOT NULL DEFAULT 'Queued for first check',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watch_targets_due
        ON watch_targets(status, next_check_at);

      CREATE TABLE IF NOT EXISTS watches (
        id TEXT PRIMARY KEY,
        target_id INTEGER NOT NULL REFERENCES watch_targets(id) ON DELETE CASCADE,
        subscriber_key TEXT NOT NULL DEFAULT 'default',
        movie_name TEXT NOT NULL,
        target_url TEXT NOT NULL,
        theatre_query TEXT NOT NULL,
        date_query TEXT NOT NULL DEFAULT '',
        showtime_query TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL,
        destination TEXT NOT NULL,
        interval_sec INTEGER NOT NULL DEFAULT 30,
        status TEXT NOT NULL DEFAULT 'active',
        matched_theatre TEXT,
        matched_showtimes TEXT NOT NULL DEFAULT '[]',
        triggered_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watches_target_status
        ON watches(target_id, status);

      CREATE INDEX IF NOT EXISTS idx_watches_subscriber
        ON watches(subscriber_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS check_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_id INTEGER NOT NULL REFERENCES watch_targets(id) ON DELETE CASCADE,
        outcome TEXT NOT NULL,
        venues_found INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_check_logs_target
        ON check_logs(target_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS notification_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        destination TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_deliveries_watch
        ON notification_deliveries(watch_id, created_at DESC);
    `);
  }

  async createWatch(input: CreateWatchInput): Promise<WatchWithTarget> {
    const now = Date.now();
    const targetUrl = normalizeUrl(input.targetUrl);
    const dateQuery = (input.dateQuery || "").trim();
    const targetKey = buildTargetKey(targetUrl, dateQuery);

    const existingTarget = await this.adapter.queryOne(
      "SELECT * FROM watch_targets WHERE target_key = ?",
      [targetKey]
    );

    let targetId: number;
    if (existingTarget) {
      targetId = Number(existingTarget.id);
      const nextInterval = Math.min(Number(existingTarget.interval_sec), input.intervalSec);
      await this.adapter.run(
        `UPDATE watch_targets
         SET interval_sec = ?, status = 'active', next_check_at = MIN(next_check_at, ?), updated_at = ?
         WHERE id = ?`,
        [nextInterval, now, now, targetId]
      );
    } else {
      const insertTarget = await this.adapter.run(
        `INSERT INTO watch_targets
         (target_key, target_url, date_query, interval_sec, status, next_check_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
        [targetKey, targetUrl, dateQuery, input.intervalSec, now, now, now]
      );
      targetId = insertTarget.lastInsertRowid;
    }

    const id = crypto.randomUUID();
    await this.adapter.run(
      `INSERT INTO watches
       (id, target_id, subscriber_key, movie_name, target_url, theatre_query, date_query, showtime_query,
        channel, destination, interval_sec, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [
        id,
        targetId,
        (input.subscriberKey || "default").trim(),
        input.movieName.trim(),
        targetUrl,
        input.theatreQuery.trim(),
        dateQuery,
        (input.showtimeQuery || "").trim(),
        input.channel,
        input.destination.trim(),
        input.intervalSec,
        now,
        now
      ]
    );

    return (await this.getWatchById(id))!;
  }

  async listWatches(
    opts: { status?: WatchStatus; subscriberKey?: string; limit?: number } = {}
  ): Promise<WatchWithTarget[]> {
    const clauses: string[] = [];
    const params: SqlParam[] = [];

    if (opts.status) {
      clauses.push("w.status = ?");
      params.push(opts.status);
    }
    if (opts.subscriberKey) {
      clauses.push("w.subscriber_key = ?");
      params.push(opts.subscriberKey);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, opts.limit || 100));
    params.push(limit);

    const rows = await this.adapter.queryAll(
      `SELECT w.*, t.status AS target_status, t.last_checked_at, t.last_summary
       FROM watches w
       JOIN watch_targets t ON t.id = w.target_id
       ${where}
       ORDER BY w.created_at DESC
       LIMIT ?`,
      params
    );

    return rows.map((r) => this.mapWatchWithTarget(r));
  }

  async countActiveWatchesForSubscriber(subscriberKey: string): Promise<number> {
    const row = await this.adapter.queryOne(
      "SELECT COUNT(*) AS cnt FROM watches WHERE subscriber_key = ? AND status = 'active'",
      [subscriberKey]
    );
    return Number(row?.cnt || 0);
  }

  async claimEarlyAccessSpot(
    subscriberKey: string,
    maxUsers: number
  ): Promise<{ allowed: boolean; currentUsers: number; maxUsers: number }> {
    const existing = await this.adapter.queryOne(
      "SELECT subscriber_key FROM subscribers WHERE subscriber_key = ?",
      [subscriberKey]
    );
    const countRow = await this.adapter.queryOne("SELECT COUNT(*) AS cnt FROM subscribers");
    const currentUsers = Number(countRow?.cnt || 0);

    if (existing) {
      return { allowed: true, currentUsers, maxUsers };
    }

    if (currentUsers >= maxUsers) {
      return { allowed: false, currentUsers, maxUsers };
    }

    await this.adapter.run(
      "INSERT OR IGNORE INTO subscribers (subscriber_key, created_at) VALUES (?, ?)",
      [subscriberKey, Date.now()]
    );
    const afterRow = await this.adapter.queryOne("SELECT COUNT(*) AS cnt FROM subscribers");
    return {
      allowed: true,
      currentUsers: Number(afterRow?.cnt || currentUsers + 1),
      maxUsers
    };
  }

  async getEarlyAccessStatus(
    maxUsers: number,
    subscriberKey?: string
  ): Promise<{ currentUsers: number; maxUsers: number; isFull: boolean; hasSpot: boolean }> {
    const countRow = await this.adapter.queryOne("SELECT COUNT(*) AS cnt FROM subscribers");
    const currentUsers = Number(countRow?.cnt || 0);
    let hasSpot = false;
    if (subscriberKey) {
      const existing = await this.adapter.queryOne(
        "SELECT subscriber_key FROM subscribers WHERE subscriber_key = ?",
        [subscriberKey]
      );
      hasSpot = Boolean(existing);
    }
    return {
      currentUsers,
      maxUsers,
      isFull: currentUsers >= maxUsers,
      hasSpot
    };
  }

  async getWatchById(id: string): Promise<WatchWithTarget | null> {
    const row = await this.adapter.queryOne(
      `SELECT w.*, t.status AS target_status, t.last_checked_at, t.last_summary
       FROM watches w
       JOIN watch_targets t ON t.id = w.target_id
       WHERE w.id = ?`,
      [id]
    );

    return row ? this.mapWatchWithTarget(row) : null;
  }

  async updateWatchStatus(id: string, status: WatchStatus): Promise<WatchWithTarget | null> {
    const existing = await this.getWatchById(id);
    if (!existing) return null;

    const now = Date.now();
    await this.adapter.run("UPDATE watches SET status = ?, updated_at = ? WHERE id = ?", [
      status,
      now,
      id
    ]);

    await this.syncTargetStatus(existing.targetId, now);
    return this.getWatchById(id);
  }

  async deleteWatch(id: string): Promise<boolean> {
    const existing = await this.getWatchById(id);
    if (!existing) return false;

    const res = await this.adapter.run("DELETE FROM watches WHERE id = ?", [id]);
    const remaining = await this.adapter.queryOne(
      "SELECT COUNT(*) AS cnt FROM watches WHERE target_id = ?",
      [existing.targetId]
    );

    if (Number(remaining?.cnt || 0) === 0) {
      await this.adapter.run("DELETE FROM watch_targets WHERE id = ?", [existing.targetId]);
    } else {
      await this.syncTargetStatus(existing.targetId, Date.now());
    }

    return res.changes > 0;
  }

  private async syncTargetStatus(targetId: number, now: number): Promise<void> {
    const row = await this.adapter.queryOne(
      `SELECT COUNT(*) AS active_cnt, MIN(interval_sec) AS min_interval
       FROM watches
       WHERE target_id = ? AND status = 'active'`,
      [targetId]
    );

    if (Number(row?.active_cnt || 0) > 0) {
      await this.adapter.run(
        `UPDATE watch_targets
         SET status = 'active', interval_sec = ?, consecutive_blocks = 0, next_check_at = MIN(next_check_at, ?), updated_at = ?
         WHERE id = ?`,
        [Number(row?.min_interval ?? 30), now, now, targetId]
      );
    } else {
      await this.adapter.run("UPDATE watch_targets SET status = 'paused', updated_at = ? WHERE id = ?", [
        now,
        targetId
      ]);
    }
  }

  async claimDueTargets(limit: number): Promise<WatchTarget[]> {
    const now = Date.now();
    const lockUntil = now + 120_000;

    const rows = await this.adapter.queryAll(
      `SELECT * FROM watch_targets
       WHERE status = 'active' AND next_check_at <= ?
       ORDER BY next_check_at ASC
       LIMIT ?`,
      [now, limit]
    );

    if (rows.length === 0) return [];

    for (const r of rows) {
      await this.adapter.run("UPDATE watch_targets SET next_check_at = ?, updated_at = ? WHERE id = ?", [
        lockUntil,
        now,
        Number(r.id)
      ]);
    }

    return rows.map((r) => this.mapTarget(r));
  }

  async getActiveWatchesForTarget(targetId: number): Promise<Watch[]> {
    const rows = await this.adapter.queryAll(
      "SELECT * FROM watches WHERE target_id = ? AND status = 'active'",
      [targetId]
    );
    return rows.map((r) => this.mapWatch(r));
  }

  async markWatchTriggered(
    watchId: string,
    matchedTheatre: string,
    matchedShowtimes: string[]
  ): Promise<void> {
    const now = Date.now();
    const existing = await this.getWatchById(watchId);
    await this.adapter.run(
      `UPDATE watches
       SET status = 'triggered', matched_theatre = ?, matched_showtimes = ?, triggered_at = ?, updated_at = ?
       WHERE id = ?`,
      [matchedTheatre, JSON.stringify(matchedShowtimes), now, now, watchId]
    );

    if (existing) {
      await this.syncTargetStatus(existing.targetId, now);
    }
  }

  async recordTargetCheck(opts: {
    targetId: number;
    outcome: "ok" | "blocked" | "error";
    venuesFound: number;
    durationMs: number;
    summary: string;
    nextCheckAt: number;
    status?: TargetStatus;
    consecutiveBlocks?: number;
    consecutiveErrors?: number;
  }): Promise<void> {
    const now = Date.now();
    await this.adapter.run(
      `UPDATE watch_targets
       SET last_checked_at = ?, next_check_at = ?, last_summary = ?,
           status = COALESCE(?, status),
           consecutive_blocks = COALESCE(?, consecutive_blocks),
           consecutive_errors = COALESCE(?, consecutive_errors),
           updated_at = ?
       WHERE id = ?`,
      [
        now,
        opts.nextCheckAt,
        opts.summary,
        opts.status ?? null,
        opts.consecutiveBlocks ?? null,
        opts.consecutiveErrors ?? null,
        now,
        opts.targetId
      ]
    );

    await this.adapter.run(
      `INSERT INTO check_logs (target_id, outcome, venues_found, duration_ms, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [opts.targetId, opts.outcome, opts.venuesFound, opts.durationMs, opts.summary, now]
    );

    await this.adapter.run(
      `DELETE FROM check_logs
       WHERE target_id = ? AND id NOT IN (
         SELECT id FROM check_logs WHERE target_id = ? ORDER BY id DESC LIMIT 50
       )`,
      [opts.targetId, opts.targetId]
    );
  }

  async recordDelivery(opts: {
    watchId: string;
    channel: NotificationChannel;
    destination: string;
    status: "sent" | "failed";
    attempts: number;
    error?: string | null;
  }): Promise<void> {
    await this.adapter.run(
      `INSERT INTO notification_deliveries (watch_id, channel, destination, status, attempts, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        opts.watchId,
        opts.channel,
        opts.destination,
        opts.status,
        opts.attempts,
        opts.error ?? null,
        Date.now()
      ]
    );
  }

  async getCheckLogsForWatch(watchId: string, limit = 20): Promise<CheckLog[]> {
    const watch = await this.getWatchById(watchId);
    if (!watch) return [];
    const rows = await this.adapter.queryAll(
      "SELECT * FROM check_logs WHERE target_id = ? ORDER BY id DESC LIMIT ?",
      [watch.targetId, limit]
    );

    return rows.map((r) => ({
      id: Number(r.id),
      targetId: Number(r.target_id),
      outcome: r.outcome as CheckLog["outcome"],
      venuesFound: Number(r.venues_found),
      durationMs: Number(r.duration_ms),
      summary: String(r.summary),
      createdAt: Number(r.created_at)
    }));
  }

  async getDeliveriesForWatch(watchId: string): Promise<NotificationDelivery[]> {
    const rows = await this.adapter.queryAll(
      "SELECT * FROM notification_deliveries WHERE watch_id = ? ORDER BY id DESC LIMIT 20",
      [watchId]
    );
    return rows.map((r) => ({
      id: Number(r.id),
      watchId: String(r.watch_id),
      channel: r.channel as NotificationChannel,
      destination: String(r.destination),
      status: r.status as NotificationDelivery["status"],
      attempts: Number(r.attempts),
      error: r.error ? String(r.error) : null,
      createdAt: Number(r.created_at)
    }));
  }

  async getStats(subscriberKey?: string): Promise<{
    totalWatches: number;
    activeWatches: number;
    triggeredWatches: number;
    activeTargets: number;
    blockedTargets: number;
  }> {
    const w = subscriberKey
      ? await this.adapter.queryOne(
          `SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
             SUM(CASE WHEN status = 'triggered' THEN 1 ELSE 0 END) AS triggered
           FROM watches
           WHERE subscriber_key = ?`,
          [subscriberKey]
        )
      : await this.adapter.queryOne(
          `SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
             SUM(CASE WHEN status = 'triggered' THEN 1 ELSE 0 END) AS triggered
           FROM watches`
        );

    const t = subscriberKey
      ? await this.adapter.queryOne(
          `SELECT
             COUNT(DISTINCT CASE WHEN t.status = 'active' THEN t.id END) AS active,
             COUNT(DISTINCT CASE WHEN t.status = 'blocked' THEN t.id END) AS blocked
           FROM watch_targets t
           JOIN watches w ON w.target_id = t.id
           WHERE w.subscriber_key = ?`,
          [subscriberKey]
        )
      : await this.adapter.queryOne(
          `SELECT
             SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
             SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked
           FROM watch_targets`
        );

    return {
      totalWatches: Number(w?.total || 0),
      activeWatches: Number(w?.active || 0),
      triggeredWatches: Number(w?.triggered || 0),
      activeTargets: Number(t?.active || 0),
      blockedTargets: Number(t?.blocked || 0)
    };
  }

  private mapTarget(r: Record<string, unknown>): WatchTarget {
    return {
      id: Number(r.id),
      targetKey: String(r.target_key),
      targetUrl: String(r.target_url),
      dateQuery: String(r.date_query || ""),
      intervalSec: Number(r.interval_sec),
      status: r.status as TargetStatus,
      consecutiveBlocks: Number(r.consecutive_blocks || 0),
      consecutiveErrors: Number(r.consecutive_errors || 0),
      lastCheckedAt: r.last_checked_at != null ? Number(r.last_checked_at) : null,
      nextCheckAt: Number(r.next_check_at),
      lastSummary: String(r.last_summary || ""),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at)
    };
  }

  private mapWatch(r: Record<string, unknown>): Watch {
    let showtimes: string[] = [];
    try {
      showtimes = JSON.parse(String(r.matched_showtimes || "[]"));
    } catch {
      showtimes = [];
    }

    return {
      id: String(r.id),
      targetId: Number(r.target_id),
      subscriberKey: String(r.subscriber_key),
      movieName: String(r.movie_name),
      targetUrl: String(r.target_url),
      theatreQuery: String(r.theatre_query),
      dateQuery: String(r.date_query || ""),
      showtimeQuery: String(r.showtime_query || ""),
      channel: r.channel as NotificationChannel,
      destination: String(r.destination),
      intervalSec: Number(r.interval_sec),
      status: r.status as WatchStatus,
      matchedTheatre: r.matched_theatre ? String(r.matched_theatre) : null,
      matchedShowtimes: showtimes,
      triggeredAt: r.triggered_at != null ? Number(r.triggered_at) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at)
    };
  }

  private mapWatchWithTarget(r: Record<string, unknown>): WatchWithTarget {
    return {
      ...this.mapWatch(r),
      targetStatus: (r.target_status as TargetStatus) || "active",
      lastCheckedAt: r.last_checked_at != null ? Number(r.last_checked_at) : null,
      lastSummary: String(r.last_summary || "")
    };
  }
}
