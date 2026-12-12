import { setTimeout as sleep } from "node:timers/promises";
import { Hono } from "hono";
import { MAX_BODY_BYTES } from "../limits.js";
import { getClientIp } from "../middleware/client-ip.js";
import { readBody } from "../read-body.js";
import { addRequest, getSession } from "../store.js";

const webhook = new Hono();
let activeDelays = 0;

webhook.all("/w/:id", async (c) => {
  const id = c.req.param("id");
  const session = getSession(id);

  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }

  // Capture headers
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key] = value;
  });

  // Capture query params
  const url = new URL(c.req.url);
  const queryEntries = [...url.searchParams.entries()];
  // Keep the last-value map for API clients, and preserve order and duplicates separately.
  const queryParams = Object.fromEntries(queryEntries);

  const payload = await readBody(c, MAX_BODY_BYTES, "Body too large. Maximum size is 1 MB.");
  if (payload && !(payload instanceof Uint8Array)) return payload;
  let body: string | null = null;
  let bodyEncoding: "base64" | undefined;
  const size = payload?.byteLength ?? 0;
  if (payload) {
    const mediaType = headers["content-type"]?.split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/octet-stream" && !payload.includes(0)) {
      try {
        body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload);
      } catch {
        // Invalid UTF-8 must round-trip without replacement characters.
      }
    }
    if (body === null) {
      body = Buffer.from(payload).toString("base64");
      bodyEncoding = "base64";
    }
  }

  const contentType = headers["content-type"] || null;
  const ip = getClientIp(c);

  // Freeze the reply at capture time, before notifying the inspector.
  const { status, delayMs, body: reply, contentType: replyType } = session.response;
  if (delayMs && (activeDelays >= 64 || session.delayedResponses >= 10)) {
    c.header("Retry-After", "1");
    return c.json({ error: "Too many delayed responses. Try again shortly." }, 503);
  }
  const captured = addRequest(id, {
    method: c.req.method,
    headers,
    body,
    bodyEncoding,
    queryParams,
    queryEntries,
    timestamp: Date.now(),
    contentType,
    ip,
    path: url.pathname + url.search,
    size,
    responseStatus: status,
    responseDelayMs: delayMs,
  });

  if (!captured) {
    return getSession(id)
      ? c.json({ error: "Captured request exceeds the storage limit." }, 413)
      : c.json({ error: "Session not found" }, 404);
  }

  if (delayMs) {
    activeDelays++;
    session.delayedResponses++;
    try {
      await sleep(delayMs, undefined, { signal: c.req.raw.signal });
    } catch (error) {
      if (!c.req.raw.signal.aborted) throw error;
      return c.body(null, 204);
    } finally {
      activeDelays--;
      session.delayedResponses--;
    }
  }

  const noBody = [204, 205, 304].includes(status);
  return new Response(noBody || c.req.method === "HEAD" ? null : reply, {
    status,
    headers: {
      ...(!noBody && {
        "Content-Type": replyType === "text/plain" ? "text/plain; charset=UTF-8" : replyType,
      }),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
});

export default webhook;
