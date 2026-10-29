import assert from "node:assert/strict";
import { after, afterEach, beforeEach, it, mock } from "node:test";
import { Hono } from "hono";
import { clientIp, getClientIp } from "../middleware/client-ip.js";
import { rateLimit, stopRateLimitCleanup } from "../middleware/rate-limit.js";

import api from "../routes/api.js";
import webhook from "../routes/webhook.js";
import { clearSessions, createSession, stopCleanup } from "../store.js";

let now = Date.now();
beforeEach(() => {
  now += 120_000;
  mock.timers.enable({ apis: ["Date"], now });
});
afterEach(() => {
  mock.timers.reset();
  clearSessions();
});
after(() => {
  stopRateLimitCleanup();
  stopCleanup();
});

function app(trusted = "") {
  const app = new Hono();
  app.use("*", clientIp(trusted));
  app.use("*", rateLimit());
  app.route("/", api);
  app.route("/", webhook);
  app.get("*", (c) => c.json({ ip: getClientIp(c) }));
  return app;
}

function peer(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress } } };
}

it("uses the socket IP and separates direct clients without proxy headers", async () => {
  const server = app();
  for (let i = 0; i < 30; i++) {
    assert.equal((await server.request("/", {}, peer("192.0.2.1"))).status, 200);
  }
  assert.equal((await server.request("/", {}, peer("192.0.2.1"))).status, 429);
  assert.equal((await server.request("/", {}, peer("192.0.2.2"))).status, 200);
});

it("cannot bypass the limit by rotating forwarding headers on a direct connection", async () => {
  const server = app();
  for (let i = 0; i < 30; i++) {
    const headers = { "x-forwarded-for": `198.51.100.${i}`, "x-real-ip": `203.0.113.${i}` };
    assert.equal((await server.request("/", { headers }, peer("192.0.2.3"))).status, 200);
  }
  const rejected = await server.request(
    "/",
    {
      headers: { "x-forwarded-for": "198.51.100.200", "x-real-ip": "203.0.113.200" },
    },
    peer("192.0.2.3"),
  );
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers.get("Retry-After"), "60");
});

const trust = "10.0.0.0/8, 2001:db8:ffff::/48";
for (const [name, remote, headers, expected] of [
  [
    "untrusted socket ignores all proxy headers",
    "192.0.2.1",
    { "x-forwarded-for": "198.51.100.1", "x-real-ip": "203.0.113.1" },
    "192.0.2.1",
  ],
  [
    "trusted proxy forwards a client",
    "10.0.0.1",
    { "x-forwarded-for": "198.51.100.1" },
    "198.51.100.1",
  ],
  [
    "ignores a spoofed prefix before the first untrusted hop",
    "10.0.0.1",
    { "x-forwarded-for": "garbage, 198.51.100.1, 10.0.0.2" },
    "198.51.100.1",
  ],
  [
    "stops at an untrusted intermediate proxy",
    "10.0.0.1",
    { "x-forwarded-for": "198.51.100.1, 192.0.2.50" },
    "192.0.2.50",
  ],
  [
    "uses X-Real-IP only from a trusted peer without XFF",
    "10.0.0.1",
    { "x-real-ip": "198.51.100.1" },
    "198.51.100.1",
  ],
  [
    "XFF takes precedence over X-Real-IP",
    "10.0.0.1",
    { "x-forwarded-for": "198.51.100.1", "x-real-ip": "203.0.113.1" },
    "198.51.100.1",
  ],
  [
    "malformed XFF cannot fall back to X-Real-IP",
    "10.0.0.1",
    { "x-forwarded-for": "198.51.100.1, invalid", "x-real-ip": "203.0.113.1" },
    "10.0.0.1",
  ],
  [
    "empty XFF cannot fall back to X-Real-IP",
    "10.0.0.1",
    { "x-forwarded-for": "", "x-real-ip": "203.0.113.1" },
    "10.0.0.1",
  ],
  [
    "rejects address and port as a forwarding identity",
    "10.0.0.1",
    { "x-forwarded-for": "198.51.100.1:1234" },
    "10.0.0.1",
  ],
  [
    "rejects scoped forwarding IPv6 addresses",
    "10.0.0.1",
    { "x-real-ip": "fe80::1%eth0" },
    "10.0.0.1",
  ],
  [
    "rejects overlong forwarding chains",
    "10.0.0.1",
    { "x-forwarded-for": Array(33).fill("10.0.0.2").join(",") },
    "10.0.0.1",
  ],
  [
    "normalizes IPv4-mapped socket addresses before trust checks",
    "::ffff:10.0.0.1",
    { "x-forwarded-for": "198.51.100.1" },
    "198.51.100.1",
  ],
  [
    "trusts configured IPv6 proxies and canonicalizes client IPv6",
    "2001:db8:ffff::1",
    { "x-forwarded-for": "2001:0DB8:0001:0000:0000:0000:0000:0001" },
    "2001:db8:1::1",
  ],
  [
    "normalizes mapped client addresses",
    "10.0.0.1",
    { "x-forwarded-for": "::ffff:c633:6401" },
    "198.51.100.1",
  ],
  ["uses the socket when proxy headers are absent", "10.0.0.1", {}, "10.0.0.1"],
] as const) {
  it(name, async () => {
    const response = await app(trust).request("/identity", { headers }, peer(remote));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ip, expected);
  });
}

it("separates forwarded clients but ignores their spoofed leftmost prefixes", async () => {
  const server = app(trust);
  for (let i = 0; i < 30; i++) {
    const response = await server.request(
      "/",
      {
        headers: { "x-forwarded-for": `203.0.113.${i}, 198.51.100.1, 10.0.0.2` },
      },
      peer("10.0.0.1"),
    );
    assert.equal(response.status, 200);
  }
  assert.equal(
    (
      await server.request(
        "/",
        {
          headers: { "x-forwarded-for": "203.0.113.200, 198.51.100.1, 10.0.0.2" },
        },
        peer("10.0.0.1"),
      )
    ).status,
    429,
  );
  assert.equal(
    (
      await server.request(
        "/",
        {
          headers: { "x-forwarded-for": "198.51.100.2" },
        },
        peer("10.0.0.1"),
      )
    ).status,
    200,
  );
});

it("canonicalizes equivalent address spellings into a single rate-limit bucket", async () => {
  for (const addresses of [
    ["192.0.2.7", "::ffff:192.0.2.7", "::FFFF:c000:207"],
    ["2001:db8::7", "2001:0DB8:0:0:0:0:0:0007"],
  ]) {
    const server = app();
    for (let i = 0; i < 30; i++) {
      assert.equal(
        (await server.request("/", {}, peer(addresses[i % addresses.length]))).status,
        200,
      );
    }
    assert.equal((await server.request("/", {}, peer(addresses[0]))).status, 429);
  }
});

it("never trusts forwarding headers without transport metadata", async () => {
  const server = app(trust);
  for (let i = 0; i < 30; i++) {
    const response = await server.request("/", {
      headers: { "x-forwarded-for": `198.51.100.${i}` },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ip, null);
  }
  assert.equal(
    (await server.request("/", { headers: { "x-real-ip": "198.51.100.200" } })).status,
    429,
  );
});

it("records the same resolved client IP while preserving raw captured headers", async () => {
  for (const remote of ["10.0.0.1", "192.0.2.8"]) {
    const server = app(trust);
    const { id } = createSession();
    const headers = { "x-forwarded-for": "203.0.113.9, 198.51.100.1" };
    const result = await server.request(
      `/w/${id}`,
      { method: "POST", headers, body: "test" },
      peer(remote),
    );
    assert.equal(result.status, 200);
    const session = await (await server.request(`/api/sessions/${id}`, {}, peer(remote))).json();
    assert.equal(session.requests[0].ip, remote === "10.0.0.1" ? "198.51.100.1" : remote);
    assert.equal(session.requests[0].headers["x-forwarded-for"], headers["x-forwarded-for"]);
  }
});

it("shares the budget between API and webhook routes and resets exactly at the window boundary", async () => {
  const server = new Hono();
  server.use("*", clientIp());
  server.use("/api/*", rateLimit());
  server.use("/w/*", rateLimit());
  server.get("*", (c) => c.text("ok"));
  for (let i = 0; i < 30; i++) {
    assert.equal(
      (await server.request(i % 2 ? "/api/test" : "/w/test", {}, peer("192.0.2.9"))).status,
      200,
    );
  }
  assert.equal((await server.request("/api/test", {}, peer("192.0.2.9"))).status, 429);
  mock.timers.tick(60_000);
  assert.equal((await server.request("/w/test", {}, peer("192.0.2.9"))).status, 200);
});

it("loads explicit trusted addresses from the environment and rejects unsafe or malformed configuration", async () => {
  const previous = process.env.TRUSTED_PROXY_CIDRS;
  try {
    process.env.TRUSTED_PROXY_CIDRS = "10.0.0.1, ::1";
    const server = new Hono();
    server.use("*", clientIp());
    server.get("*", (c) => c.json({ ip: getClientIp(c) }));
    const response = await server.request(
      "/",
      { headers: { "x-real-ip": "198.51.100.1" } },
      peer("::1"),
    );
    assert.equal((await response.json()).ip, "198.51.100.1");
    for (const value of [
      "true",
      "*",
      "10.0.0.0/0",
      "::/0",
      "10.0.0.0/33",
      "::1/129",
      "10.0.0.1/",
      "10.0.0.1:80",
      "10.0.0.1,",
      "10.0.0.0/8/1",
      "::ffff:10.0.0.0/104",
    ]) {
      assert.throws(() => clientIp(value), /Invalid TRUSTED_PROXY_CIDRS/);
    }
  } finally {
    if (previous === undefined) delete process.env.TRUSTED_PROXY_CIDRS;
    else process.env.TRUSTED_PROXY_CIDRS = previous;
  }
});

it("bounds client counters without evicting active rate limits and recovers after expiry", async () => {
  const server = app();
  for (let i = 0; i < 30; i++) {
    assert.equal((await server.request("/", {}, peer("192.0.2.99"))).status, 200);
  }
  for (let i = 1; i < 10_000; i++) {
    assert.equal((await server.request("/", {}, peer(`2001:db8::${i.toString(16)}`))).status, 200);
  }
  const overload = await server.request("/", {}, peer("192.0.2.100"));
  assert.equal(overload.status, 503);
  assert.ok(overload.headers.get("Retry-After"));
  assert.equal((await server.request("/", {}, peer("192.0.2.99"))).status, 429);
  mock.timers.tick(60_000);
  assert.equal((await server.request("/", {}, peer("192.0.2.100"))).status, 200);
});
