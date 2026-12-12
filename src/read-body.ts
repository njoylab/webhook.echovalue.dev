import type { Context } from "hono";

const MAX_BODY_READS = 32;
const BODY_READ_TIMEOUT_MS = 30_000;
let activeBodyReads = 0;

export async function readBody(
  c: Context,
  maxBytes: number,
  tooLarge: string,
): Promise<Uint8Array | Response | null> {
  // Check Content-Length header first to reject oversized bodies early
  const contentLength = c.req.header("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    void c.req.raw.body?.cancel().catch(() => {});
    return c.json({ error: tooLarge }, 413);
  }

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
      const bytes = new Uint8Array(maxBytes);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          void reader.cancel().catch(() => {});
          return c.json({ error: tooLarge }, 413);
        }
        bytes.set(value, size - value.byteLength);
      }
      if (timedOut) return c.json({ error: "Request body timed out." }, 408);
      // A delayed reply should not retain a full upload buffer for a tiny payload.
      return size < maxBytes / 2 ? bytes.slice(0, size) : bytes.subarray(0, size);
    } catch {
      return c.json({ error: "Unable to read request body." }, 400);
    } finally {
      clearTimeout(timeout);
      reader.releaseLock();
      activeBodyReads--;
    }
  }

  return null;
}
