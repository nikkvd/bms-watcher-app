import crypto from "node:crypto";
import { config } from "../config.js";
import type { NotificationChannel } from "../types.js";

export interface NotificationPayload {
  title: string;
  message: string;
  clickUrl?: string;
  priority?: "default" | "high" | "urgent";
  tags?: string;
  metadata?: Record<string, unknown>;
}

export interface DeliveryResult {
  ok: boolean;
  attempts: number;
  error: string | null;
}

export function toHeaderSafe(value: string): string {
  return String(value || "")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[^\x20-\xFF]/g, "");
}

export function normalizeNtfyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return `https://ntfy.sh/${trimmed.replace(/^\/+/, "")}`;
}

async function sendOnce(
  channel: NotificationChannel,
  destination: string,
  payload: NotificationPayload
): Promise<void> {
  if (channel === "ntfy") {
    const url = normalizeNtfyUrl(destination);
    const headers: Record<string, string> = {
      Title: toHeaderSafe(payload.title),
      Priority: toHeaderSafe(payload.priority || "urgent"),
      Tags: toHeaderSafe(payload.tags || "ticket,tada")
    };
    if (payload.clickUrl) {
      headers.Click = toHeaderSafe(payload.clickUrl);
    }

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: payload.message,
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`ntfy HTTP ${res.status}: ${text || res.statusText}`);
    }
    return;
  }

  if (channel === "telegram") {
    if (!config.telegramBotToken) {
      throw new Error("TELEGRAM_BOT_TOKEN is not configured on the server");
    }
    const apiUrl = `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`;
    const text = `*${payload.title}*\n${payload.message}`;
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: destination.trim(),
        text,
        parse_mode: "Markdown"
      }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Telegram HTTP ${res.status}: ${body || res.statusText}`);
    }
    return;
  }

  if (channel === "webhook") {
    const body = JSON.stringify({
      event: "show_opened",
      title: payload.title,
      message: payload.message,
      clickUrl: payload.clickUrl,
      metadata: payload.metadata ?? {},
      timestamp: new Date().toISOString()
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json"
    };
    if (config.webhookSigningSecret) {
      const sig = crypto
        .createHmac("sha256", config.webhookSigningSecret)
        .update(body)
        .digest("hex");
      headers["X-BMS-Signature"] = `sha256=${sig}`;
    }

    const res = await fetch(destination.trim(), {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Webhook HTTP ${res.status}: ${text || res.statusText}`);
    }
    return;
  }

  throw new Error(`Unsupported channel: ${String(channel)}`);
}

export async function sendNotificationWithRetry(
  channel: NotificationChannel,
  destination: string,
  payload: NotificationPayload,
  maxAttempts = 3
): Promise<DeliveryResult> {
  let lastError = "Unknown error";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await sendOnce(channel, destination, payload);
      return { ok: true, attempts: attempt, error: null };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts) {
        const delayMs = 400 * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  return { ok: false, attempts: maxAttempts, error: lastError };
}
