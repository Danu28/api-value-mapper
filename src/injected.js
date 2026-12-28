/*
 * Runs in the page's MAIN world at document_start.
 * Wraps fetch() and XMLHttpRequest to observe JSON responses without altering them.
 * Captured payloads are posted to the isolated content script via window.postMessage.
 */
(() => {
  "use strict";

  if (window.__apiValueMapperInjected) return;
  window.__apiValueMapperInjected = true;

  const SOURCE = "api-value-mapper";
  const MAX_BODY_BYTES = 600 * 1024;
  const MAX_BODY_CHARS = 600 * 1024;
  const MAX_REQUEST_BODY_CHARS = 20 * 1024;
  let mockEnabled = false;
  let mockState = null;

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE || data.kind !== "mock") return;
    mockEnabled = !!data.enabled;
    mockState = mockEnabled && globalThis.AVM_MOCK ? globalThis.AVM_MOCK.createMockState() : null;
  });


  function applyMock(json) {
    if (!mockEnabled || !globalThis.AVM_MOCK || !json || typeof json !== "object") return null;
    try {
      if (!mockState) mockState = globalThis.AVM_MOCK.createMockState();
      return globalThis.AVM_MOCK.mockUniqueValues(json, { state: mockState });
    } catch {
      return null;
    }
  }

  async function mockFetchResponse(meta, res) {
    try {
      const contentType = res.headers && res.headers.get ? res.headers.get("content-type") || "" : "";
      const lengthHeader = res.headers && res.headers.get ? Number(res.headers.get("content-length")) : NaN;
      if (res.status < 200 || res.status > 599 || !shouldAttemptCapture(contentType)) return res;
      if (Number.isFinite(lengthHeader) && lengthHeader > MAX_BODY_BYTES * 2) return res;
      if (!res.body || typeof res.clone !== "function") return res;
      const result = await cappedReader(res.clone());
      if (!result) return res;
      const text = result.text.length > MAX_BODY_CHARS ? result.text.slice(0, MAX_BODY_CHARS) : result.text;
      const parsed = parseJsonObject(text);
      if (!parsed) return res;
      const mocked = applyMock(parsed);
      if (!mocked) return res;
      const mockedText = JSON.stringify(mocked.json);
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      postCapture({
        method: meta.method,
        url: meta.url,
        status: Number(res.status) || 0,
        statusText: res.statusText || "",
        contentType,
        requestBody: meta.requestBody,
        operationName: meta.operationName,
        responseText: mockedText,
        mockMap: mocked.map,
        time: Date.now(),
        durationMs: Math.round(performance.now() - meta.start)
      });
      return new Response(mockedText, { status: res.status, statusText: res.statusText, headers });
    } catch {
      return res;
    }
  }

  function installMockXhrGetters(xhr, meta) {
    const textDesc = Object.getOwnPropertyDescriptor(xhrProto, "responseText");
    const respDesc = Object.getOwnPropertyDescriptor(xhrProto, "response");
    let cached = null;
    function ensureMocked() {
      if (cached || xhr.readyState !== 4) return cached;
      try {
        const responseType = xhr.responseType;
        if (responseType === "" || responseType === "text") {
          const raw = textDesc && textDesc.get ? textDesc.get.call(xhr) : "";
          const parsed = parseJsonObject(raw);
          if (parsed) {
            const mocked = applyMock(parsed);
            if (mocked) {
              const text = JSON.stringify(mocked.json);
              cached = { text, response: text, map: mocked.map };
            }
          }
        } else if (responseType === "json") {
          const raw = respDesc && respDesc.get ? respDesc.get.call(xhr) : null;
          if (raw && typeof raw === "object") {
            const mocked = applyMock(raw);
            if (mocked) cached = { text: JSON.stringify(mocked.json), response: mocked.json, map: mocked.map };
          }
        }
      } catch {
        /* leave the native response unchanged */
      }
      return cached;
    }
    if (textDesc && textDesc.get) {
      Object.defineProperty(xhr, "responseText", {
        configurable: true,
        get() {
          const mocked = ensureMocked();
          return mocked ? mocked.text : textDesc.get.call(this);
        }
      });
    }
    if (respDesc && respDesc.get) {
      Object.defineProperty(xhr, "response", {
        configurable: true,
        get() {
          const mocked = ensureMocked();
          return mocked ? mocked.response : respDesc.get.call(this);
        }
      });
    }
    xhr.addEventListener(
      "loadend",
      function apiValueMapperMockLoadEnd() {
        try {
          const result = ensureMocked();
          if (!result || result.text.length > MAX_BODY_CHARS) return;
          const contentType = xhr.getResponseHeader("content-type") || "";
          if (!shouldAttemptCapture(contentType)) return;
          postCapture({
            method: meta.method,
            url: meta.url,
            status: xhr.status,
            statusText: xhr.statusText,
            contentType,
            requestBody: meta.requestBody,
            operationName: meta.operationName,
            responseText: result.text,
            mockMap: result.map,
            time: Date.now(),
            durationMs: Math.round(performance.now() - meta.start)
          });
        } catch {
          /* ignore */
        }
      },
      { once: true }
    );
  }


  function postCapture(capture) {
    try {
      window.postMessage({ source: SOURCE, kind: "capture", capture }, "*");
    } catch {
      /* never break the page */
    }
  }

  function safeUrl(url) {
    try {
      const parsed = new URL(String(url), location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      parsed.hash = "";
      return parsed.href;
    } catch {
      return null;
    }
  }

  function detectOperationName(body) {
    if (!body) return null;
    const trimmed = body.trimStart();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed.operationName === "string" && parsed.operationName) {
        return parsed.operationName;
      }
      if (typeof parsed.query === "string") {
        const match = parsed.query.match(/\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/);
        if (match) return match[1];
      }
    } catch {
      /* not JSON */
    }
    return null;
  }

  function shouldAttemptCapture(contentType) {
    if (!contentType) return true;
    const lower = contentType.toLowerCase();
    if (lower.includes("event-stream") || lower.includes("ndjson")) return false;
    return lower.includes("json") || lower.startsWith("text/plain");
  }

  function parseJsonObject(text) {
    if (typeof text !== "string") return null;
    const trimmed = text.trim();
    if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed !== null && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function cappedReader(res) {
    if (!res.body || typeof res.body.getReader !== "function") {
      return res.text().then((text) => ({ text }));
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    return (async () => {
      try {
        while (bytes < MAX_BODY_BYTES) {
          const { done, value } = await reader.read();
          if (done) {
            text += decoder.decode();
            return { text };
          }
          bytes += value.byteLength;
          text += decoder.decode(value, { stream: true });
        }
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        return { text };
      } catch {
        return null;
      }
    })();
  }

  function captureFetchResponse(meta, res) {
    if (!res || typeof res !== "object" || res.bodyUsed) return;
    const contentType = res.headers && res.headers.get ? res.headers.get("content-type") || "" : "";
    if (!shouldAttemptCapture(contentType)) return;
    const lengthHeader = res.headers && res.headers.get ? Number(res.headers.get("content-length")) : NaN;
    if (Number.isFinite(lengthHeader) && lengthHeader > MAX_BODY_BYTES * 2) return;

    let clone;
    try {
      clone = res.clone();
    } catch {
      return;
    }

    cappedReader(clone)
      .then((result) => {
        if (!result) return;
        const text = result.text.length > MAX_BODY_CHARS ? result.text.slice(0, MAX_BODY_CHARS) : result.text;
        if (!parseJsonObject(text)) return;
        postCapture({
          method: meta.method,
          url: meta.url,
          status: Number(res.status) || 0,
          statusText: res.statusText || "",
          contentType,
          requestBody: meta.requestBody,
          operationName: meta.operationName,
          responseText: text,
          time: Date.now(),
          durationMs: Math.round(performance.now() - meta.start)
        });
      })
      .catch(() => {});
  }

  function describeFetch(input, init, start) {
    let rawUrl = null;
    let method = "GET";
    let body = null;

    if (typeof input === "string") {
      rawUrl = input;
    } else if (typeof URL !== "undefined" && input instanceof URL) {
      rawUrl = input.href;
    } else if (input && typeof input === "object" && typeof input.url === "string") {
      rawUrl = input.url;
      if (typeof input.method === "string") method = input.method;
    }

    if (init && typeof init === "object") {
      if (typeof init.method === "string") method = init.method;
      if (typeof init.body === "string") body = init.body;
    }

    const url = rawUrl ? safeUrl(rawUrl) : null;
    if (!url) return null;

    const requestBody = body ? body.slice(0, MAX_REQUEST_BODY_CHARS) : null;
    return {
      url,
      method: String(method || "GET").toUpperCase(),
      requestBody,
      operationName: detectOperationName(requestBody),
      start
    };
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function apiValueMapperFetch(input, init) {
      let meta = null;
      try {
        meta = describeFetch(input, init, performance.now());
      } catch {
        meta = null;
      }
      const promise = originalFetch.apply(this, arguments);
      if (mockEnabled && meta) return promise.then((res) => mockFetchResponse(meta, res));
      if (meta) {
        try {
          promise.then(
            (res) => captureFetchResponse(meta, res),
            () => {}
          );
        } catch {
          /* ignore */
        }
      }
      return promise;
    };
  }

  const xhrProto = XMLHttpRequest.prototype;
  const originalOpen = xhrProto.open;
  const originalSend = xhrProto.send;

  xhrProto.open = function apiValueMapperOpen(method, url) {
    try {
      const fullUrl = safeUrl(url);
      this.__avmMeta = fullUrl
        ? {
            url: fullUrl,
            method: String(method || "GET").toUpperCase(),
            requestBody: null,
            operationName: null,
            start: 0
          }
        : null;
    } catch {
      this.__avmMeta = null;
    }
    return originalOpen.apply(this, arguments);
  };

  xhrProto.send = function apiValueMapperSend(body) {
    try {
      const meta = this.__avmMeta;
      if (meta) {
        if (typeof body === "string") {
          const requestBody = body.slice(0, MAX_REQUEST_BODY_CHARS);
          meta.requestBody = requestBody;
          meta.operationName = detectOperationName(requestBody);
        }
        meta.start = performance.now();
        const xhr = this;
        if (mockEnabled) {
          installMockXhrGetters(xhr, meta);
        } else {
          xhr.addEventListener(
            "loadend",
            function apiValueMapperOnLoadEnd() {
              try {
                const responseType = xhr.responseType;
                let text = null;
                if (responseType === "" || responseType === "text") {
                  text = xhr.responseText;
                } else if (responseType === "json") {
                  text = xhr.response == null ? null : JSON.stringify(xhr.response);
                }
                if (typeof text !== "string" || text.length === 0 || text.length > MAX_BODY_CHARS) return;
                const contentType = xhr.getResponseHeader("content-type") || "";
                if (!shouldAttemptCapture(contentType)) return;
                if (!parseJsonObject(text)) return;
                postCapture({
                  method: meta.method,
                  url: meta.url,
                  status: xhr.status,
                  statusText: xhr.statusText,
                  contentType,
                  requestBody: meta.requestBody,
                  operationName: meta.operationName,
                  responseText: text,
                  time: Date.now(),
                  durationMs: Math.round(performance.now() - meta.start)
                });
              } catch {
                /* ignore */
              }
            },
            { once: true }
          );
        }
      }
    } catch {
      /* ignore */
    }
    return originalSend.apply(this, arguments);
  };
})();
