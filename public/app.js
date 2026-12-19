// EchoValue - Client-side application
(() => {
  const path = window.location.pathname;
  const app = document.getElementById("app");

  // ==========================================
  // Theme management
  // ==========================================

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
  }

  function initTheme() {
    applyTheme("dark");
  }

  initTheme();

  // ==========================================
  // Routing
  // ==========================================

  if (path.startsWith("/s/")) {
    const sessionId = path.match(/\/s\/([^/]+)/)?.[1] || "";
    validateAndRender(sessionId);
  } else {
    createAndRedirect();
  }

  function showError(title, message, retryUrl) {
    app.innerHTML = `
      <div class="landing" role="alert">
        <h1 style="font-size:2rem">${escapeHtml(title)}</h1>
        <p>${escapeHtml(message)}</p>
        <a class="btn" href="${escapeHtml(retryUrl)}">Retry</a>
      </div>${renderFooter()}`;
  }

  function responseError(res) {
    if (res.status === 429 || res.status === 503) {
      const seconds = Number(res.headers.get("Retry-After"));
      return seconds > 0
        ? `Service busy. Try again in ${seconds} seconds.`
        : "Service busy. Please try again shortly.";
    }
    return "The server could not complete the request. Please try again.";
  }

  async function validateAndRender(sessionId) {
    try {
      const res = await fetch(`/api/sessions/${sessionId}`, { method: "HEAD" });
      if (res.status === 404) {
        showError(
          "Session not found",
          "This session has expired or no longer exists. Create a new webhook to continue.",
          "/",
        );
        return;
      }
      if (!res.ok) throw new Error(responseError(res));
      renderInspector(sessionId);
    } catch (error) {
      showError(
        "Unable to load session",
        error.message || "Check your connection and try again.",
        path,
      );
    }
  }

  async function createAndRedirect() {
    app.innerHTML = `<div class="landing"><p style="color:var(--text-secondary)">Creating webhook...</p></div>${renderFooter()}`;
    try {
      const res = await fetch("/api/sessions", { method: "POST" });
      if (!res.ok) throw new Error(responseError(res));
      const data = await res.json();
      if (typeof data.id !== "string" || !/^[A-Za-z0-9_-]{12}$/.test(data.id)) {
        throw new Error("The server returned an invalid session. Please try again.");
      }
      window.location.replace(`/s/${data.id}`);
    } catch (error) {
      showError(
        "Unable to create session",
        error.message || "Check your connection and try again.",
        "/",
      );
    }
  }

  // ==========================================
  // Inspector — Split View
  // ==========================================

  let requests = [];
  let selectedId = null;
  let hasReceivedFirstRequest = false;
  let retainedBytes = 0;
  let maxRequests = 100;
  let maxBytes = 8 * 1024 * 1024;
  const requestSizes = new Map();
  const encoder = new TextEncoder();

  function bindResponseEditor(sessionId) {
    const dialog = document.getElementById("response-editor");
    const button = document.getElementById("edit-response");
    const summary = document.getElementById("response-summary");
    const form = document.getElementById("response-form");
    const status = document.getElementById("response-status");
    const delay = document.getElementById("response-delay");
    const body = document.getElementById("response-body");
    const hint = document.getElementById("response-hint");
    const error = document.getElementById("response-error");
    const fields = document.getElementById("response-fields");
    const save = document.getElementById("response-save");
    let current;

    function update(settings) {
      if (!settings || settings.revision < current?.revision) return;
      current = settings;
      button.disabled = false;
      summary.textContent = settings.delayMs
        ? `${settings.status} · ${settings.delayMs} ms`
        : String(settings.status);
    }

    function preview() {
      body.disabled = [204, 205, 304].includes(Number(status.value));
      const bytes = body.disabled ? 0 : encoder.encode(body.value).length;
      save.disabled = bytes > 4096;
      if (body.disabled) {
        hint.textContent = "This status sends no body.";
        return;
      }
      let format = "Plain text";
      try {
        JSON.parse(body.value);
        format = "JSON";
      } catch {
        // The server also returns non-JSON input as plain text.
      }
      hint.textContent = `${format} · ${bytes} / 4096 bytes`;
    }

    button.addEventListener("click", () => {
      status.value = String(current.status);
      delay.value = String(current.delayMs);
      body.value = current.body;
      error.hidden = true;
      preview();
      dialog.showModal();
    });
    status.addEventListener("input", preview);
    body.addEventListener("input", preview);
    document.getElementById("response-cancel").addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", (event) => {
      if (fields.disabled) event.preventDefault();
    });
    async function apply(reset) {
      if (fields.disabled) return;
      error.hidden = true;
      const settings = {
        status: Number(status.value),
        delayMs: Number(delay.value),
        body: body.disabled ? "" : body.value,
      };
      fields.disabled = true;
      try {
        const res = await fetch(
          `/api/sessions/${sessionId}/response`,
          reset
            ? { method: "DELETE" }
            : {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(settings),
              },
        );
        if (!res.ok) {
          if (res.status === 400 || res.status === 413) throw new Error((await res.json()).error);
          throw new Error(responseError(res));
        }
        update(await res.json());
        dialog.close();
      } catch (reason) {
        error.textContent = reason.message || "Unable to update the response. Try again.";
        error.hidden = false;
      } finally {
        fields.disabled = false;
      }
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      return apply(false);
    });
    document.getElementById("response-reset").addEventListener("click", () => apply(true));
    return update;
  }

  function renderInspector(sessionId) {
    const protocol = window.location.protocol;
    const host = window.location.host;
    const webhookUrl = `${protocol}//${host}/w/${sessionId}`;

    app.innerHTML = `
      <div class="inspector-wrapper">
        <div class="inspector-layout">
          <div class="inspector-sidebar">
            <div class="sidebar-header">
              <div class="sidebar-header-row">
                <h2>
                  <span class="sidebar-brand">echoValue <span>webhook</span></span>
                  <span class="sidebar-count" id="request-count">0</span>
                </h2>
                <div class="sidebar-actions">
                  <button class="btn-new-session" id="clear-btn" type="button" title="Clear history">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                    Clear
                  </button>
                  <a href="/" class="btn-new-session" title="Create new session">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                    New
                  </a>
                </div>
              </div>
              <div class="sidebar-url-box">
                <span class="sidebar-url" title="${escapeHtml(webhookUrl)}">${escapeHtml(webhookUrl)}</span>
                <button class="btn-copy-url" id="copy-btn" type="button" title="Copy URL" aria-label="Copy webhook URL">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>
                </button>
              </div>
              <div class="sidebar-status">
                <span class="status-dot" id="status-dot"></span>
                <span id="status-text">Connecting...</span>
                <button class="btn-new-session" type="button" id="edit-response" aria-haspopup="dialog" disabled>
                  Response <strong id="response-summary">…</strong>
                  <svg width="12" height="12" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 16 16 4l4 4L8 20H4zM13 7l4 4"/></svg>
                </button>
              </div>
            </div>
            <p id="action-error" role="alert" hidden></p>
            <div class="request-list-sidebar" id="request-list-sidebar">
              <div class="sidebar-empty" id="sidebar-empty">
                <div class="sidebar-empty-icon">&#9678;</div>
                <p>Waiting for requests...</p>
              </div>
            </div>
          </div>
          <div class="detail-panel" id="detail-panel">
            <div class="detail-body-scroll" id="detail-body">
              <div id="detail-empty-content">
                <div class="empty-curl-section">
                  <div class="detail-section-title">Try it out</div>
                  <p class="empty-hint">Send a request to your webhook URL to see it appear here in real-time.</p>
                  <div class="curl-block">
                    <code id="curl-code">curl -X POST ${escapeHtml(webhookUrl)} \\
  -H "Content-Type: application/json" \\
  -d '{"hello": "world"}'</code>
                    <button class="btn-copy-curl" id="copy-curl-btn" type="button" title="Copy curl command" aria-label="Copy curl command">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>
                    </button>
                  </div>
                </div>
                ${renderInfoSection()}
              </div>
              <div id="detail-request-content" style="display:none"></div>
              <p class="empty-hint"><a href="https://www.echovalue.dev/email-to-webhook/" target="_blank" rel="noopener noreferrer">Receive emails as webhooks</a> or <a href="https://www.echovalue.dev/cron-to-http-request/" target="_blank" rel="noopener noreferrer">schedule an HTTP POST</a> with the Webhook API.</p>
              <div id="detail-info-collapsible" style="display:none">
                ${renderInfoSection(true)}
              </div>
            </div>
          </div>
        </div>
        <dialog id="response-editor" aria-labelledby="response-title">
          <form id="response-form">
            <fieldset id="response-fields">
              <h2 id="response-title">Webhook response</h2>
              <p>Applies to new requests. Anyone with the URL can change it.</p>
              <div class="response-inputs">
                <label>HTTP status <span>200–599</span>
                  <input id="response-status" type="number" min="200" max="599" required inputmode="numeric" list="status-options" autofocus>
                  <datalist id="status-options">
                    <option value="200">OK</option><option value="201">Created</option><option value="202">Accepted</option>
                    <option value="204">No Content</option><option value="400">Bad Request</option><option value="401">Unauthorized</option>
                    <option value="404">Not Found</option><option value="429">Too Many Requests</option>
                    <option value="500">Internal Server Error</option><option value="503">Service Unavailable</option>
                  </datalist>
                </label>
                <label>Delay (ms) <span>0–30000</span>
                  <input id="response-delay" type="number" min="0" max="30000" required inputmode="numeric">
                </label>
              </div>
              <label>Response body
                <textarea id="response-body" aria-describedby="response-hint" rows="5" spellcheck="false" placeholder="JSON or plain text"></textarea>
              </label>
              <p id="response-hint"></p>
              <p id="response-error" role="alert" hidden></p>
              <div class="response-actions">
                <button type="button" id="response-reset" class="btn-new-session">Restore defaults</button>
                <button type="button" id="response-cancel" class="btn-new-session">Cancel</button>
                <button type="submit" id="response-save" class="btn-new-session">Save</button>
              </div>
            </fieldset>
          </form>
        </dialog>
        ${renderFooter()}
      </div>
    `;

    // Reset state
    requests = [];
    selectedId = null;
    const updateResponse = bindResponseEditor(sessionId);

    // Copy URL button
    document.getElementById("copy-btn").addEventListener("click", () => {
      navigator.clipboard
        .writeText(webhookUrl)
        .then(() => {
          const btn = document.getElementById("copy-btn");
          btn.classList.add("copied");
          btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
          setTimeout(() => {
            btn.classList.remove("copied");
            btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>`;
          }, 1500);
        })
        .catch(() => {});
    });

    // Copy curl command button
    document.getElementById("copy-curl-btn")?.addEventListener("click", () => {
      const curlCode = document.getElementById("curl-code");
      navigator.clipboard
        .writeText(curlCode.textContent)
        .then(() => {
          const btn = document.getElementById("copy-curl-btn");
          btn.classList.add("copied");
          setTimeout(() => btn.classList.remove("copied"), 1500);
        })
        .catch(() => {});
    });

    // Close info button (in collapsible section)
    document.getElementById("close-info-btn")?.addEventListener("click", () => {
      const collapsible = document.getElementById("detail-info-collapsible");
      if (collapsible) collapsible.style.display = "none";
    });

    let snapshotTag = null;
    function resetInspector() {
      snapshotTag = null;
      requests = [];
      retainedBytes = 0;
      requestSizes.clear();
      selectedId = null;
      hasReceivedFirstRequest = false;

      const list = document.getElementById("request-list-sidebar");
      if (!list) return;
      list.innerHTML = `
        <div class="sidebar-empty" id="sidebar-empty">
          <div class="sidebar-empty-icon">&#9678;</div>
          <p>Waiting for requests...</p>
        </div>
      `;
      const countEl = document.getElementById("request-count");
      if (countEl) countEl.textContent = "0";

      const emptyContent = document.getElementById("detail-empty-content");
      if (emptyContent) emptyContent.style.display = "block";
      const requestContent = document.getElementById("detail-request-content");
      if (requestContent) {
        requestContent.style.display = "none";
        requestContent.innerHTML = "";
      }
      const collapsible = document.getElementById("detail-info-collapsible");
      if (collapsible) collapsible.style.display = "none";
    }

    document.getElementById("clear-btn").addEventListener("click", async () => {
      const btn = document.getElementById("clear-btn");
      btn.disabled = true;
      const errorEl = document.getElementById("action-error");
      errorEl.hidden = true;
      try {
        const res = await fetch(`/api/sessions/${sessionId}/requests`, { method: "DELETE" });
        if (!res.ok) throw new Error(responseError(res));
        // A live stream orders clears with new arrivals. Offline, invalidate any older snapshot.
        if (eventSource.readyState === EventSource.CLOSED) {
          version++;
          resetInspector();
        }
      } catch (error) {
        errorEl.textContent = error.message || "Unable to clear history. Please try again.";
        errorEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    // SSE connection
    let eventSource;
    let retryTimer;
    let checking = false;
    let disposed = false;
    let version = 0;
    const statusDot = document.getElementById("status-dot");
    const statusText = document.getElementById("status-text");

    function connect() {
      if (disposed) return;
      eventSource = new EventSource(`/api/sessions/${sessionId}/stream`);
      eventSource.addEventListener("reset", (e) => {
        version++;
        const limits = JSON.parse(e.data);
        maxRequests = limits.maxRequests || 100;
        maxBytes = limits.maxBytes || 8 * 1024 * 1024;
        updateResponse(limits.response);
        resetInspector();
      });
      eventSource.addEventListener("response", (e) => updateResponse(JSON.parse(e.data)));
      eventSource.addEventListener("ready", () => {
        version++;
        statusDot.classList.remove("disconnected");
        statusText.textContent = "Connected";
      });
      eventSource.addEventListener("request", (e) => {
        try {
          addRequest(JSON.parse(e.data));
        } catch {
          // skip malformed
        }
      });
      eventSource.addEventListener("cleared", resetInspector);
      eventSource.addEventListener("error", async () => {
        statusDot.classList.add("disconnected");
        statusText.textContent = "Reconnecting...";
        if (checking || disposed) return;
        checking = true;
        const checkVersion = version;
        const closed = eventSource.readyState === EventSource.CLOSED;
        let retrySeconds = 5;
        try {
          const res = await fetch(`/api/sessions/${sessionId}`, {
            method: closed ? "GET" : "HEAD",
            headers: closed && snapshotTag ? { "If-None-Match": snapshotTag } : {},
          });
          if (disposed || checkVersion !== version) return;
          if (res.status === 404) {
            disposed = true;
            eventSource.close();
            clearTimeout(retryTimer);
            showError(
              "Session not found",
              "This session has expired or no longer exists. Create a new webhook to continue.",
              "/",
            );
            return;
          }
          if (!res.ok && res.status !== 304) {
            statusText.textContent = responseError(res);
            retrySeconds = Math.max(5, Math.min(300, Number(res.headers.get("Retry-After")) || 5));
          } else if (closed) {
            if (res.status !== 304) {
              const { requests: history, response } = await res.json();
              if (disposed || checkVersion !== version) return;
              updateResponse(response);
              const previous = selectedId;
              resetInspector();
              for (const req of history) addRequest(req);
              if (requestSizes.has(previous)) selectRequest(previous);
              snapshotTag = res.headers.get("ETag");
            }
            retrySeconds = 15;
            statusText.textContent = "Showing snapshot. Retrying live updates in 15s.";
          }
        } catch {
          if (!disposed && checkVersion === version) {
            statusText.textContent = "Connection lost. Retrying...";
          }
        } finally {
          checking = false;
          // EventSource retries transient disconnects itself, but stops after an HTTP error.
          if (!disposed && eventSource.readyState === EventSource.CLOSED) {
            clearTimeout(retryTimer);
            retryTimer = setTimeout(connect, retrySeconds * 1000);
          }
        }
      });
    }
    connect();
    window.addEventListener(
      "pagehide",
      () => {
        disposed = true;
        clearTimeout(retryTimer);
        eventSource.close();
      },
      { once: true },
    );
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) window.location.reload();
    });
  }

  // ==========================================
  // Request management
  // ==========================================

  function addRequest(req) {
    if (requestSizes.has(req.id)) return;
    const bytes = encoder.encode(JSON.stringify(req)).byteLength;
    if (bytes > maxBytes) return;
    requests.push(req);
    requestSizes.set(req.id, bytes);
    retainedBytes += bytes;
    while (requests.length > maxRequests || retainedBytes > maxBytes) {
      const oldest = requests.shift();
      retainedBytes -= requestSizes.get(oldest.id);
      requestSizes.delete(oldest.id);
      document.querySelector(`.sidebar-entry[data-id="${CSS.escape(oldest.id)}"]`)?.remove();
      if (selectedId === oldest.id) selectedId = null;
    }

    // Remove sidebar empty state
    const emptyState = document.getElementById("sidebar-empty");
    if (emptyState) emptyState.remove();

    // On first request: hide empty content, show request content + collapsible info
    if (!hasReceivedFirstRequest) {
      hasReceivedFirstRequest = true;
      const emptyContent = document.getElementById("detail-empty-content");
      if (emptyContent) emptyContent.style.display = "none";
      const requestContent = document.getElementById("detail-request-content");
      if (requestContent) requestContent.style.display = "block";
      const collapsible = document.getElementById("detail-info-collapsible");
      if (collapsible) collapsible.style.display = "block";
    }

    // Add sidebar entry
    const list = document.getElementById("request-list-sidebar");
    const entry = createSidebarEntry(req, true);
    list.prepend(entry);

    // Update count
    const countEl = document.getElementById("request-count");
    if (countEl) countEl.textContent = requests.length;

    // Auto-select if nothing is selected
    if (selectedId === null) {
      selectRequest(requests[0].id);
    }
  }

  function selectRequest(id) {
    selectedId = id;

    // Update sidebar selection
    const entries = document.querySelectorAll(".sidebar-entry");
    entries.forEach((el) => {
      el.classList.toggle("selected", el.dataset.id === id);
    });

    // Render detail
    const req = requests.find((r) => r.id === id);
    if (req) {
      renderDetail(req);
    }
  }

  // ==========================================
  // Sidebar entry
  // ==========================================

  function createSidebarEntry(req, isNew) {
    const time = new Date(req.timestamp).toLocaleTimeString();
    const sizeStr = formatSize(req.size);

    const entry = document.createElement("div");
    entry.className = `sidebar-entry${isNew ? " new-arrival" : ""}${req.id === selectedId ? " selected" : ""}`;
    entry.dataset.id = req.id;
    entry.tabIndex = 0;

    entry.innerHTML = `
      <span class="entry-method method-${req.method}">${escapeHtml(req.method)}</span>
      <div class="entry-info">
        <div class="entry-path">${escapeHtml(req.path || "/")}</div>
        <div class="entry-meta">
          <span>${time}</span>
          ${sizeStr ? `<span class="entry-size">${sizeStr}</span>` : ""}
        </div>
      </div>
    `;

    entry.addEventListener("click", () => selectRequest(req.id));
    entry.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectRequest(req.id);
      }
    });

    return entry;
  }

  // ==========================================
  // Detail panel
  // ==========================================

  // Validate once, then indent the original tokens to preserve large numbers and duplicate keys.
  function formatJson(raw) {
    try {
      JSON.parse(raw);
    } catch {
      return null;
    }
    const tokens = /"(?:[^"\\]|\\.)*"|\{\s*\}|\[\s*\]|[^\s{}[\],:"]+|[{}[\],:]/g;
    let result = "";
    let depth = 0;
    for (const [token] of raw.matchAll(tokens)) {
      if (token === "}" || token === "]") {
        depth--;
        result += `\n${"  ".repeat(depth)}`;
      }
      result += token;
      if (token === ":") result += " ";
      if (token === "{" || token === "[") depth++;
      if (token === "{" || token === "[" || token === ",") {
        result += `\n${"  ".repeat(depth)}`;
      }
      if (depth > 64 || result.length > 4 * 1024 * 1024) return null;
    }
    return result;
  }

  function shellQuote(value) {
    return `'${value.replaceAll("'", "'\\''")}'`;
  }

  function buildCurl(req) {
    const { protocol, host } = window.location;
    const url = `${protocol}//${host}${req.path}`;
    const method = req.method === "HEAD" ? "--head" : `--request ${shellQuote(req.method)}`;
    const lines = [`curl -q --globoff --path-as-is ${method} --url ${shellQuote(url)}`];
    const headers = new Map(
      Object.entries(req.headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
    const omit = new Set([
      "host",
      "content-length",
      "connection",
      "keep-alive",
      "transfer-encoding",
      "upgrade",
      "expect",
      "te",
      "trailer",
      "proxy-connection",
      "proxy-authorization",
      "proxy-authenticate",
      "forwarded",
      "via",
      "x-real-ip",
      "cf-connecting-ip",
      "cf-ray",
      "cf-visitor",
    ]);
    for (const name of headers.get("connection")?.split(",") ?? [])
      omit.add(name.trim().toLowerCase());
    for (const [key, value] of headers) {
      if (omit.has(key) || key.startsWith("x-forwarded-")) continue;
      const header = value === "" ? `${key};` : `${key}: ${value}`;
      lines.push(`-H ${shellQuote(header)}`);
    }
    // Suppress defaults that curl would otherwise add to the captured request.
    for (const key of ["accept", "user-agent"]) {
      if (!headers.has(key)) lines.push(`-H '${key}:'`);
    }
    const separator = " \\\n  ";
    if (req.body === null || req.method === "HEAD") return lines.join(separator);
    if (!headers.has("content-type")) lines.push("-H 'content-type:'");

    // Keep normal text readable. Use stdin for binary data, control bytes and long arguments.
    if (req.bodyEncoding !== "base64" && req.size <= 65536 && !/[^\P{Cc}\n]/u.test(req.body)) {
      lines.push(`--data-raw ${shellQuote(req.body)}`);
      return lines.join(separator);
    }
    let base64 = req.body;
    if (req.bodyEncoding !== "base64") {
      const bytes = encoder.encode(req.body);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      base64 = btoa(binary);
    }
    lines.push("--data-binary @-");
    const wrapped = base64.match(/.{1,76}/g)?.join("\n") ?? "";
    return `base64 -d <<'ECHOVALUE_BODY' | ${lines.join(separator)}\n${wrapped}\nECHOVALUE_BODY`;
  }

  function bindCopyCurl(req) {
    const button = document.getElementById("copy-request-curl");
    const fallback = document.getElementById("curl-fallback");
    let timer;
    button.addEventListener("click", async () => {
      const command = buildCurl(req);
      clearTimeout(timer);
      button.disabled = true;
      try {
        await navigator.clipboard.writeText(command);
        fallback.hidden = true;
        button.textContent = "Copied!";
      } catch {
        button.textContent = "Copy manually";
        fallback.value = command;
        fallback.hidden = false;
        fallback.select();
      } finally {
        button.disabled = false;
        timer = setTimeout(() => {
          button.textContent = "Copy as cURL";
        }, 2000);
      }
    });
  }

  function renderDetail(req) {
    const container = document.getElementById("detail-request-content");
    const time = new Date(req.timestamp).toLocaleTimeString();
    const sizeStr = formatSize(req.size);

    const binary = req.bodyEncoding === "base64";
    const formatted =
      !binary && req.body && req.contentType?.toLowerCase().includes("json")
        ? formatJson(req.body)
        : null;
    const bodySection = req.body
      ? `
        <div class="detail-section">
          <div class="detail-section-title body-heading">
            <span>Body${binary ? " · Base64" : ""}</span>
            ${
              formatted !== null
                ? `
              <div role="group" aria-label="JSON display">
                <button class="btn-new-session" type="button" id="body-formatted" aria-pressed="true">Formatted</button>
                <button class="btn-new-session" type="button" id="body-raw" aria-pressed="false">Raw</button>
              </div>`
                : ""
            }
          </div>
          <div class="code-block" id="body-value"></div>
        </div>
      `
      : "";

    let querySection = "";
    const entries = req.queryEntries ?? Object.entries(req.queryParams || {});
    if (entries.length > 0) {
      const params = entries
        .map(
          ([key, value]) =>
            `<span class="query-param"><span class="query-param-key">${escapeHtml(key)}</span><span class="query-param-value">${escapeHtml(value)}</span></span>`,
        )
        .join("");
      querySection = `
        <div class="detail-section">
          <div class="detail-section-title">Query Parameters</div>
          <div class="query-params">${params}</div>
        </div>
      `;
    }

    const headerRows = Object.entries(req.headers || {})
      .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`)
      .join("");

    container.innerHTML = `
      <div class="detail-header">
        <div class="detail-method-row">
          <span class="detail-method method-${req.method}">${escapeHtml(req.method)}</span>
          <span class="detail-time">${time}</span>
          ${sizeStr ? `<span class="detail-size">${sizeStr}</span>` : ""}
          <button type="button" class="btn-new-session" id="copy-request-curl" aria-live="polite"
            title="Includes request headers and body. Review before sharing.">Copy as cURL</button>
        </div>
        <div class="detail-ip">${escapeHtml(req.path || "/")}${req.ip ? ` &middot; ${escapeHtml(req.ip)}` : ""}</div>
        ${req.responseStatus ? `<div class="detail-ip">Response · HTTP ${req.responseStatus} · ${req.responseDelayMs} ms delay</div>` : ""}
        <textarea id="curl-fallback" class="code-block" aria-label="cURL command for manual copying" rows="4" readonly hidden></textarea>
      </div>
      <div class="detail-section">
        ${querySection}
        ${bodySection}
        <div class="detail-section">
          <div class="detail-section-title">Headers</div>
          <table class="header-table">
            ${headerRows}
          </table>
        </div>
      </div>
    `;

    bindCopyCurl(req);
    if (!req.body) return;
    const bodyValue = document.getElementById("body-value");
    bodyValue.textContent = formatted ?? req.body;
    if (formatted !== null) {
      const rawButton = document.getElementById("body-raw");
      const formattedButton = document.getElementById("body-formatted");
      function displayRaw(raw) {
        bodyValue.textContent = raw ? req.body : formatted;
        rawButton.setAttribute("aria-pressed", String(raw));
        formattedButton.setAttribute("aria-pressed", String(!raw));
      }
      rawButton.addEventListener("click", () => displayRaw(true));
      formattedButton.addEventListener("click", () => displayRaw(false));
    }
  }

  // ==========================================
  // Utilities
  // ==========================================

  function escapeHtml(str) {
    if (!str) return "";
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatSize(bytes) {
    if (!bytes || bytes === 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function renderInfoSection(closable) {
    return `
      <div class="info-section">
        <div class="info-section-header">
          <h3>How it works &amp; Fair Usage</h3>
          ${closable ? `<button class="btn-close-info" id="close-info-btn" type="button" title="Close" aria-label="Close fair usage information">&times;</button>` : ""}
        </div>
        <div class="info-grid">
          <div class="info-card">
            <strong>How it works</strong>
            <p>Each session gets a unique URL. Any HTTP request sent to that URL - GET, POST, PUT, DELETE and more - is instantly captured and displayed here in real-time via Server-Sent Events.</p>
          </div>
          <div class="info-card">
            <strong>Data retention</strong>
            <p>Sessions and all captured requests are stored in memory only. Sessions expire <strong>24 hours after creation</strong>, and may be removed earlier when storage is full or the service restarts. We store no data on disk and run no database.</p>
          </div>
          <div class="info-card">
            <strong>Request limits</strong>
            <p>Up to <strong>100 requests</strong> are stored per session. Bodies above <strong>1 MiB</strong> are rejected. Each session retains up to <strong>8 MiB</strong> of captured data. Older requests are discarded when either storage limit is reached.</p>
          </div>
          <div class="info-card">
            <strong>Fair usage</strong>
            <p>This is a free tool. Please do not use it for spam, abuse, or high-volume automated testing. Excessive use may result in rate limiting. See <a href="/terms">Terms &amp; Conditions</a>.</p>
          </div>
        </div>
      </div>
    `;
  }

  function renderFooter() {
    return `
      <footer class="site-footer">
        <span>Built by <a href="https://njoylab.com" class="footer-brand" target="_blank" rel="noopener noreferrer">nJoyLab.com</a></span>
        <span class="footer-sep">·</span>
        <a href="https://www.echovalue.dev/" target="_blank" rel="noopener noreferrer">More Tools</a>
        <span class="footer-sep">·</span>
        <a href="https://github.com/njoylab/webhook.echovalue.dev" target="_blank" rel="noopener noreferrer">GitHub</a>
        <span class="footer-sep">·</span>
        <a href="/terms">Terms &amp; Conditions</a>
      </footer>
    `;
  }
})();
