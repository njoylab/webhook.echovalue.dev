import type { Context, Next } from "hono";
import { getClientIp } from "./client-ip.js";

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const WINDOW_MS = 60_000; // 1 minute
const MAX_REQUESTS = 30;
const MAX_CLIENTS = 10_000;

const store = new Map<string, RateLimitEntry>();
let nextExpiry = Number.POSITIVE_INFINITY;

function cleanup(now: number): void {
  nextExpiry = Number.POSITIVE_INFINITY;
  for (const [key, entry] of store) {
    if (now >= entry.resetAt) {
      store.delete(key);
    } else {
      nextExpiry = Math.min(nextExpiry, entry.resetAt);
    }
  }
}

const cleanupInterval = setInterval(() => cleanup(Date.now()), WINDOW_MS * 2);

export function stopRateLimitCleanup(): void {
  clearInterval(cleanupInterval);
}

export function rateLimit() {
  return async (c: Context, next: Next) => {
    const ip = getClientIp(c) ?? "unknown";
    const now = Date.now();

    let entry = store.get(ip);

    if (!entry || now >= entry.resetAt) {
      if (!entry && store.size >= MAX_CLIENTS) {
        // Never evict a live counter: that would let traffic reset its own limit.
        // Avoid repeatedly scanning a full map before anything can expire.
        if (now >= nextExpiry) cleanup(now);
        if (store.size >= MAX_CLIENTS) {
          c.header("Retry-After", String(Math.max(1, Math.ceil((nextExpiry - now) / 1000))));
          return c.json({ error: "Rate limiter at capacity. Try again shortly." }, 503);
        }
      }
      entry = { count: 0, resetAt: now + WINDOW_MS };
      store.set(ip, entry);
      nextExpiry = Math.min(nextExpiry, entry.resetAt);
    }

    entry.count++;

    if (entry.count > MAX_REQUESTS) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: "Too many requests. Try again later." }, 429);
    }

    await next();
  };
}
