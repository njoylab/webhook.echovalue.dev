export interface CapturedRequest {
  id: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  bodyEncoding?: "base64";
  queryParams: Record<string, string>;
  queryEntries?: [string, string][];
  timestamp: number;
  contentType: string | null;
  ip: string | null;
  path: string;
  size: number;
  responseStatus?: number;
  responseDelayMs?: number;
}

export interface WebhookResponse {
  status: number;
  delayMs: number;
  body: string;
  contentType: "application/json" | "text/plain";
  revision: number;
}

export interface Session {
  id: string;
  createdAt: number;
  requests: CapturedRequest[];
  storedBytes: number;
  response: WebhookResponse;
  delayedResponses: number;
  responseListeners: Set<(response: WebhookResponse) => void>;
  listeners: Set<(data: CapturedRequest) => void | Promise<void>>;
  clearListeners: Set<() => void | Promise<void>>;
  closeListeners: Set<() => void>;
}
