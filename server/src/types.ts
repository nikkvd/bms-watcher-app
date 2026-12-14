export type NotificationChannel = "ntfy" | "telegram" | "webhook";

export type WatchStatus = "active" | "paused" | "triggered" | "blocked";

export type TargetStatus = "active" | "paused" | "blocked";

export interface WatchTarget {
  id: number;
  targetKey: string;
  targetUrl: string;
  dateQuery: string;
  intervalSec: number;
  status: TargetStatus;
  consecutiveBlocks: number;
  consecutiveErrors: number;
  lastCheckedAt: number | null;
  nextCheckAt: number;
  lastSummary: string;
  createdAt: number;
  updatedAt: number;
}

export interface Watch {
  id: string;
  targetId: number;
  subscriberKey: string;
  movieName: string;
  targetUrl: string;
  theatreQuery: string;
  dateQuery: string;
  showtimeQuery: string;
  channel: NotificationChannel;
  destination: string;
  intervalSec: number;
  status: WatchStatus;
  matchedTheatre: string | null;
  matchedShowtimes: string[];
  triggeredAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WatchWithTarget extends Watch {
  targetStatus: TargetStatus;
  lastCheckedAt: number | null;
  lastSummary: string;
}

export interface CheckLog {
  id: number;
  targetId: number;
  outcome: "ok" | "blocked" | "error";
  venuesFound: number;
  durationMs: number;
  summary: string;
  createdAt: number;
}

export interface NotificationDelivery {
  id: number;
  watchId: string;
  channel: NotificationChannel;
  destination: string;
  status: "sent" | "failed";
  attempts: number;
  error: string | null;
  createdAt: number;
}

export interface VenueShowtime {
  theatre: string;
  showtimes: string[];
  rawText: string;
}

export interface PageCheckResult {
  blocked: boolean;
  blockReason?: string;
  dateMatched: boolean;
  venues: VenueShowtime[];
  summary: string;
  durationMs: number;
}
