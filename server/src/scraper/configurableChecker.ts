import { logger } from "../logger.js";
import type { PageCheckResult } from "../types.js";
import type { ShowChecker } from "./checker.js";
import { HttpShowChecker } from "./httpChecker.js";

export type CheckerMode = "http" | "playwright" | "auto" | "mock";

export class ConfigurableShowChecker implements ShowChecker {
  private mode: CheckerMode;
  private readonly httpChecker = new HttpShowChecker();
  private playwrightChecker: ShowChecker | null = null;
  private mockChecker: ShowChecker | null = null;

  constructor(initialMode: CheckerMode = "http") {
    this.mode = initialMode;
  }

  getMode(): CheckerMode {
    return this.mode;
  }

  setMode(nextMode: CheckerMode): void {
    this.mode = nextMode;
    logger.info({ checkerMode: nextMode }, "Checker mode updated");
  }

  private async getPlaywright(): Promise<ShowChecker> {
    if (!this.playwrightChecker) {
      const { PlaywrightShowChecker } = await import("./checker.js");
      this.playwrightChecker = new PlaywrightShowChecker();
    }
    return this.playwrightChecker;
  }

  private async getMock(): Promise<ShowChecker> {
    if (!this.mockChecker) {
      const { MockShowChecker } = await import("./checker.js");
      this.mockChecker = new MockShowChecker();
    }
    return this.mockChecker;
  }

  async checkPage(targetUrl: string, dateQuery: string): Promise<PageCheckResult> {
    if (this.mode === "mock") {
      const mock = await this.getMock();
      return mock.checkPage(targetUrl, dateQuery);
    }

    if (this.mode === "playwright") {
      const pw = await this.getPlaywright();
      return pw.checkPage(targetUrl, dateQuery);
    }

    if (this.mode === "http") {
      return this.httpChecker.checkPage(targetUrl, dateQuery);
    }

    // "auto": try lightweight HTTP first; fall back to Playwright if blocked or CSR-empty
    const httpRes = await this.httpChecker.checkPage(targetUrl, dateQuery);
    if (!httpRes.blocked && httpRes.venues.length > 0) {
      return httpRes;
    }

    try {
      const pw = await this.getPlaywright();
      return await pw.checkPage(targetUrl, dateQuery);
    } catch (err) {
      logger.warn(
        { err },
        "Auto fallback to Playwright failed (Chromium may not be installed in this environment)"
      );
      return httpRes;
    }
  }

  async close(): Promise<void> {
    await this.httpChecker.close();
    if (this.playwrightChecker) {
      await this.playwrightChecker.close();
    }
    if (this.mockChecker) {
      await this.mockChecker.close();
    }
  }
}
