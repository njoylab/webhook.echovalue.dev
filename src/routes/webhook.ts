import { Hono } from "hono";
import { MAX_BODY_BYTES } from "../limits.js";
import { getClientIp } from "../middleware/client-ip.js";
import { addRequest, getSession } from "../store.js";

const MAX_BODY_READS = 32;
const BODY_READ_TIMEOUT_MS = 30_000;
let activeBodyReads = 0;

const webhook = new Hono();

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

  // Check Content-Length header first to reject oversized bodies early
  const contentLength = c.req.header("content-length");
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
    void c.req.raw.body?.cancel().catch(() => {});
    return c.json({ error: "Body too large. Maximum size is 1 MB." }, 413);
  }

  let body: string | null = null;
  let bodyEncoding: "base64" | undefined;
  let size = 0;
  if (c.req.raw.body && c.req.method !== "GET" && c.req.method !== "HEAD") {
    if (activeBodyReads >= MAX_BODY_READS) {
      void c.req.raw.body.cancel().catch(() => {});
      c.header("Retry-After", "1");
      return c.json({ error: "Too many uploads. Try again shortly." }, 503);
    }
    activeBodyReads++;
    const reader = c.req.raw.body.getReader();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => {});
    }, BODY_READ_TIMEOUT_MS);
    try {
      const bytes = new Uint8Array(MAX_BODY_BYTES);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
          void reader.cancel().catch(() => {});
          return c.json({ error: "Body too large. Maximum size is 1 MB." }, 413);
        }
        bytes.set(value, size - value.byteLength);
      }
      if (timedOut) return c.json({ error: "Request body timed out." }, 408);
      const payload = bytes.subarray(0, size);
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
    } catch {
      return c.json({ error: "Unable to read request body." }, 400);
    } finally {
      clearTimeout(timeout);
      reader.releaseLock();
      activeBodyReads--;
    }
  }

  const contentType = headers["content-type"] || null;
  const ip = getClientIp(c);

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
  });

  if (!captured) {
    return getSession(id)
      ? c.json({ error: "Captured request exceeds the storage limit." }, 413)
      : c.json({ error: "Session not found" }, 404);
  }

  return c.json({ status: "ok", message: "Webhook received" });
});

export default webhook;
