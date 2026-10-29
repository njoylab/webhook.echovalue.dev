import { BlockList, isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, MiddlewareHandler } from "hono";

declare module "hono" {
  interface ContextVariableMap {
    resolvedClientIp: string | null;
  }
}

function normalizeIp(address: string | undefined): string | null {
  if (!address || !isIP(address) || address.includes("%")) return null;
  if (isIP(address) === 4) return address;

  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function socketIp(c: Context): string | null {
  // app.request() and non-Node adapters may have no transport bindings.
  if (!c.env?.incoming?.socket && !c.env?.server?.incoming?.socket) return null;
  return normalizeIp(getConnInfo(c).remote.address);
}

export function getClientIp(c: Context): string | null {
  return c.get("resolvedClientIp") ?? socketIp(c);
}

export function clientIp(
  trustedProxyCidrs = process.env.TRUSTED_PROXY_CIDRS ?? "",
): MiddlewareHandler {
  const trusted = new BlockList();
  if (trustedProxyCidrs.trim()) {
    for (const entry of trustedProxyCidrs.split(",")) {
      const [address, prefix, extra] = entry.trim().split("/");
      const normalized = normalizeIp(address);
      const version = normalized ? isIP(normalized) : 0;
      // Use IPv4 notation for mapped IPv6 CIDRs to avoid ambiguous prefix lengths.
      if (
        !normalized ||
        extra !== undefined ||
        (prefix !== undefined &&
          (!/^\d+$/.test(prefix) ||
            Number(prefix) < 1 ||
            Number(prefix) > (version === 4 ? 32 : 128) ||
            isIP(address) !== version))
      ) {
        throw new Error(`Invalid TRUSTED_PROXY_CIDRS entry: ${entry.trim()}`);
      }
      const family = version === 4 ? "ipv4" : "ipv6";
      if (prefix === undefined) trusted.addAddress(normalized, family);
      else trusted.addSubnet(normalized, Number(prefix), family);
    }
  }
  const isTrusted = (address: string) =>
    trusted.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");

  return async (c, next) => {
    const peer = socketIp(c);
    let ip = peer;
    if (peer && isTrusted(peer)) {
      const forwarded = c.req.header("x-forwarded-for");
      if (forwarded !== undefined) {
        const chain = forwarded.split(",");
        if (chain.length <= 32) {
          // Only a trusted hop can vouch for the address immediately to its left.
          // Anything before the first untrusted hop is client-controlled.
          for (let i = chain.length - 1; i >= 0 && ip && isTrusted(ip); i--) {
            const hop = normalizeIp(chain[i].trim());
            if (!hop) {
              ip = peer;
              break;
            }
            ip = hop;
          }
        }
      } else {
        ip = normalizeIp(c.req.header("x-real-ip")?.trim()) ?? peer;
      }
    }
    c.set("resolvedClientIp", ip);
    await next();
  };
}
