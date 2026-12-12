import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { Hono } from "hono";
import api from "../routes/api.js";
import webhook from "../routes/webhook.js";
import { clearSessions, createSession, MAX_SESSIONS, stopCleanup } from "../store.js";

const app = new Hono().route("/", api).route("/", webhook);
const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
afterEach(async () => {
  for (const reader of readers.splice(0)) await reader.cancel();
  clearSessions();
});
after(() => stopCleanup());

async function openStream(id: string) {
  const response = await app.request(`/api/sessions/${id}/stream`);
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  readers.push(reader);
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    reader,
    async event() {
      while (true) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          if (!event) continue;
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          return { event, data: data ? JSON.parse(data) : null };
        }
        const { done, value } = await reader.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
    },
  };
}

describe("SSE lifecycle", () => {
  it("resynchronizes on reconnect and preserves events and clears arriving during replay", {
    timeout: 2000,
  }, async () => {
    const { id } = createSession();
    await app.request(`/w/${id}`, { method: "POST", body: "before" });
    const stream = await openStream(id);
    assert.equal((await stream.event())?.event, "reset");
    await app.request(`/api/sessions/${id}/requests`, { method: "DELETE" });
    await app.request(`/w/${id}`, { method: "POST", body: "during replay" });
    assert.equal((await stream.event())?.data.body, "before");
    assert.equal((await stream.event())?.event, "ready");
    assert.equal((await stream.event())?.event, "cleared");
    assert.equal((await stream.event())?.data.body, "during replay");
    await stream.reader.cancel();

    await app.request(`/api/sessions/${id}/requests`, { method: "DELETE" });
    const reconnect = await openStream(id);
    assert.equal((await reconnect.event())?.event, "reset");
    assert.equal((await reconnect.event())?.event, "ready");
    await reconnect.reader.cancel();
  });

  it("closes an evicted session's connection", { timeout: 2000 }, async () => {
    const { id } = createSession();
    const stream = await openStream(id);
    assert.equal((await stream.event())?.event, "reset");
    assert.equal((await stream.event())?.event, "ready");
    for (let i = 0; i < MAX_SESSIONS; i++) createSession();
    assert.equal(await stream.event(), null);
    assert.equal((await app.request(`/api/sessions/${id}`)).status, 404);
  });

  it("expires sessions and open streams at 24 hours even before periodic cleanup", {
    timeout: 2000,
  }, async (t) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    const { id } = createSession();
    const stream = await openStream(id);
    await stream.event();
    await stream.event();
    const ended = stream.event();
    // Drain the padding too, so this tests expiry rather than the slow-writer timeout.
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    assert.equal(await ended, null);
    assert.equal((await app.request(`/w/${id}`)).status, 404);
  });

  it("limits connections per session and frees the slot on disconnect", {
    timeout: 2000,
  }, async () => {
    const { id } = createSession();
    const streams = [];
    for (let i = 0; i < 5; i++) streams.push(await openStream(id));
    const rejected = await app.request(`/api/sessions/${id}/stream`);
    assert.equal(rejected.status, 429);
    assert.ok(rejected.headers.get("Retry-After"));
    await streams[0].reader.cancel();
    const replacement = await openStream(id);
    await replacement.reader.cancel();
    for (const stream of streams.slice(1)) await stream.reader.cancel();
  });

  it("bounds pending data for a client that stops reading", { timeout: 2000 }, async () => {
    const { id } = createSession();
    const stream = await openStream(id);
    for (let i = 0; i < 12; i++) {
      await app.request(`/w/${id}`, { method: "POST", body: "x".repeat(1024 * 1024) });
    }
    let events = 0;
    while (await stream.event()) events++;
    assert.ok(events < 12);
    const replacement = await openStream(id);
    assert.equal((await replacement.event())?.event, "reset");
    await replacement.reader.cancel();
  });
});

it("limits total live streams across sessions", { timeout: 2000 }, async () => {
  for (let i = 0; i < 64; i++) await openStream(createSession().id);
  const { id } = createSession();
  assert.equal((await app.request(`/api/sessions/${id}/stream`)).status, 429);
  await readers[0].cancel();
  await openStream(id);
});

it("bounds concurrent replays by bytes and releases reservations on abort", async () => {
  const body = "x".repeat(1024 * 1024);
  const sessions = [createSession(), createSession()];
  for (const session of sessions) {
    for (let i = 0; i < 7; i++) {
      await app.request(`/w/${session.id}`, { method: "POST", body });
    }
  }
  // Nine blocked 7 MiB replays fit. The tenth exceeds the shared limit.
  for (let i = 0; i < 9; i++) await openStream(sessions[i % 2].id);
  const { id } = sessions[1];
  assert.equal((await app.request(`/api/sessions/${id}/stream`)).status, 429);
  await readers[0].cancel();
  await openStream(id);
});

it("closes an idle slow reader after the write timeout", { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stream = await openStream(createSession().id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(15_000);
  let events = 0;
  while (await stream.event()) events++;
  assert.ok(events <= 2);
});

it("HEAD probes do not consume live-stream slots", async () => {
  const { id } = createSession();
  for (let i = 0; i < 8; i++) {
    const response = await app.request(`/api/sessions/${id}/stream`, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(response.body, null);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
  }
  const stream = await openStream(id);
  assert.equal((await stream.event())?.event, "reset");
});

it("broadcasts settings, captures before delay and keeps in-flight replies stable", {
  timeout: 3000,
}, async () => {
  const session = createSession();
  const path = `/api/sessions/${session.id}/response`;
  const stream = await openStream(session.id);
  assert.equal((await stream.event())?.data.response.status, 200);
  await stream.event();
  await app.request(path, {
    method: "PUT",
    body: JSON.stringify({ status: 429, delayMs: 150, body: "retry later" }),
  });
  const settings = await stream.event();
  assert.equal(settings?.event, "response");
  assert.equal(settings?.data.status, 429);
  const started = performance.now();
  let finished = false;
  const pending = Promise.resolve(
    app.request(`/w/${session.id}`, { method: "POST", body: "work" }),
  ).then((res) => {
    finished = true;
    return res;
  });
  const event = await stream.event();
  assert.equal(event?.event, "request");
  assert.equal(event?.data.responseDelayMs, 150);
  assert.equal(finished, false);
  await app.request(path, { method: "DELETE" });
  assert.equal((await stream.event())?.data.status, 200);
  const reply = await pending;
  assert.ok(performance.now() - started >= 140);
  assert.equal(reply.status, 429);
  assert.equal(await reply.text(), "retry later");
  assert.equal(session.delayedResponses, 0);
  await stream.reader.cancel();
  assert.equal(session.responseListeners.size, 0);
});
