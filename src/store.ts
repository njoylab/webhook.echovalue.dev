import { nanoid } from "nanoid";
import {
  MAX_BODY_BYTES,
  MAX_REQUESTS_PER_SESSION,
  MAX_SESSION_BYTES,
  MAX_STORE_BYTES,
  SESSION_TTL_MS,
} from "./limits.js";
import type { CapturedRequest, Session, WebhookResponse } from "./types.js";

export const DEFAULT_RESPONSE: WebhookResponse = Object.freeze({
  status: 200,
  delayMs: 0,
  body: JSON.stringify({ status: "ok", message: "Webhook received" }),
  contentType: "application/json",
  revision: 0,
});

export const MAX_SESSIONS = 10_000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

const sessions = new Map<string, Session>();
const requestBytes = new WeakMap<CapturedRequest, number>();
let storedBytes = 0;

function deleteSession(session: Session): void {
  sessions.delete(session.id);
  storedBytes -= session.storedBytes;
  session.storedBytes = 0;
  session.requests.length = 0;
  for (const close of [...session.closeListeners]) close();
  session.closeListeners.clear();
  session.listeners.clear();
  session.clearListeners.clear();
  session.responseListeners.clear();
}

// Cleanup expired sessions periodically
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const session of sessions.values()) {
    if (now - session.createdAt >= SESSION_TTL_MS) {
      deleteSession(session);
    }
  }
}, CLEANUP_INTERVAL_MS);

export function stopCleanup(): void {
  clearInterval(cleanupInterval);
}

export function clearSessions(): void {
  for (const session of sessions.values()) {
    deleteSession(session);
  }
}

export function createSession(): Session {
  if (sessions.size >= MAX_SESSIONS) {
    // Remove oldest session
    const oldest = sessions.values().next().value;
    if (oldest) deleteSession(oldest);
  }

  const id = nanoid(12);
  const session: Session = {
    id,
    createdAt: Date.now(),
    requests: [],
    storedBytes: 0,
    response: DEFAULT_RESPONSE,
    delayedResponses: 0,
    responseListeners: new Set(),
    listeners: new Set(),
    clearListeners: new Set(),
    closeListeners: new Set(),
  };
  sessions.set(id, session);
  return session;
}

export function setResponse(session: Session, settings: Omit<WebhookResponse, "revision">) {
  session.response = { ...settings, revision: session.response.revision + 1 };
  for (const listener of [...session.responseListeners]) listener(session.response);
  return session.response;
}

export function getSession(id: string): Session | undefined {
  const session = sessions.get(id);
  if (session && Date.now() - session.createdAt >= SESSION_TTL_MS) {
    deleteSession(session);
    return undefined;
  }
  return session;
}

export function addRequest(
  sessionId: string,
  request: Omit<CapturedRequest, "id">,
): CapturedRequest | null {
  const session = getSession(sessionId);
  if (!session) return null;

  // Truncate body if too large
  let body = request.body;
  if (request.bodyEncoding === "base64") {
    if (body && Buffer.byteLength(body, "base64") > MAX_BODY_BYTES) return null;
  } else if (body && Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    const marker = "\n... [truncated]";
    const bytes = Buffer.from(body).subarray(0, MAX_BODY_BYTES - Buffer.byteLength(marker));
    // Streaming decode omits an incomplete final UTF-8 code point.
    body = new TextDecoder().decode(bytes, { stream: true }) + marker;
  }

  const captured: CapturedRequest = {
    ...request,
    body,
    id: nanoid(8),
  };

  const bytes = Buffer.byteLength(JSON.stringify(captured));
  if (bytes > MAX_SESSION_BYTES) return null;

  while (
    session.requests.length >= MAX_REQUESTS_PER_SESSION ||
    session.storedBytes + bytes > MAX_SESSION_BYTES
  ) {
    const oldest = session.requests.shift();
    if (!oldest) break;
    const removedBytes = requestBytes.get(oldest) ?? 0;
    session.storedBytes -= removedBytes;
    storedBytes -= removedBytes;
  }

  for (const candidate of sessions.values()) {
    if (storedBytes + bytes <= MAX_STORE_BYTES) break;
    if (candidate !== session) deleteSession(candidate);
  }

  requestBytes.set(captured, bytes);
  session.requests.push(captured);
  session.storedBytes += bytes;
  storedBytes += bytes;

  // Snapshot listeners to avoid mutation during iteration
  for (const listener of [...session.listeners]) {
    listener(captured);
  }

  return captured;
}

export function addListener(sessionId: string, listener: (data: CapturedRequest) => void): boolean {
  const session = getSession(sessionId);
  if (!session) return false;
  session.listeners.add(listener);
  return true;
}

export function removeListener(sessionId: string, listener: (data: CapturedRequest) => void): void {
  const session = sessions.get(sessionId);
  if (session) {
    session.listeners.delete(listener);
  }
}

export function clearRequests(sessionId: string): boolean {
  const session = getSession(sessionId);
  if (!session) return false;

  storedBytes -= session.storedBytes;
  session.storedBytes = 0;
  session.requests.length = 0;
  for (const listener of [...session.clearListeners]) {
    listener();
  }
  return true;
}

export function addClearListener(sessionId: string, listener: () => void | Promise<void>): boolean {
  const session = getSession(sessionId);
  if (!session) return false;
  session.clearListeners.add(listener);
  return true;
}

export function removeClearListener(sessionId: string, listener: () => void | Promise<void>): void {
  const session = sessions.get(sessionId);
  if (session) {
    session.clearListeners.delete(listener);
  }
}
