# EchoValue

Instant webhook testing. Get a unique URL, send requests, see them in real-time.

## Features

- **Unique webhook URLs** — each session gets an auto-generated URL (`/w/{id}`)
- **Real-time updates** — requests appear instantly via Server-Sent Events (SSE)
- **Custom responses** — use **Response** next to the connection status to set an HTTP status, delay and reply body for the session
- **All HTTP methods** — GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS
- **Full request capture** — method, headers, body, query params, IP, timestamp
- **Raw and formatted JSON** — switch views without rounding large numbers or dropping duplicate keys
- **Copy as cURL** — replay the selected request from a Unix shell against this webhook.
  Review the command before sharing it. It includes the original query, body and application
  headers, including credentials if present. Transport and proxy headers are omitted.
  Binary and large payloads use `base64 -d` and standard input.
- **No database** — everything is in-memory; ephemeral by design
- **Self-hostable** — Docker image included

## Tech Stack

| Layer | Technology |
|---|---|
| Backend | [Hono](https://hono.dev/) + [@hono/node-server](https://github.com/honojs/node-server) |
| Real-time | Server-Sent Events (SSE) |
| Frontend | Vanilla HTML / CSS / JS |
| ID generation | [nanoid](https://github.com/ai/nanoid) |
| Language | TypeScript |

## Getting Started

### Local development

```bash
npm install
npm run dev
```

Server starts on `http://localhost:3000` (configurable via `PORT` env var).

### Build for production

```bash
npm run build
npm start
```

### Docker

```bash
docker build -t echovalue .
docker run -p 3000:3000 echovalue
```

## API

### `POST /api/sessions`

Creates a new webhook session.

**Response:**
```json
{
  "id": "r7-KFkXL3CDX",
  "webhookUrl": "https://echovalue.dev/w/r7-KFkXL3CDX",
  "createdAt": 1774010492479
}
```

### `GET /api/sessions/:id`

Returns session metadata and all captured requests. Use `HEAD` to check existence
without serializing the history. Send the previous `ETag` as `If-None-Match` to
receive `304` while the history and response settings are unchanged.

`queryEntries` contains ordered key/value pairs including repeated parameters.
`queryParams` keeps the last value for each key for compatibility. UTF-8 bodies
remain text. For `application/octet-stream`, invalid UTF-8 or bodies with NUL
bytes, `bodyEncoding` is `"base64"` and `body` contains the encoded bytes.
`size` counts the original bytes. Storage limits include the Base64 overhead.

**Response:**
```json
{
  "id": "r7-KFkXL3CDX",
  "createdAt": 1774010492479,
  "response": {
    "status": 200,
    "delayMs": 0,
    "body": "{\"status\":\"ok\",\"message\":\"Webhook received\"}",
    "contentType": "application/json",
    "revision": 0
  },
  "requests": [
    {
      "id": "vnCXB53U",
      "method": "POST",
      "headers": { "content-type": "application/json" },
      "body": "{\"hello\": \"world\"}",
      "queryParams": {},
      "queryEntries": [],
      "timestamp": 1774010492495,
      "contentType": "application/json",
      "ip": "1.2.3.4",
      "path": "/w/r7-KFkXL3CDX",
      "size": 18,
      "responseStatus": 200,
      "responseDelayMs": 0
    }
  ]
}
```

### `GET /api/sessions/:id/stream`

SSE stream that pushes new requests in real-time.

**Events:**
- `reset` — replace local history before replay; includes `maxRequests`, `maxBytes` and current `response`
- `ready` — initial history replay is complete
- `request` — new request captured (same shape as above)
- `response` — current response settings after an update or reset
- `cleared` — remove local history after a successful clear
- `ping` — keepalive every 30 seconds

Every connection replays a fresh snapshot, including reconnects with `Last-Event-ID`.
Clients should deduplicate request IDs and apply the limits supplied by `reset`.
Expired or evicted sessions close their streams. Connection limits return `429`
with `Retry-After`; slow consumers are disconnected and can reconnect to resync.
The inspector uses the stream for initial history. When the stream is refused,
it displays the latest available snapshot and retries live updates after 15 seconds.

### `DELETE /api/sessions/:id/requests`

Clears captured requests and broadcasts `cleared` to connected clients.

### `GET`, `PUT`, `DELETE /api/sessions/:id/response`

Read, replace or restore the session's response. Anyone with the webhook URL can
change it. **Clear** only removes history. **Restore defaults** only resets the
response. Settings expire with the session.

To simulate a temporary failure, send a JSON document with all three fields.

```sh
curl -X PUT http://localhost:3000/api/sessions/r7-KFkXL3CDX/response \
  -H 'Content-Type: application/json' \
  -d '{"status":503,"delayMs":600,"body":"{\"retry\":true}"}'
```

Use an integer status from 200 to 599 and an integer delay from 0 to 30000 ms.
The body must be a string of up to 4096 UTF-8 bytes. Valid JSON is returned
verbatim as `application/json`, other content as `text/plain`. Use an empty
string for 204, 205 and 304. HEAD never sends a body.

All three operations return the current settings, including the detected
`contentType` and session-local `revision`. Invalid settings return 400, oversized
settings return 413. Neither changes the previous settings.

### `ANY /w/:id`

Accepts any HTTP method. By default it returns `200 OK` immediately. Accepted
requests appear in the inspector before any configured delay. Each record shows
the status and delay chosen at capture time, even if the client disconnects.
Later edits only affect subsequent captures. Upload and rate limits still apply.

**Response:**
```json
{ "status": "ok", "message": "Webhook received" }
```

### `GET /health`

Health check endpoint for load balancers and container orchestrators.

**Response:**
```json
{ "status": "ok" }
```

## Limits

| Parameter | Value |
|---|---|
| Session TTL | 24 hours from creation |
| Max requests per session | 100 |
| Max concurrent sessions | 10,000 |
| Max body size | 1 MiB, measured while reading; oversized bodies return 413 |
| Stored request data per session | 8 MiB; oldest requests discarded |
| Total stored request data | 64 MiB; oldest other sessions evicted |
| Concurrent body reads | 32; excess uploads return 503 with Retry-After |
| Body read timeout | 30 seconds total; unfinished uploads return 408 without being stored |
| Response settings | 4 KiB reply body per session, 32 KiB maximum PUT document |
| Delayed responses | 30 seconds maximum, 10 pending per session and 64 total. Excess requests return 503 with Retry-After before capture |
| Rate-limit client counters | 10,000; new clients receive 503 at capacity until counters expire |
| SSE connections | 64 total, 5 per session |
| Shared SSE replay and queue budget | 64 MiB total, counting each active replay separately |
| Pending data per SSE connection | 8 MiB or 128 events |
| SSE write timeout | 15 seconds |

Storage budgets count UTF-8 serialized requests, including headers and metadata.
They are not a hard limit on process memory: runtime objects, active uploads and
SSE buffers require additional RAM. Sessions may disappear before 24 hours on
restart or when capacity is reached. Keep deployment at a single instance unless
session routing and shared state are added.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port to listen on |
| `TRUSTED_PROXY_CIDRS` | empty | Comma-separated proxy IP addresses or CIDRs allowed to supply client IPs |

## Client IPs and reverse proxies

The rate limiter allows 30 requests per minute per resolved client IP, shared
between API and webhook routes. The inspector records the same resolved IP;
captured headers remain unchanged for debugging.

By default, only the connection's socket IP is used. Client-supplied
`X-Forwarded-For` and `X-Real-IP` cannot change that identity. IPv6 and IPv4-mapped
IPv6 addresses are normalized so alternate spellings share the same counter.

Behind Coolify/Traefik, configure `TRUSTED_PROXY_CIDRS` with the actual addresses
of the proxy hops you control, as seen from the application container. For
example, `TRUSTED_PROXY_CIDRS=172.20.0.2/32` trusts that one example proxy address;
replace it with your deployment's address. Without this configuration, users
behind a proxy share its rate limit. Do not trust a whole container network if
untrusted workloads can connect from it.

For a trusted socket peer, `X-Forwarded-For` is walked from right to left, stopping
at the first untrusted address. The proxy must append the actual connecting
client to that header, or replace it with a verified chain. `X-Real-IP` is used
only when `X-Forwarded-For` is absent, and must be overwritten by the trusted
proxy. Other IP forwarding headers are ignored. A malformed relevant hop or a
chain longer than 32 entries falls back to the socket IP. Missing transport
metadata uses a shared unknown-client counter and records a null IP.

Invalid configuration prevents startup; wildcards and `/0` networks are rejected.
Use IPv4 notation for IPv4-mapped CIDRs. Configure every trusted hop explicitly
when there is more than one reverse proxy. The repository does not contain the
live Coolify network addresses, so they must be verified before deployment.

## License

MIT
