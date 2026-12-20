import { chromium, type Browser, type BrowserContext } from "playwright";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { PageCheckResult, VenueShowtime } from "../types.js";

export interface ShowChecker {
  checkPage(targetUrl: string, dateQuery: string): Promise<PageCheckResult>;
  close(): Promise<void>;
}

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
];

export class PlaywrightShowChecker implements ShowChecker {
  private browser: Browser | null = null;
  private proxyIndex = 0;

  private nextProxy(): string | undefined {
    if (config.proxyUrls.length === 0) return undefined;
    const proxy = config.proxyUrls[this.proxyIndex % config.proxyUrls.length];
    this.proxyIndex += 1;
    return proxy;
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }
    this.browser = await chromium.launch({
      headless: true,
      args: [
        "--disable-blink-features=AutomationControlled",
        "--no-sandbox",
        "--disable-setuid-sandbox"
      ]
    });
    return this.browser;
  }

  async checkPage(targetUrl: string, dateQuery: string): Promise<PageCheckResult> {
    const started = Date.now();
    const browser = await this.getBrowser();
    const proxyServer = this.nextProxy();
    const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

    let context: BrowserContext | null = null;
    try {
      context = await browser.newContext({
        userAgent: ua,
        viewport: { width: 1366, height: 800 },
        locale: "en-IN",
        timezoneId: "Asia/Kolkata",
        ...(proxyServer ? { proxy: { server: proxyServer } } : {})
      });

      const page = await context.newPage();

      // Block heavy assets to speed up checks and reduce proxy bandwidth
      await page.route("**/*", (route) => {
        const type = route.request().resourceType();
        if (type === "image" || type === "font" || type === "media") {
          return route.abort();
        }
        return route.continue();
      });

      await page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: 25_000
      });

      // Wait briefly for React hydration / XHR showtimes or Cloudflare challenge
      await page
        .waitForFunction(
          () => {
            const text = document.body?.innerText || "";
            return (
              /\b(?:0?[1-9]|1[0-2]):[0-5]\d\s*(?:AM|PM)\b/i.test(text) ||
              /verify you are human|no shows available|currently no shows|coming soon/i.test(text)
            );
          },
          { timeout: 8000 }
        )
        .catch(() => undefined);

      const evaluated = await page.evaluate(
        ({ dateFilter, origUrl }: { dateFilter: string; origUrl: string }) => {
        const targetUrl = origUrl;
        const TIME_RE = /\b(?:0?[1-9]|1[0-2]):[0-5]\d\s*(?:AM|PM)\b/gi;
        const title = (document.title || "").toLowerCase();
        const bodyText = (document.body?.innerText || "").trim();
        const lowerBody = bodyText.slice(0, 3500).toLowerCase();

        const blocked =
          title.includes("just a moment") ||
          title.includes("attention required") ||
          title.includes("access denied") ||
          lowerBody.includes("verify you are human") ||
          lowerBody.includes("checking your browser") ||
          Boolean(
            document.querySelector(
              'iframe[src*="challenges.cloudflare.com"], #challenge-running, .cf-turnstile'
            )
          );

        if (blocked) {
          return {
            blocked: true,
            blockReason: "Cloudflare / CAPTCHA verification required",
            dateMatched: false,
            venues: [] as VenueShowtime[]
          };
        }

        let dateMatched = true;
        const dq = (dateFilter || "").trim().toLowerCase();
        const extractCode = (v: string): string | null => {
          const m = v.match(/\b(20\d{6})\b/);
          return m ? m[1] : null;
        };
        const expectedDateCode = extractCode(dq) || extractCode(targetUrl);

        if (expectedDateCode) {
          const currentCode = extractCode(window.location.href);
          if (currentCode && currentCode !== expectedDateCode) {
            dateMatched = false;
          } else {
            const linkDates = new Set<string>();
            document.querySelectorAll('a[href*="/buytickets/"]').forEach((a) => {
              const c = extractCode(a.getAttribute("href") || "");
              if (c) linkDates.add(c);
            });
            if (linkDates.size > 0 && !linkDates.has(expectedDateCode)) {
              dateMatched = false;
            }
          }
        } else if (dq) {
          dateMatched = false;
          const dateEls = document.querySelectorAll(
            '[aria-selected="true"], [class*="selected"], [class*="active"]'
          );
          for (const el of dateEls) {
            const t = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
            if (t && t.length < 40 && t.includes(dq)) {
              dateMatched = true;
              break;
            }
          }
        }

        // Extract venue rows: prefer innermost venue containers and never pick page-level wrappers
        const venues: VenueShowtime[] = [];
        const seen = new Set<string>();
        const h1Text = (document.querySelector("h1")?.textContent || "").trim().toLowerCase();
        const candidates = Array.from(document.querySelectorAll("[data-venue-code], li, div"));

        for (const el of candidates) {
          // Never treat a container that wraps the page <h1> as a venue row
          if (el.querySelector("h1")) continue;

          const text = ((el as HTMLElement).innerText || "").trim();
          if (!text || text.length > 1800 || text.length < 10) continue;

          const times = text.match(TIME_RE);
          TIME_RE.lastIndex = 0;
          if (!times || times.length === 0) continue;

          // Skip wrapper elements that contain a smaller child div/li which already holds times + a name
          const hasInnerVenueWrapper = Array.from(el.children).some((child) => {
            const ct = ((child as HTMLElement).innerText || "").trim();
            if (ct.length < 10) return false;
            const cTimes = ct.match(TIME_RE);
            TIME_RE.lastIndex = 0;
            if (!cTimes || cTimes.length === 0) return false;
            const cLines = ct.split("\n").map((l) => l.trim()).filter(Boolean);
            return cLines.length >= 2 && !TIME_RE.test(cLines[0]);
          });
          TIME_RE.lastIndex = 0;
          if (hasInnerVenueWrapper) continue;

          const lines = text
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
          if (lines.length === 0) continue;

          if (el.children.length > 12) continue;

          // Prefer an explicit cinema link/heading inside the row, otherwise first non-time line
          const cinemaLink = el.querySelector('a[href*="/cinemas/"], a[href*="/buytickets/"], h2, h3, h4');
          const linkText = (cinemaLink?.textContent || "").trim();
          const theatre =
            linkText && !TIME_RE.test(linkText) && linkText.length <= 140
              ? linkText
              : lines[0];
          TIME_RE.lastIndex = 0;

          if (!theatre || theatre.length > 140 || TIME_RE.test(theatre)) {
            TIME_RE.lastIndex = 0;
            continue;
          }
          TIME_RE.lastIndex = 0;

          if (h1Text && theatre.toLowerCase() === h1Text) continue;

          const uniqueTimes = [...new Set(times.map((t) => t.replace(/\s+/g, " ").trim().toUpperCase()))];
          const key = `${theatre.toLowerCase()}::${uniqueTimes.join(",")}`;
          if (seen.has(key)) continue;
          seen.add(key);

          venues.push({
            theatre,
            showtimes: uniqueTimes,
            rawText: text
          });
        }

        return {
          blocked: false,
          dateMatched,
          venues
        };
      }, { dateFilter: dateQuery, origUrl: targetUrl });

      const durationMs = Date.now() - started;

      if (evaluated.blocked) {
        return {
          blocked: true,
          blockReason: evaluated.blockReason,
          dateMatched: false,
          venues: [],
          summary: evaluated.blockReason || "Blocked by anti-bot protection",
          durationMs
        };
      }

      const summary = !evaluated.dateMatched
        ? `Date "${dateQuery}" not active on page yet`
        : evaluated.venues.length > 0
          ? `Checked ${evaluated.venues.length} venue(s)`
          : "No showtimes listed yet";

      return {
        blocked: false,
        dateMatched: evaluated.dateMatched,
        venues: evaluated.venues,
        summary,
        durationMs
      };
    } finally {
      if (context) {
        await context.close().catch((err) => {
          logger.warn({ err }, "Failed to close Playwright context");
        });
      }
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close().catch(() => undefined);
      this.browser = null;
    }
  }
}

export class MockShowChecker implements ShowChecker {
  private responder: (targetUrl: string, dateQuery: string) => Promise<PageCheckResult> | PageCheckResult;

  constructor(
    responder?: (targetUrl: string, dateQuery: string) => Promise<PageCheckResult> | PageCheckResult
  ) {
    this.responder =
      responder ??
      (() => ({
        blocked: false,
        dateMatched: true,
        venues: [],
        summary: "Mock: no shows yet",
        durationMs: 5
      }));
  }

  setResponder(
    responder: (targetUrl: string, dateQuery: string) => Promise<PageCheckResult> | PageCheckResult
  ): void {
    this.responder = responder;
  }

  async checkPage(targetUrl: string, dateQuery: string): Promise<PageCheckResult> {
    return this.responder(targetUrl, dateQuery);
  }

  async close(): Promise<void> {
    return undefined;
  }
}
