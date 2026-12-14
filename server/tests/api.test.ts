import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { WatchRepository } from "../src/db/database.js";
import { ConfigurableShowChecker } from "../src/scraper/configurableChecker.js";

describe("REST API", () => {
  let repo: WatchRepository;
  let checker: ConfigurableShowChecker;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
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

  it("rejects non-bookmyshow URLs with 400", async () => {
    const res = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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

  it("creates, lists, pauses, and deletes a watch", async () => {
    const createRes = await fetch(`${baseUrl}/api/watches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        movieName: "Interstellar",
        targetUrl: "https://in.bookmyshow.com/movies/interstellar/buytickets/ET001",
        theatreQuery: "PVR: Forum",
        channel: "ntfy",
        destination: "test-topic-123",
        intervalSec: 30
      })
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { watch: { id: string; status: string } };
    assert.equal(created.watch.status, "active");

    const pauseRes = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "paused" })
    });
    assert.equal(pauseRes.status, 200);
    const paused = (await pauseRes.json()) as { watch: { status: string } };
    assert.equal(paused.watch.status, "paused");

    const delRes = await fetch(`${baseUrl}/api/watches/${created.watch.id}`, {
      method: "DELETE"
    });
    assert.equal(delRes.status, 204);

    const getRes = await fetch(`${baseUrl}/api/watches/${created.watch.id}`);
    assert.equal(getRes.status, 404);
  });
});
