import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { Hono } from "hono";
import api from "../routes/api.js";
import webhook from "../routes/webhook.js";
import { clearSessions, stopCleanup } from "../store.js";

after(() => stopCleanup());

// Build a test app with both routers
function buildApp() {
  const app = new Hono();
  app.route("/", api);
  app.route("/", webhook);
  return app;
}

async function json(res: Response) {
  return res.json();
}

describe("POST /api/sessions", () => {
  afterEach(() => clearSessions());

  it("creates a session and returns id + webhookUrl", async () => {
    const app = buildApp();
    const res = await app.request("/api/sessions", { method: "POST" });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.ok(body.id);
    assert.ok(body.webhookUrl);
    assert.ok(body.createdAt);
    assert.ok(body.webhookUrl.endsWith(`/w/${body.id}`));
  });
});

describe("GET /api/sessions/:id", () => {
  afterEach(() => clearSessions());

  it("returns session data for a valid id", async () => {
    const app = buildApp();
    const created = (await (await app.request("/api/sessions", { method: "POST" })).json()) as {
      id: string;
    };
    const res = await app.request(`/api/sessions/${created.id}`);
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.id, created.id);
    assert.deepEqual(body.requests, []);
  });

  it("returns 404 for unknown id", async () => {
    const app = buildApp();
    const res = await app.request("/api/sessions/does-not-exist");
    assert.equal(res.status, 404);
  });
});

describe("DELETE /api/sessions/:id/requests", () => {
  afterEach(() => clearSessions());

  it("removes captured requests so a later read is empty", async () => {
    const app = buildApp();
    const { id } = (await (await app.request("/api/sessions", { method: "POST" })).json()) as {
      id: string;
    };

    await app.request(`/w/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });

    const cleared = await app.request(`/api/sessions/${id}/requests`, { method: "DELETE" });
    assert.equal(cleared.status, 200);

    const session = (await (await app.request(`/api/sessions/${id}`)).json()) as {
      requests: unknown[];
    };
    assert.deepEqual(session.requests, []);
  });

  it("returns 404 for an unknown session", async () => {
    const app = buildApp();
    const res = await app.request("/api/sessions/does-not-exist/requests", { method: "DELETE" });
    assert.equal(res.status, 404);
  });
});

describe("ANY /w/:id", () => {
  afterEach(() => clearSessions());

  it("returns 404 for unknown session id", async () => {
    const app = buildApp();
    const res = await app.request("/w/ghost-id", { method: "POST", body: "{}" });
    assert.equal(res.status, 404);
  });

  it("captures a POST request with JSON body", async () => {
    const app = buildApp();
    const { id } = (await (await app.request("/api/sessions", { method: "POST" })).json()) as {
      id: string;
    };

    const whRes = await app.request(`/w/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    assert.equal(whRes.status, 200);
    const ack = (await whRes.json()) as { status: string };
    assert.equal(ack.status, "ok");

    // Verify captured
    const session = (await (await app.request(`/api/sessions/${id}`)).json()) as {
      requests: Array<{ method: string; body: string }>;
    };
    assert.equal(session.requests.length, 1);
    assert.equal(session.requests[0].method, "POST");
    assert.equal(session.requests[0].body, JSON.stringify({ hello: "world" }));
  });

  it("captures a GET request with query params", async () => {
    const app = buildApp();
    const { id } = (await (await app.request("/api/sessions", { method: "POST" })).json()) as {
      id: string;
    };

    await app.request(`/w/${id}?foo=bar&baz=42`, { method: "GET" });

    const session = (await (await app.request(`/api/sessions/${id}`)).json()) as {
      requests: Array<{ method: string; queryParams: Record<string, string> }>;
    };
    assert.equal(session.requests[0].method, "GET");
    assert.equal(session.requests[0].queryParams.foo, "bar");
    assert.equal(session.requests[0].queryParams.baz, "42");
  });

  it("captures PUT and DELETE methods", async () => {
    const app = buildApp();
    const { id } = (await (await app.request("/api/sessions", { method: "POST" })).json()) as {
      id: string;
    };

    await app.request(`/w/${id}`, { method: "PUT", body: "updated" });
    await app.request(`/w/${id}`, { method: "DELETE" });

    const session = (await (await app.request(`/api/sessions/${id}`)).json()) as {
      requests: Array<{ method: string }>;
    };
    assert.equal(session.requests.length, 2);
    assert.equal(session.requests[0].method, "PUT");
    assert.equal(session.requests[1].method, "DELETE");
  });
});

describe("GET /health", () => {
  it("returns 200 ok", async () => {
    const app = new Hono();
    app.get("/health", (c) => c.json({ status: "ok" }));
    const res = await app.request("/health");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, "ok");
  });
});

describe("webhook body limits", () => {
  afterEach(() => clearSessions());

  for (const [name, body, headers, status] of [
    ["exactly 1 MiB", "x".repeat(1024 * 1024), {}, 200],
    ["oversized declared body", "x".repeat(1024 * 1024 + 1), { "content-length": "1048577" }, 413],
    ["oversized body without length", "x".repeat(1024 * 1024 + 1), {}, 413],
    ["oversized UTF-8 body", "€".repeat(600000), {}, 413],
  ] as const) {
    it(name, async () => {
      const app = buildApp();
      const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
      const res = await app.request(`/w/${id}`, { method: "POST", body, headers });
      assert.equal(res.status, status);
      const session = await (await app.request(`/api/sessions/${id}`)).json();
      assert.equal(session.requests.length, status === 200 ? 1 : 0);
    });
  }

  it("cancels an oversized streaming body before consuming the remaining chunks", async () => {
    const app = buildApp();
    const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        pulls++;
        if (pulls <= 8) controller.enqueue(new Uint8Array(256 * 1024));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request(`http://localhost/w/${id}`, {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    const res = await app.request(request);
    assert.equal(res.status, 413);
    assert.ok(cancelled);
    assert.ok(pulls < 8);
  });

  it("rejects failed reads instead of recording a successful empty webhook", async () => {
    const app = buildApp();
    const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("disconnected"));
      },
    });
    const res = await app.request(
      new Request(`http://localhost/w/${id}`, {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );
    assert.equal(res.status, 400);
    const session = await (await app.request(`/api/sessions/${id}`)).json();
    assert.equal(session.requests.length, 0);
  });
});

it("bounds concurrent body reads and releases upload slots after completion", async () => {
  const app = buildApp();
  const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const pending = Array.from({ length: 32 }, () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controllers.push(controller);
      },
    });
    return app.request(
      new Request(`http://localhost/w/${id}`, {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );
  });
  try {
    const overloaded = await app.request(`/w/${id}`, { method: "POST", body: "extra" });
    assert.equal(overloaded.status, 503);
    assert.equal(overloaded.headers.get("Retry-After"), "1");
  } finally {
    for (const controller of controllers) controller.close();
    const responses = await Promise.all(pending);
    assert.ok(responses.every((res) => res.status === 200));
  }
  assert.equal((await app.request(`/w/${id}`, { method: "POST", body: "available" })).status, 200);
  clearSessions();
});

it("times out unfinished uploads, discards partial data and releases the slot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = buildApp();
  const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      controller.enqueue(new Uint8Array([65]));
    },
    cancel() {
      cancelled = true;
    },
  });
  const pending = app.request(
    new Request(`http://localhost/w/${id}`, {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit),
  );
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(29_000);
    controller.enqueue(new Uint8Array([66]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1000);
    const response = await Promise.race([
      pending,
      new Promise<null>((resolve) => setImmediate(() => resolve(null))),
    ]);
    assert.equal(response?.status, 408);
    assert.ok(cancelled);
    const session = await (await app.request(`/api/sessions/${id}`)).json();
    assert.equal(session.requests.length, 0);
    assert.equal((await app.request(`/w/${id}`, { method: "POST", body: "next" })).status, 200);
  } finally {
    if (!cancelled) controller.close();
    await pending;
    clearSessions();
  }
});

it("validates sessions via HEAD without serializing the history", async () => {
  const app = buildApp();
  const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
  await app.request(`/w/${id}`, { method: "POST", body: "payload" });
  const res = await app.request(`/api/sessions/${id}`, { method: "HEAD" });
  assert.equal(res.status, 200);
  assert.equal(res.body, null);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const etag = res.headers.get("etag");
  assert.ok(etag);
  const options = { headers: { "If-None-Match": etag } };
  const path = `/api/sessions/${id}`;
  assert.equal((await app.request(path, options)).status, 304);
  await app.request(`/w/${id}`);
  const updated = await app.request(path, options);
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.get("etag"), etag);
  await app.request(`${path}/requests`, { method: "DELETE" });
  const cleared = await app.request(path, {
    headers: { "If-None-Match": updated.headers.get("etag") ?? "" },
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json()).requests, []);
  assert.equal((await app.request("/api/sessions/missing", { method: "HEAD" })).status, 404);
  clearSessions();
});

it("keeps repeated query values in order and preserves the legacy map", async () => {
  const app = buildApp();
  const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
  await app.request(`/w/${id}?tag=one&empty=&tag=two%20words`);
  const { requests } = await (await app.request(`/api/sessions/${id}`)).json();
  assert.deepEqual(requests[0].queryParams, { tag: "two words", empty: "" });
  assert.deepEqual(requests[0].queryEntries, [
    ["tag", "one"],
    ["empty", ""],
    ["tag", "two words"],
  ]);
  clearSessions();
});

it("round-trips binary uploads up to 1 MiB and retains UTF-8 BOMs", async () => {
  const app = buildApp();
  const { id } = await (await app.request("/api/sessions", { method: "POST" })).json();
  for (const [type, bytes] of [
    ["application/octet-stream", new Uint8Array(1024 * 1024).fill(65)],
    ["text/plain", Uint8Array.of(255, 65)],
    ["text/plain", Uint8Array.of(65, 0, 66)],
    ["text/plain", Uint8Array.of(239, 187, 191, 65)],
  ] as const) {
    const res = await app.request(`/w/${id}`, {
      method: "POST",
      headers: { "content-type": type },
      body: bytes,
    });
    assert.equal(res.status, 200);
    const { requests } = await (await app.request(`/api/sessions/${id}`)).json();
    const req = requests.at(-1);
    assert.equal(req.size, bytes.length);
    assert.equal(req.bodyEncoding, bytes[0] === 239 ? undefined : "base64");
    assert.deepEqual(Buffer.from(req.body, req.bodyEncoding), Buffer.from(bytes));
  }
  clearSessions();
});
