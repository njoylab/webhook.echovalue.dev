export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_REQUESTS_PER_SESSION = 100;
// Budgets count serialized request bytes, including headers and metadata, not total process RSS.
export const MAX_SESSION_BYTES = 8 * 1024 * 1024;
export const MAX_STORE_BYTES = 64 * 1024 * 1024;
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
