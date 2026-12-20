import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WatchRepository } from "../src/db/database.js";
import { toHeaderSafe } from "../src/notifier/notifier.js";
import { MockShowChecker } from "../src/scraper/checker.js";
import { parseBookMyShowHtml } from "../src/scraper/httpChecker.js";
import { matchWatchAgainstVenues } from "../src/scraper/matcher.js";
import { WatcherWorker } from "../src/worker/scheduler.js";

describe("matchWatchAgainstVenues", () => {
  const venues = [
    {
      theatre: "PVR: Forum Mall, Koramangala",
      showtimes: ["10:30 AM", "01:45 PM", "07:30 PM"],
      rawText: "PVR: Forum Mall, Koramangala IMAX 2D 10:30 AM 01:45 PM 07:30 PM"
    },
    {
      theatre: "INOX: Garuda Mall",
      showtimes: ["04:15 PM"],
      rawText: "INOX: Garuda Mall 04:15 PM"
    }
  ];

  it("matches theatre case-insensitively and returns all showtimes when no time filter", () => {
    const res = matchWatchAgainstVenues({ theatreQuery: "pvr: forum", showtimeQuery: "" }, venues);
    assert.equal(res.matched, true);
    assert.equal(res.matchedTheatre, "PVR: Forum Mall, Koramangala");
    assert.deepEqual(res.matchedShowtimes, ["10:30 AM", "01:45 PM", "07:30 PM"]);
  });

  it("filters by specific showtime when showtimeQuery is provided", () => {
    const res = matchWatchAgainstVenues(
      { theatreQuery: "forum", showtimeQuery: "07:30 PM" },
      venues
    );
    assert.equal(res.matched, true);
    assert.deepEqual(res.matchedShowtimes, ["07:30 PM"]);
  });

  it("does not match when theatre is absent", () => {
    const res = matchWatchAgainstVenues({ theatreQuery: "Cinepolis", showtimeQuery: "" }, venues);
    assert.equal(res.matched, false);
  });
});

describe("parseBookMyShowHtml", () => {
  it("extracts venue name without picking up page h1 movie title", () => {
    const html = `
      <html>
        <head><title>Avengers: Doomsday</title></head>
        <body>
          <div>
            <h1>Avengers: Doomsday - (English)</h1>
            <ul>
              <li data-venue-code="PVRC">
                <a href="/cinemas/pvr-brookefields">PVR: Brookefields, Coimbatore</a>
                <div><span>07:00 AM</span><span>10:10 AM</span></div>
              </li>
            </ul>
          </div>
        </body>
      </html>
    `;
    const parsed = parseBookMyShowHtml(
      html,
      "https://in.bookmyshow.com/movies/coimbatore/avengers-doomsday/buytickets/ET00526287/20261217",
      "20261217"
    );
    assert.equal(parsed.blocked, false);
    assert.equal(parsed.venues.length, 1);
    assert.equal(parsed.venues[0].theatre, "PVR: Brookefields, Coimbatore");
    assert.deepEqual(parsed.venues[0].showtimes, ["07:00 AM", "10:10 AM"]);
  });

  it("rejects fallback date when BookMyShow serves today's buytickets links for an un-opened future date", () => {
    const html = `
      <html>
        <head>
          <title>Avengers: Doomsday</title>
          <link rel="canonical" href="https://in.bookmyshow.com/movies/kozhikode/avengers-doomsday/buytickets/ET00526306/20261225" />
        </head>
        <body>
          <div>MON 21 DEC | FRI 25 DEC</div>
          <ul>
            <li data-venue-code="PAXA">
              <a href="https://in.bookmyshow.com/cinemas/kozhikode/palaxi/buytickets/PAXA/20261221">Palaxi Cinemas</a>
              <div><span>09:30 AM</span><span>01:00 PM</span></div>
            </li>
          </ul>
        </body>
      </html>
    `;
    const parsed = parseBookMyShowHtml(
      html,
      "https://in.bookmyshow.com/movies/kozhikode/avengers-doomsday/buytickets/ET00526306/20261225",
      "20261225"
    );
    assert.equal(parsed.dateMatched, false);
    assert.match(parsed.summary, /fell back to 20261221/i);
  });
});

describe("toHeaderSafe", () => {
  it("strips non-ISO-8859-1 characters and normalizes dashes", () => {
    assert.equal(toHeaderSafe("BMS — Test 🎟️"), "BMS - Test ");
  });
});

describe("Deduplicated WatcherWorker", () => {
  it("checks a shared target once and notifies all matching subscribers", async () => {
    const repo = new WatchRepository(":memory:");
    await repo.init();

    let checkerCalls = 0;
    const checker = new MockShowChecker(() => {
      checkerCalls += 1;
      return {
        blocked: false,
        dateMatched: true,
        venues: [
          {
            theatre: "PVR: IMAX Nexus",
            showtimes: ["07:00 PM", "10:15 PM"],
            rawText: "PVR: IMAX Nexus 07:00 PM 10:15 PM"
          }
        ],
        summary: "Checked 1 venue(s)",
        durationMs: 12
      };
    });

    const sentTo: string[] = [];
    const worker = new WatcherWorker(repo, checker, async (watch) => {
      sentTo.push(watch.destination);
      return { ok: true, attempts: 1, error: null };
    });

    const url = "https://in.bookmyshow.com/movies/bengaluru/interstellar/buytickets/ET0001/20261218";
    const w1 = await repo.createWatch({
      subscriberKey: "user-1",
      movieName: "Interstellar",
      targetUrl: url,
      theatreQuery: "PVR: IMAX",
      dateQuery: "20261218",
      channel: "ntfy",
      destination: "topic-user-1",
      intervalSec: 30
    });
    const w2 = await repo.createWatch({
      subscriberKey: "user-2",
      movieName: "Interstellar",
      targetUrl: url,
      theatreQuery: "Nexus",
      dateQuery: "20261218",
      channel: "ntfy",
      destination: "topic-user-2",
      intervalSec: 45
    });

    assert.equal(w1.targetId, w2.targetId);

    await worker.tick();

    assert.equal(checkerCalls, 1);
    assert.deepEqual(sentTo.sort(), ["topic-user-1", "topic-user-2"]);
    assert.equal((await repo.getWatchById(w1.id))?.status, "triggered");
    assert.equal((await repo.getWatchById(w2.id))?.status, "triggered");

    await worker.stop();
    await repo.close();
  });

  it("trips circuit breaker after consecutive anti-bot blocks", async () => {
    const repo = new WatchRepository(":memory:");
    await repo.init();

    const checker = new MockShowChecker(() => ({
      blocked: true,
      blockReason: "Cloudflare challenge",
      dateMatched: false,
      venues: [],
      summary: "Cloudflare challenge",
      durationMs: 20
    }));

    const worker = new WatcherWorker(repo, checker);
    const watch = await repo.createWatch({
      movieName: "Dune",
      targetUrl: "https://in.bookmyshow.com/movies/dune/buytickets/ET0002/20261219",
      theatreQuery: "INOX",
      channel: "ntfy",
      destination: "topic-dune",
      intervalSec: 30
    });

    const targets = await repo.claimDueTargets(1);
    await worker.processTarget(targets[0]);
    const t2 = { ...targets[0], consecutiveBlocks: 1 };
    await worker.processTarget(t2);
    const t3 = { ...targets[0], consecutiveBlocks: 2 };
    await worker.processTarget(t3);

    const updated = await repo.getWatchById(watch.id);
    assert.equal(updated?.targetStatus, "blocked");

    await worker.stop();
    await repo.close();
  });
});
