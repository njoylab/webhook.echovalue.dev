import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../public/app.js", import.meta.url), "utf8");
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
type Handler = (event?: { data: string } | { preventDefault(): void }) => unknown;

// Small DOM/transport boundary; the unmodified browser script owns rendering and state.
class Element {
  style: Record<string, string> = {};
  classList = { add() {}, remove() {}, toggle() {} };
  dataset: Record<string, string> = {};
  textContent: string | number = "";
  hidden = false;
  disabled = false;
  open = false;
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  value = "";
  selected = false;
  select() {
    this.selected = true;
  }
  children: Element[] = [];
  parent?: Element;
  handlers = new Map<string, Handler>();
  private html = "";
  set innerHTML(value: string) {
    this.html = value;
    this.children = [];
  }
  get innerHTML() {
    return this.html;
  }
  addEventListener(name: string, handler: Handler) {
    this.handlers.set(name, handler);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  attributes = new Map<string, string>();
  prepend(child: Element) {
    child.parent = this;
    this.children.unshift(child);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
  }
}

function browser(
  path: string,
  fetcher: (url: string, options?: RequestInit) => Promise<Response>,
  writeText?: (text: string) => Promise<void>,
) {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id) as Element;
  };
  const connections: EventSourceStub[] = [];
  const timers: Array<() => void> = [];
  class EventSourceStub {
    static CLOSED = 2;
    readyState = 1;
    handlers = new Map<string, Handler>();
    constructor() {
      connections.push(this);
    }
    addEventListener(name: string, handler: Handler) {
      this.handlers.set(name, handler);
    }
    emit(name: string, data: unknown = {}) {
      return this.handlers.get(name)?.({ data: JSON.stringify(data) });
    }
    close() {
      this.readyState = 2;
    }
  }
  let redirected: string | undefined;
  runInNewContext(source, {
    window: {
      location: {
        pathname: path,
        protocol: "http:",
        host: "localhost",
        replace: (url: string) => {
          redirected = url;
        },
      },
      addEventListener() {},
    },
    document: {
      getElementById: get,
      documentElement: { setAttribute() {} },
      createElement: () => new Element(),
      querySelectorAll: () => get("request-list-sidebar").children,
      querySelector: (selector: string) =>
        get("request-list-sidebar").children.find((entry) =>
          selector.includes(`"${entry.dataset.id}"`),
        ),
    },
    CSS: { escape: (value: string) => value },
    navigator: { clipboard: writeText ? { writeText } : undefined },
    btoa,
    TextEncoder,
    EventSource: EventSourceStub,
    fetch: fetcher,
    setTimeout: (callback: () => void) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: (id: number) => {
      timers[id - 1] = () => {};
    },
  });
  return { get, connections, timers, redirect: () => redirected };
}

const ok = () => Promise.resolve(Response.json({ id: "example12345" }));
const request = (id: string, body = "{}") => ({
  id,
  method: "POST",
  path: "/w/example12345",
  timestamp: 1000,
  size: body.length,
  body,
  contentType: "text/plain",
  headers: {},
  queryParams: {},
});

it("does not redirect on creation failures and explains retryable errors", async () => {
  for (const [status, data] of [
    [429, { error: "busy" }],
    [500, { error: "failed" }],
    [200, {}],
  ] as const) {
    const page = browser("/", async () =>
      Response.json(data, { status, headers: { "Retry-After": "30" } }),
    );
    await flush();
    assert.equal(page.redirect(), undefined);
    assert.match(page.get("app").innerHTML, /Unable to create session/);
    if (status === 429) assert.match(page.get("app").innerHTML, /30 seconds/);
  }
  const page = browser("/", ok);
  await flush();
  assert.equal(page.redirect(), "/s/example12345");
});

it("does not open an inspector when session validation fails", async () => {
  for (const status of [404, 429, 500]) {
    const page = browser("/s/example12345", async () => Response.json({}, { status }));
    await flush();
    assert.equal(page.connections.length, 0);
    assert.match(
      page.get("app").innerHTML,
      status === 404 ? /Session not found/ : /Unable to load session/,
    );
  }
  const page = browser("/", async () => {
    throw new Error("offline");
  });
  await flush();
  assert.match(page.get("app").innerHTML, /Unable to create session/);
});

it("deduplicates events, bounds history, and replaces stale history on reconnection", async () => {
  const page = browser("/s/example12345", ok);
  await flush();
  const stream = page.connections[0];
  stream.emit("request", request("first"));
  stream.emit("request", request("first"));
  assert.equal(page.get("request-count").textContent, 1);
  for (let i = 0; i < 100; i++) stream.emit("request", request(`new-${i}`));
  assert.equal(page.get("request-count").textContent, 100);
  assert.equal(page.get("request-list-sidebar").children.length, 100);
  assert.ok(
    !page.get("request-list-sidebar").children.some((entry) => entry.dataset.id === "first"),
  );
  stream.emit("reset", { maxRequests: 100, maxBytes: 8 * 1024 * 1024 });
  stream.emit("ready");
  assert.equal(page.get("request-count").textContent, "0");
  assert.equal(page.get("detail-request-content").innerHTML, "");
  for (let i = 0; i < 9; i++)
    stream.emit("request", request(`large-${i}`, "x".repeat(1024 * 1024)));
  assert.equal(page.get("request-count").textContent, 7);
});

it("shows clear failures and does not erase arrivals after the cleared event", async () => {
  let successful = false;
  let page: ReturnType<typeof browser>;
  page = browser("/s/example12345", async (_url, options) => {
    if (options?.method !== "DELETE") return Response.json({});
    if (!successful) return Response.json({}, { status: 429 });
    page.connections[0].emit("cleared");
    page.connections[0].emit("request", request("after-clear"));
    return Response.json({ cleared: true });
  });
  await flush();
  page.connections[0].emit("request", request("before"));
  await page.get("clear-btn").handlers.get("click")?.();
  assert.equal(page.get("request-count").textContent, 1);
  assert.equal(page.get("action-error").hidden, false);
  assert.match(String(page.get("action-error").textContent), /busy/);
  successful = true;
  await page.get("clear-btn").handlers.get("click")?.();
  assert.equal(page.get("request-count").textContent, 1);
  assert.equal(page.get("request-list-sidebar").children[0].dataset.id, "after-clear");
});

it("stops reconnecting after session expiry and retries a recoverable closed stream", async () => {
  let status = 200;
  const page = browser("/s/example12345", async () => Response.json({}, { status }));
  await flush();
  page.connections[0].close();
  status = 429;
  await page.connections[0].emit("error");
  assert.equal(page.timers.length, 1);
  status = 200;
  page.timers[0]();
  assert.equal(page.connections.length, 2);
  status = 404;
  await page.connections[1].emit("error");
  assert.equal(page.connections[1].readyState, 2);
  assert.match(page.get("app").innerHTML, /Session not found/);
});

it("ignores a stale error response after the stream has recovered", async () => {
  let finish!: (response: Response) => void;
  let revalidating = false;
  const page = browser("/s/example12345", () =>
    revalidating
      ? new Promise<Response>((resolve) => {
          finish = resolve;
        })
      : ok(),
  );
  await flush();
  revalidating = true;
  const pending = page.connections[0].emit("error");
  page.connections[0].emit("ready");
  finish(Response.json({}, { status: 429, headers: { "Retry-After": "30" } }));
  await pending;
  assert.equal(page.get("status-text").textContent, "Connected");
  assert.equal(page.connections[0].readyState, 1);
});

it("uses HEAD first and shows the snapshot when live slots run out", async () => {
  const methods: string[] = [];
  const page = browser("/s/example12345", async (_, options) => {
    methods.push(options?.method ?? "GET");
    if (options?.method === "HEAD") return new Response(null);
    if (new Headers(options?.headers).get("If-None-Match") === '"saved"') {
      methods.push("unchanged");
      return new Response(null, { status: 304 });
    }
    return Response.json({ requests: [request("saved")] }, { headers: { etag: '"saved"' } });
  });
  await flush();
  assert.deepEqual(methods, ["HEAD"]);
  page.connections[0].close();
  await page.connections[0].emit("error");
  assert.deepEqual(methods, ["HEAD", "GET"]);
  assert.equal(page.get("request-count").textContent, 1);
  assert.match(String(page.get("status-text").textContent), /snapshot/);
  page.timers[0]();
  page.connections[1].close();
  await page.connections[1].emit("error");
  assert.deepEqual(methods, ["HEAD", "GET", "GET", "unchanged"]);
  assert.equal(page.get("request-count").textContent, 1);
  page.timers[1]();
  page.connections[2].emit("reset");
  page.connections[2].emit("request", request("live"));
  page.connections[2].emit("ready");
  assert.equal(page.get("request-list-sidebar").children[0].dataset.id, "live");
  assert.equal(page.get("status-text").textContent, "Connected");
});

it("preserves JSON tokens in both views and shows repeated query values", async () => {
  const page = browser("/s/example12345", ok);
  await flush();
  const raw = String.raw` {"id":9007199254740993,"id":1.20e+3,"items":[{},[], "a,\"b"]} `;
  page.connections[0].emit("request", {
    ...request("payload", raw),
    contentType: "application/json",
    queryEntries: [
      ["tag", "one"],
      ["tag", "two"],
    ],
  });
  assert.match(page.get("detail-request-content").innerHTML, /one.*two/);
  const formatted = String(page.get("body-value").textContent);
  assert.match(formatted, /\n {2}"id": 9007199254740993,\n {2}"id": 1\.20e\+3/);
  assert.deepEqual(JSON.parse(formatted), JSON.parse(raw));
  page.get("body-raw").handlers.get("click")?.();
  assert.equal(page.get("body-value").textContent, raw);
  assert.equal(page.get("body-raw").attributes.get("aria-pressed"), "true");
  page.get("body-formatted").handlers.get("click")?.();
  assert.equal(page.get("body-value").textContent, formatted);
});

it("copies the selected request with raw JSON, quoting and ordered query parameters", async () => {
  let command = "";
  const page = browser("/s/example12345", ok, async (text) => {
    command = text;
  });
  await flush();
  const stream = page.connections[0];
  const body = '{"name":"O\'Neil","id":9007199254740993}';
  stream.emit("request", {
    ...request("a", body),
    method: "PATCH",
    path: "/w/example12345?tag=a&tag=b&list[]=yes",
    contentType: "application/json",
    headers: {
      Host: "irrelevant.test",
      "X-Forwarded-For": "192.0.2.1",
      "content-length": "123",
      connection: "keep-alive, X-Hop",
      "x-hop": "omit",
      "content-type": "application/json",
      "x-test": "a'b $HOME",
      "x-empty": "",
    },
  });
  const button = page.get("copy-request-curl");
  assert.match(page.get("detail-request-content").innerHTML, /Copy as cURL/);
  await button.handlers.get("click")?.();
  assert.ok(
    command.includes(
      "--request 'PATCH' --url 'http://localhost/w/example12345?tag=a&tag=b&list[]=yes'",
    ),
  );
  assert.ok(command.includes("-H 'x-test: a'\\''b $HOME'"));
  assert.ok(command.includes("-H 'x-empty;'"));
  assert.ok(command.includes("-H 'content-type: application/json'"));
  assert.doesNotMatch(command, /irrelevant|x-forwarded|content-length|connection|x-hop/);
  assert.ok(command.endsWith('--data-raw \'{"name":"O\'\\\'\'Neil","id":9007199254740993}\''));
  assert.equal(button.textContent, "Copied!");
  page.timers[0]();
  assert.equal(button.textContent, "Copy as cURL");
  stream.emit("request", { ...request("b"), method: "HEAD", body: null });
  page.get("request-list-sidebar").children[0].handlers.get("click")?.();
  await button.handlers.get("click")?.();
  assert.match(command, /--head --url/);
  assert.doesNotMatch(command, /--data|PATCH/);
});

it("uses stdin for binary, large and CRLF bodies and keeps leading @ literal", async () => {
  let command = "";
  const page = browser("/s/example12345", ok, async (text) => {
    command = text;
  });
  await flush();
  const stream = page.connections[0];
  for (const [text, encoded] of [
    ["/wAB", true],
    ["€".repeat(70000), false],
    ["x\r\ny", false],
    ["@example", false],
  ] as const) {
    stream.emit("reset");
    stream.emit("request", {
      ...request("test", text),
      bodyEncoding: encoded ? "base64" : undefined,
    });
    await page.get("copy-request-curl").handlers.get("click")?.();
    assert.ok(command.includes("-H 'content-type:'"));
    if (text === "@example") {
      assert.ok(command.endsWith("--data-raw '@example'"));
    } else {
      assert.match(command, /^base64 -d <<'ECHOVALUE_BODY' \| curl /);
      const data = command.split("--data-binary @-\n")[1].split("\nECHOVALUE_BODY")[0];
      assert.deepEqual(Buffer.from(data, "base64"), Buffer.from(text, encoded ? "base64" : "utf8"));
    }
  }
});

it("offers manual copy for bodyless GET when clipboard is missing or denied", async () => {
  for (const write of [
    undefined,
    async () => {
      throw new Error("denied");
    },
  ]) {
    const page = browser("/s/example12345", ok, write);
    await flush();
    page.connections[0].emit("request", { ...request("get"), method: "GET", body: null });
    await page.get("copy-request-curl").handlers.get("click")?.();
    const fallback = page.get("curl-fallback");
    assert.equal(fallback.hidden, false);
    assert.ok(fallback.selected);
    assert.match(fallback.value, /--request 'GET'/);
    assert.doesNotMatch(fallback.value, /--data/);
  }
});

it("edits response settings without overwriting a draft and handles validation and reset", async () => {
  const initial = { status: 200, delayMs: 0, body: "{}", revision: 0 };
  const calls: RequestInit[] = [];
  const page = browser("/s/example12345", async (url, options) => {
    if (options?.method === "HEAD") return new Response(null);
    if (url !== "/api/sessions/example12345/response" || !options)
      throw new Error("Wrong endpoint");
    calls.push(options);
    if (options.method === "DELETE") return Response.json({ ...initial, revision: 3 });
    if (calls.length === 1) return Response.json({}, { status: 429 });
    return Response.json({ ...JSON.parse(String(options.body)), revision: 2 });
  });
  await flush();
  const stream = page.connections[0];
  const click = (id: string) => page.get(id).handlers.get("click")?.();
  const submit = () => page.get("response-form").handlers.get("submit")?.({ preventDefault() {} });
  const editor = page.get("response-editor");
  const code = page.get("response-status");
  const body = page.get("response-body");
  stream.emit("reset", { response: initial });
  click("edit-response");
  assert.ok(editor.open);
  assert.equal(code.value, "200");
  assert.equal(body.value, "{}");
  body.value = "é".repeat(2050);
  body.handlers.get("input")?.();
  assert.ok(page.get("response-save").disabled);
  code.value = "204";
  code.handlers.get("input")?.();
  assert.ok(body.disabled);
  assert.equal(page.get("response-save").disabled, false);
  code.value = "503";
  code.handlers.get("input")?.();
  body.value = "retry";
  body.handlers.get("input")?.();
  page.get("response-delay").value = "500";
  stream.emit("response", { ...initial, status: 201, revision: 1 });
  assert.equal(body.value, "retry");
  await submit();
  assert.ok(editor.open);
  assert.equal(page.get("response-error").hidden, false);
  await submit();
  assert.equal(calls[1].method, "PUT");
  assert.deepEqual(JSON.parse(String(calls[1].body)), { status: 503, delayMs: 500, body: "retry" });
  assert.equal(editor.open, false);
  stream.emit("response", initial);
  assert.equal(page.get("response-summary").textContent, "503 · 500 ms");
  click("edit-response");
  await click("response-reset");
  assert.equal(calls[2].method, "DELETE");
  assert.equal(page.get("response-summary").textContent, "200");
});
