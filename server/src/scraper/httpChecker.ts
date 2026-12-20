import * as cheerio from "cheerio";
import { config } from "../config.js";
import type { PageCheckResult, VenueShowtime } from "../types.js";
import type { ShowChecker } from "./checker.js";

const TIME_RE = /\b(?:0?[1-9]|1[0-2]):[0-5]\d\s*(?:AM|PM)\b/gi;

function extractDateCode(value: string): string | null {
  const m = value.match(/\b(20\d{6})\b/);
  return m ? m[1] : null;
}

function formatDateTokens(dq: string): string[] {
  const tokens = [dq];
  if (/^\d{8}$/.test(dq)) {
    const monthIdx = Number(dq.slice(4, 6)) - 1;
    const day = Number(dq.slice(6, 8));
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    if (monthIdx >= 0 && monthIdx < 12) {
      const m = months[monthIdx];
      tokens.push(`${day} ${m}`, `${String(day).padStart(2, "0")} ${m}`);
    }
  }
  return tokens;
}

function buildFetchUrl(targetUrl: string): string {
  const encoded = encodeURIComponent(targetUrl);
  if (config.proxyFetchTemplate) {
    return config.proxyFetchTemplate.replace("{URL}", encoded);
  }
  if (config.scraperApiKey) {
    return `https://api.scraperapi.com?api_key=${encodeURIComponent(config.scraperApiKey)}&url=${encoded}&render=true`;
  }
  if (config.zenrowsApiKey) {
    return `https://api.zenrows.com/v1/?apikey=${encodeURIComponent(config.zenrowsApiKey)}&url=${encoded}&js_render=true`;
  }
  return targetUrl;
}

export function parseBookMyShowHtml(
  html: string,
  targetUrl: string,
  dateQuery: string,
  durationMs = 0,
  finalUrl?: string
): PageCheckResult {
  const $ = cheerio.load(html.replace(/>\s*</g, ">\n<"));
  const title = $("title").text().toLowerCase();
  const bodyText = $("body").text().replace(/\s+/g, " ").trim();
  const lowerBody = bodyText.slice(0, 4000).toLowerCase();

  const blocked =
    title.includes("just a moment") ||
    title.includes("attention required") ||
    title.includes("access denied") ||
    lowerBody.includes("verify you are human") ||
    lowerBody.includes("checking your browser") ||
    $("#challenge-running, .cf-turnstile, iframe[src*='challenges.cloudflare.com']").length > 0;

  if (blocked) {
    return {
      blocked: true,
      blockReason: "Cloudflare / CAPTCHA verification required",
      dateMatched: false,
      venues: [],
      summary: "Cloudflare / CAPTCHA verification required",
      durationMs
    };
  }

  let dateMatched = true;
  const dq = (dateQuery || "").trim().toLowerCase();
  const expectedDateCode = extractDateCode(dq) || extractDateCode(targetUrl);
  let fallbackDateFound: string | null = null;

  if (expectedDateCode) {
    if (finalUrl) {
      const finalCode = extractDateCode(finalUrl);
      if (finalCode && finalCode !== expectedDateCode) {
        dateMatched = false;
        fallbackDateFound = finalCode;
      }
    }

    if (dateMatched) {
      const linkDates = new Set<string>();
      $('a[href*="/buytickets/"]').each((_i, el) => {
        const href = $(el).attr("href") || "";
        const code = extractDateCode(href);
        if (code) linkDates.add(code);
      });

      if (linkDates.size > 0 && !linkDates.has(expectedDateCode)) {
        dateMatched = false;
        fallbackDateFound = [...linkDates][0] || null;
      }
    }
  } else if (dq) {
    const tokens = formatDateTokens(dq);
    dateMatched = false;
    $('[aria-selected="true"], [class*="selected"], [class*="active"]').each((_i, el) => {
      const t = $(el).text().replace(/\s+/g, " ").trim().toLowerCase();
      if (t && t.length < 40 && tokens.some((tok) => t.includes(tok))) {
        dateMatched = true;
        return false;
      }
      return undefined;
    });
  }

  const h1Text = $("h1").first().text().trim().toLowerCase();
  const venues: VenueShowtime[] = [];
  const seen = new Set<string>();

  $("[data-venue-code], li, div").each((_i, el) => {
    const $el = $(el);
    if ($el.find("h1").length > 0) return;

    const text = $el.text().replace(/[ \t]+/g, " ").trim();
    if (!text || text.length > 1800 || text.length < 10) return;

    const times = text.match(TIME_RE);
    TIME_RE.lastIndex = 0;
    if (!times || times.length === 0) return;

    let hasInnerWrapper = false;
    $el.children().each((_j, child) => {
      const ct = $(child).text().trim();
      if (ct.length < 10) return;
      const cTimes = ct.match(TIME_RE);
      TIME_RE.lastIndex = 0;
      if (cTimes && cTimes.length > 0) {
        const cLines = ct
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        if (cLines.length >= 2 && !TIME_RE.test(cLines[0])) {
          TIME_RE.lastIndex = 0;
          hasInnerWrapper = true;
          return false;
        }
        TIME_RE.lastIndex = 0;
      }
      return undefined;
    });
    if (hasInnerWrapper) return;

    const cinemaLink = $el
      .find('a[href*="/cinemas/"], a[href*="/buytickets/"], h2, h3, h4')
      .first()
      .text()
      .trim();

    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    const theatre =
      cinemaLink && !TIME_RE.test(cinemaLink) && cinemaLink.length <= 140
        ? cinemaLink
        : lines[0] || "";
    TIME_RE.lastIndex = 0;

    if (!theatre || theatre.length > 140 || TIME_RE.test(theatre)) {
      TIME_RE.lastIndex = 0;
      return;
    }
    TIME_RE.lastIndex = 0;

    if (h1Text && theatre.toLowerCase() === h1Text) return;

    const uniqueTimes = [...new Set(times.map((t) => t.replace(/\s+/g, " ").trim().toUpperCase()))];
    const key = `${theatre.toLowerCase()}::${uniqueTimes.join(",")}`;
    if (seen.has(key)) return;
    seen.add(key);

    venues.push({
      theatre,
      showtimes: uniqueTimes,
      rawText: text
    });
  });

  const summary = !dateMatched
    ? fallbackDateFound
      ? `Date ${expectedDateCode || dateQuery} not open yet (BookMyShow fell back to ${fallbackDateFound})`
      : `Date "${dateQuery || expectedDateCode}" not active on page yet`
    : venues.length > 0
      ? `Checked ${venues.length} venue(s)`
      : "No showtimes listed yet";

  return {
    blocked: false,
    dateMatched,
    venues,
    summary,
    durationMs
  };
}

export class HttpShowChecker implements ShowChecker {
  async checkPage(targetUrl: string, dateQuery: string): Promise<PageCheckResult> {
    const started = Date.now();
    const fetchUrl = buildFetchUrl(targetUrl);

    const res = await fetch(fetchUrl, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-IN,en;q=0.9"
      },
      signal: AbortSignal.timeout(30_000)
    });

    const durationMs = Date.now() - started;

    if (res.status === 403 || res.status === 429 || res.status === 503) {
      return {
        blocked: true,
        blockReason: `HTTP ${res.status} anti-bot block`,
        dateMatched: false,
        venues: [],
        summary: `HTTP ${res.status} anti-bot block`,
        durationMs
      };
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const detail = errBody ? ` - ${errBody.slice(0, 180)}` : "";
      throw new Error(`HTTP ${res.status} ${res.statusText}${detail}`);
    }

    const html = await res.text();
    const resolvedFinalUrl = res.headers.get("zr-final-url") || res.url;
    return parseBookMyShowHtml(html, targetUrl, dateQuery, durationMs, resolvedFinalUrl);
  }

  async close(): Promise<void> {
    return undefined;
  }
}
