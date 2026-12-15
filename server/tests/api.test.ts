import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { WatchRepository } from "../src/db/database.js";
import { ConfigurableShowChecker } from "../src/scraper/configurableChecker.js";

describe("REST API", () => {
  let repo: WatchRepository;
  let checker: ConfigurableShowChecker;
  let server: http.Server;
  let baseUrl: string;
  const userA = "user-alpha-123456";
  const userB = "user-beta-654321";

  before(async () => {
    config.minCheckIntervalSec = 120;
    config.maxActiveWatchesPerUser = 1;
    config.maxEarlyAccessUsers = 2;
    config.nodeEnv = "test";
    config.adminApiKey = "";

    repo = new WatchRepository(":memory:");
    await repo.init();
    checker = new ConfigurableShowChecker("http");
    const app = createApp(repo, undefined, checker);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await checker.close();
    await repo.close();
  });

  it("switches checker mode between http, playwright, and auto", async () => {
    const res1 = await fetch(`${baseUrl}/api/config`);
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { checkerMode: string };
    assert.equal(body1.checkerMode, "http");

    const res2 = await fetch(`${baseUrl}/api/config/checker`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "auto" })
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { checkerMode: string };
    assert.equal(body2.checkerMode, "auto");
  });

  it("returns healthy status on /api/health", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean };
    assert.equal(body.ok, true);
  });

  it("rejects watch requests without X-Subscriber-Key", async () => {
    const res = await fetch(`${baseUrl}/api/watches`);
    assert.equal(res.status, 400);
  });

  it("rejects non-bookmyshow URLs with 400", async () => {
    const res = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userA
      },
      body: JSON.stringify({
        movieName: "Test",
        targetUrl: "https://example.com/movies",
        theatreQuery: "PVR",
        channel: "ntfy",
        destination: "my-topic",
        intervalSec: 30
      })
    });
    assert.equal(res.status, 400);
  });

  it("rejects intervals below 120s and SSRF webhook URLs", async () => {
    const lowInterval = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userA
      },
      body: JSON.stringify({
        movieName: "Test",
        targetUrl: "https://in.bookmyshow.com/movies/test/buytickets/ET001",
        theatreQuery: "PVR",
        channel: "ntfy",
        destination: "my-topic-123",
        intervalSec: 30
      })
    });
    assert.equal(lowInterval.status, 400);

    const ssrfRes = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userA
      },
      body: JSON.stringify({
        movieName: "Test",
        targetUrl: "https://in.bookmyshow.com/movies/test/buytickets/ET001",
        theatreQuery: "PVR",
        channel: "webhook",
        destination: "http://127.0.0.1:8080/hook",
        intervalSec: 120
      })
    });
    assert.equal(ssrfRes.status, 400);
  });

  it("isolates watches between users, enforces 1 active watch limit, and supports CRUD", async () => {
    const createRes = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userA
      },
      body: JSON.stringify({
        movieName: "Interstellar",
        targetUrl: "https://in.bookmyshow.com/movies/interstellar/buytickets/ET001",
        theatreQuery: "PVR: Forum",
        channel: "ntfy",
        destination: "test-topic-123",
        intervalSec: 120
      })
    });
    assert.equal(createRes.status, 201);
    assert.ok(createRes.headers.get("ratelimit"));
    const created = (await createRes.json()) as { watch: { id: string; status: string } };
    assert.equal(created.watch.status, "active");

    // Second active watch for User A is blocked (Free plan limit: 1 active watch)
    const secondRes = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userA
      },
      body: JSON.stringify({
        movieName: "Dune",
        targetUrl: "https://in.bookmyshow.com/movies/dune/buytickets/ET002",
        theatreQuery: "INOX",
        channel: "ntfy",
        destination: "test-topic-123",
        intervalSec: 120
      })
    });
    assert.equal(secondRes.status, 403);

    // User B cannot see, pause, or delete User A's watch
    const listB = await fetch(`${baseUrl}/api/watches`, {
      headers: { "X-Subscriber-Key": userB }
    });
    assert.equal(listB.status, 200);
    const bodyB = (await listB.json()) as { watches: unknown[]; stats: { totalWatches: number } };
    assert.equal(bodyB.watches.length, 0);
    assert.equal(bodyB.stats.totalWatches, 0);

    const getB = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      headers: { "X-Subscriber-Key": userB }
    });
    assert.equal(getB.status, 404);

    const patchB = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userB
      },
      body: JSON.stringify({ status: "paused" })
    });
    assert.equal(patchB.status, 404);

    const delB = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      method: "DELETE",
      headers: { "X-Subscriber-Key": userB }
    });
    assert.equal(delB.status, 404);

    // User A can pause and delete their own watch
    const pauseRes = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userA
      },
      body: JSON.stringify({ status: "paused" })
    });
    assert.equal(pauseRes.status, 200);
    const paused = (await pauseRes.json()) as { watch: { status: string } };
    assert.equal(paused.watch.status, "paused");

    const delRes = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      method: "DELETE",
      headers: { "X-Subscriber-Key": userA }
    });
    assert.equal(delRes.status, 204);

    const getRes = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      headers: { "X-Subscriber-Key": userA }
    });
    assert.equal(getRes.status, 404);
  });

  it("enforces early access user cap while allowing 15m/30m/1h intervals for existing users", async () => {
    // User A already holds spot 1; create with 15m (900s)
    const resA = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userA
      },
      body: JSON.stringify({
        movieName: "Dune 2",
        targetUrl: "https://in.bookmyshow.com/movies/dune-2/buytickets/ET003",
        theatreQuery: "PVR",
        channel: "ntfy",
        destination: "topic-user-a-1",
        intervalSec: 900
      })
    });
    assert.equal(resA.status, 201);

    // User B takes spot 2 with 1h (3600s)
    const resB = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": userB
      },
      body: JSON.stringify({
        movieName: "Dune 2",
        targetUrl: "https://in.bookmyshow.com/movies/dune-2/buytickets/ET003",
        theatreQuery: "INOX",
        channel: "ntfy",
        destination: "topic-user-b-1",
        intervalSec: 3600
      })
    });
    assert.equal(resB.status, 201);

    // User C is blocked (cap = 2 reached)
    const resC = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Subscriber-Key": "user-gamma-999999"
      },
      body: JSON.stringify({
        movieName: "Dune 2",
        targetUrl: "https://in.bookmyshow.com/movies/dune-2/buytickets/ET003",
        theatreQuery: "Cinepolis",
        channel: "ntfy",
        destination: "topic-user-c-1",
        intervalSec: 1800
      })
    });
    assert.equal(resC.status, 403);
  });
});
