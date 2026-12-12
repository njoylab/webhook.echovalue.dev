import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { MAX_REQUESTS_PER_SESSION, MAX_SESSION_BYTES, SESSION_TTL_MS } from "../limits.js";
import { readBody } from "../read-body.js";
import {
  addClearListener,
  addListener,
  clearRequests,
  createSession,
  DEFAULT_RESPONSE,
  getSession,
  removeClearListener,
  removeListener,
  setResponse,
} from "../store.js";
import type { CapturedRequest, WebhookResponse } from "../types.js";

const api = new Hono();
const MAX_STREAMS = 64;
const MAX_STREAMS_PER_SESSION = 5;
const MAX_PENDING_BYTES = MAX_SESSION_BYTES;
const MAX_STREAM_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_EVENTS = 128;
let activeStreams = 0;
let streamBytes = 0;

// Create a new session
api.post("/api/sessions", (c) => {
  const session = createSession();
  const protocol = c.req.header("x-forwarded-proto") || "http";
  const host = c.req.header("host") || "localhost:3000";
  const webhookUrl = `${protocol}://${host}/w/${session.id}`;

  return c.json({
    id: session.id,
    webhookUrl,
    createdAt: session.createdAt,
  });
});

// Get session info + existing requests
api.get("/api/sessions/:id", (c) => {
  const session = getSession(c.req.param("id"));
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }

  c.header("Cache-Control", "no-store");
  const etag = `W/"${session.createdAt}-${session.requests.at(-1)?.id ?? "empty"}-${session.response.revision}"`;
  c.header("ETag", etag);
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  if (c.req.method === "HEAD") return c.body(null, 200);

  return c.json({
    id: session.id,
    createdAt: session.createdAt,
    requests: session.requests,
    response: session.response,
  });
});

api.get("/api/sessions/:id/response", (c) => {
  const session = getSession(c.req.param("id"));
  if (!session) return c.json({ error: "Session not found" }, 404);
  c.header("Cache-Control", "no-store");
  return c.json(session.response);
});

api.put("/api/sessions/:id/response", async (c) => {
  const id = c.req.param("id");
  const session = getSession(id);
  if (!session) return c.json({ error: "Session not found" }, 404);
  // Allow for JSON escaping while bounding the incoming document itself.
  const bytes = await readBody(c, 32 * 1024, "Response settings are too large.");
  if (bytes && !(bytes instanceof Uint8Array)) return bytes;
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes ?? undefined));
  } catch {
    return c.json({ error: "Expected a JSON object." }, 400);
  }
  if (!input || typeof input !== "object") return c.json({ error: "Expected a JSON object." }, 400);
  const { status, delayMs, body } = input as Record<string, unknown>;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
    return c.json({ error: "Status must be an integer from 200 to 599." }, 400);
  }
  if (typeof delayMs !== "number" || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30000) {
    return c.json({ error: "Delay must be an integer from 0 to 30000 ms." }, 400);
  }
  if (typeof body !== "string") return c.json({ error: "Body must be a string." }, 400);
  if (Buffer.byteLength(body) > 4096) return c.json({ error: "Response body exceeds 4 KiB." }, 413);
  if ([204, 205, 304].includes(status) && body !== "") {
    return c.json({ error: "This status requires an empty body." }, 400);
  }
  let contentType: WebhookResponse["contentType"] = "text/plain";
  try {
    JSON.parse(body);
    contentType = "application/json";
  } catch {
    // Keep arbitrary text inert, including HTML.
  }
  if (getSession(id) !== session) return c.json({ error: "Session not found" }, 404);
  return c.json(setResponse(session, { status, delayMs, body, contentType }));
});

api.delete("/api/sessions/:id/response", (c) => {
  const session = getSession(c.req.param("id"));
  if (!session) return c.json({ error: "Session not found" }, 404);
  return c.json(setResponse(session, DEFAULT_RESPONSE));
});

api.delete("/api/sessions/:id/requests", (c) => {
  const sessionId = c.req.param("id");
  if (!clearRequests(sessionId)) {
    return c.json({ error: "Session not found" }, 404);
  }

  return c.json({ cleared: true });
});

// SSE stream for real-time updates
api.get("/api/sessions/:id/stream", (c) => {
  const sessionId = c.req.param("id");
  const session = getSession(sessionId);

  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }

  // Hono dispatches HEAD through GET handlers; do not allocate an unread stream.
  if (c.req.method === "HEAD") {
    return c.body(null, 200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
    });
  }

  if (
    activeStreams >= MAX_STREAMS ||
    session.closeListeners.size >= MAX_STREAMS_PER_SESSION ||
    streamBytes + session.storedBytes > MAX_STREAM_BYTES
  ) {
    c.header("Retry-After", "5");
    return c.json({ error: "Too many live connections. Try again shortly." }, 429);
  }

  c.header("X-Accel-Buffering", "no");
  activeStreams++;

  return streamSSE(c, async (stream) => {
    c.header("Cache-Control", "no-cache, no-transform");
    let stopped = false;
    let wake: (() => void) | undefined;
    let pendingBytes = 0;
    // A replay can retain requests even after the underlying session is cleared.
    let replayBytes = session.storedBytes;
    streamBytes += replayBytes;
    const snapshot = [...session.requests];
    const pending: string[] = [];
    let pingInterval: ReturnType<typeof setInterval> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      activeStreams--;
      streamBytes -= replayBytes + pendingBytes;
      snapshot.length = 0;
      clearInterval(pingInterval);
      clearTimeout(expiryTimer);
      removeListener(sessionId, listener);
      removeClearListener(sessionId, onClear);
      session.responseListeners.delete(onResponse);
      session.closeListeners.delete(close);
      pending.length = 0;
      wake?.();
    };
    const close = () => stream.abort();
    const frame = (event: string, data: unknown, id?: string) =>
      `event: ${event}\ndata: ${JSON.stringify(data)}\n${id ? `id: ${id}\n` : ""}\n`;
    const enqueue = (message: string) => {
      if (stopped) return;
      const bytes = Buffer.byteLength(message);
      if (
        pendingBytes + bytes > MAX_PENDING_BYTES ||
        streamBytes + bytes > MAX_STREAM_BYTES ||
        pending.length >= MAX_PENDING_EVENTS
      ) {
        close();
        return;
      }
      pendingBytes += bytes;
      streamBytes += bytes;
      pending.push(message);
      wake?.();
    };
    const listener = (data: CapturedRequest) => enqueue(frame("request", data, data.id));
    const onClear = () => enqueue(frame("cleared", { sessionId }));
    const onResponse = (response: WebhookResponse) => enqueue(frame("response", response));

    // Subscribe before any await: requests/clears during replay are queued in order.
    stream.onAbort(stop);
    session.closeListeners.add(close);
    session.responseListeners.add(onResponse);
    if (!addListener(sessionId, listener) || !addClearListener(sessionId, onClear)) {
      close();
      return;
    }
    expiryTimer = setTimeout(
      () => {
        getSession(sessionId); // Expire the store entry and all its streams together.
        close();
      },
      Math.max(0, session.createdAt + SESSION_TTL_MS - Date.now()),
    );
    pingInterval = setInterval(() => enqueue(frame("ping", { time: Date.now() })), 30_000);

    async function write(message: string) {
      if (stopped) return;
      // A client that stops reading must not retain a replay or pending writes forever.
      const timeout = setTimeout(close, 15_000);
      try {
        await stream.write(message);
      } finally {
        clearTimeout(timeout);
      }
    }

    try {
      // Every connection is a fresh snapshot, also reconciling clears missed offline.
      await write(
        frame("reset", {
          sessionId,
          maxRequests: MAX_REQUESTS_PER_SESSION,
          maxBytes: MAX_SESSION_BYTES,
          response: session.response,
        }),
      );
      for (const req of snapshot) {
        if (stopped) break;
        await write(frame("request", req, req.id));
      }
      if (stopped) return;
      snapshot.length = 0;
      streamBytes -= replayBytes;
      replayBytes = 0;
      await write(frame("ready", { sessionId }));
      await write(`:${" ".repeat(2048)}\n\n`);
      while (!stopped) {
        const message = pending.shift();
        if (message === undefined) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        await write(message);
        if (stopped) break;
        const bytes = Buffer.byteLength(message);
        pendingBytes -= bytes;
        streamBytes -= bytes;
      }
    } finally {
      stop();
    }
  });
});

export default api;
