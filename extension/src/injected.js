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
  const MAX_MOCK_RULES = 100;
  const MAX_RULE_URL_CHARS = 2048;
  const MAX_RULE_PATH_CHARS = 1000;
  /* Page scripts can postMessage this window too, so rules are validated
   * strictly below; that bounds (but cannot eliminate) forgery from the page. */
  const TARGET_ORIGIN = location.origin && location.origin.startsWith("http") ? location.origin : "*";
  let requestSequence = 0;
  let mockRules = [];
  let mockState = null;
  const xhrMeta = new WeakMap();

  function isValidMockRule(rule) {
    if (!rule || typeof rule !== "object") return false;
    if (typeof rule.url !== "string" || !rule.url || rule.url.length > MAX_RULE_URL_CHARS) return false;
    if (!/^https?:\/\//i.test(rule.url)) return false;
    if (typeof rule.path !== "string" || !rule.path || rule.path.length > MAX_RULE_PATH_CHARS) return false;
    const valueOk = typeof rule.value === "string" ? rule.value.length <= 300 : Number.isFinite(rule.value);
    if (!valueOk || typeof rule.token !== typeof rule.value || rule.token === rule.value) return false;
    if (typeof rule.token === "number" && (!Number.isFinite(rule.token) || (Number.isInteger(rule.value) && !Number.isInteger(rule.token)))) return false;
    if (typeof rule.token === "string") return rule.token.length <= 2000;
    return typeof rule.token === "number";
  }

  function setMockRules(rules) {
    mockRules = Array.isArray(rules) ? rules.filter(isValidMockRule).slice(0, MAX_MOCK_RULES) : [];
    if (globalThis.AVM_MOCK) mockState = globalThis.AVM_MOCK.createMockState(mockRules);
  }

  try {
    const savedRules = JSON.parse(window.sessionStorage.getItem("avm:mockRules") || "[]");
    if (Array.isArray(savedRules)) setMockRules(savedRules);
  } catch {
    /* storage may be unavailable for opaque origins */
  }

  function ruleKey(rule) {
    return rule.url + "\u0000" + rule.path + "\u0000" + typeof rule.value + "\u0000" + String(rule.value);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE) return;
    if (data.kind === "mockRules") {
      setMockRules(data.rules);
    } else if (data.kind === "createMockRule") {
      if (!Number.isSafeInteger(data.requestId)) return;
      const result = globalThis.AVM_MOCK
        ? globalThis.AVM_MOCK.createRule(data.spec, mockState)
        : { ok: false, reason: "Unique-value mocks are unavailable." };
      if (result.ok && isValidMockRule(result.rule) && mockRules.length < MAX_MOCK_RULES && !mockRules.some((r) => ruleKey(r) === ruleKey(result.rule))) {
        mockRules.push(result.rule);
      }
      try {
        window.postMessage(
          {
            source: SOURCE,
            kind: "mockRuleResult",
            requestId: data.requestId,
            ok: result.ok,
            reason: result.reason || null,
            rule: result.rule || null,
            rules: mockRules.slice()
          },
          TARGET_ORIGIN
        );
      } catch {
        /* never break the page */
      }
    }
  });

  function hasRulesForUrl(url) {
    if (!mockRules.length || !globalThis.AVM_MOCK) return false;
    return mockRules.some((rule) => rule.url === url);
  }

  function applyRulesToJson(json, meta) {
    if (!hasRulesForUrl(meta.url)) return null;
    try {
      return globalThis.AVM_MOCK.applyRules(json, { url: meta.url, rules: mockRules });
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
      const mocked = applyRulesToJson(parsed, meta);
      const responseText = mocked ? JSON.stringify(mocked.json) : text;
      postCapture({
        method: meta.method,
        url: meta.url,
        status: Number(res.status) || 0,
        statusText: res.statusText || "",
        contentType,
        requestBody: meta.requestBody,
        operationName: meta.operationName,
        requestIdentityComplete: meta.requestIdentityComplete,
        requestSequence: meta.requestSequence,
        responseText,
        mockMap: mocked ? mocked.map : null,
        time: Date.now(),
        durationMs: Math.round(performance.now() - meta.start)
      });
      if (!mocked) return res;
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      return new Response(responseText, { status: res.status, statusText: res.statusText, headers });
    } catch {
      return res;
    }
  }


  function installMockXhrGetters(xhr, meta) {
    const textDesc = Object.getOwnPropertyDescriptor(xhrProto, "responseText");
    const respDesc = Object.getOwnPropertyDescriptor(xhrProto, "response");
    let cached = false;
    let result = null;
    function ensureMocked() {
      if (cached || xhr.readyState !== 4) return result;
      cached = true;
      try {
        const responseType = xhr.responseType;
        if (responseType === "" || responseType === "text") {
          const raw = textDesc && textDesc.get ? textDesc.get.call(xhr) : "";
          const parsed = parseJsonObject(raw);
          if (parsed) {
            const mocked = applyRulesToJson(parsed, meta);
            if (mocked) {
              const text = JSON.stringify(mocked.json);
              result = { text, response: text, map: mocked.map };
            }
          }
        } else if (responseType === "json") {
          const raw = respDesc && respDesc.get ? respDesc.get.call(xhr) : null;
          if (raw && typeof raw === "object") {
            const mocked = applyRulesToJson(raw, meta);
            if (mocked) result = { text: JSON.stringify(mocked.json), response: mocked.json, map: mocked.map };
          }
        }
      } catch {
        result = null;
      }
      return result;
    }
    const initialResponseType = xhr.responseType;
    if ((initialResponseType === "" || initialResponseType === "text") && textDesc && textDesc.get) {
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
          const mocked = ensureMocked();
          if (mocked) {
            if (mocked.text.length > MAX_BODY_CHARS) return;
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
              requestIdentityComplete: meta.requestIdentityComplete,
              requestSequence: meta.requestSequence,
              responseText: mocked.text,
              mockMap: mocked.map,
              time: Date.now(),
              durationMs: Math.round(performance.now() - meta.start)
            });
            return;
          }
          captureXhrResponse(xhr, meta);
        } catch {
          /* ignore */
        }
      },
      { once: true }
    );
  }

  function captureXhrResponse(xhr, meta) {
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
    if (!looksLikeJson(text)) return;
    postCapture({
      method: meta.method,
      url: meta.url,
      status: xhr.status,
      statusText: xhr.statusText,
      contentType,
      requestBody: meta.requestBody,
      operationName: meta.operationName,
      requestIdentityComplete: meta.requestIdentityComplete,
      requestSequence: meta.requestSequence,
      responseText: text,
      time: Date.now(),
      durationMs: Math.round(performance.now() - meta.start)
    });
  }



  function postCapture(capture) {
    try {
      window.postMessage({ source: SOURCE, kind: "capture", capture }, TARGET_ORIGIN);
    } catch {
      /* never break the page */
    }
  }

  function safeUrl(url) {
    try {
      const parsed = new URL(String(url), location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      parsed.hash = "";
      /* Privacy: blank sensitive/tracking query values before the URL is stored,
       * displayed, or used as a mock-rule key. Keys stay so grouping still works.
       * Keep in sync with SENSITIVE/TRACKING_QUERY_KEY_RE in matcher.js. */
      for (const key of [...parsed.searchParams.keys()]) {
        if (/(?:auth|token|secret|password|credential|signature)|(?:^|[_-])key(?:$|[_-])/i.test(key) || /^(?:utm_.+|gclid|fbclid|dclid|msclkid)$/i.test(key)) {
          parsed.searchParams.set(key, "");
        }
      }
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

  // Cheap shape check only: the content script parses JSON exactly once.
  // A full parse here (previous behaviour) doubled parse cost on every capture.
  function looksLikeJson(text) {
    if (typeof text !== "string") return false;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 32 || code === 9 || code === 10 || code === 13) continue;
      return code === 123 || code === 91; // { or [
    }
    return false;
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
        if (!looksLikeJson(text)) return;
        postCapture({
          method: meta.method,
          url: meta.url,
          status: Number(res.status) || 0,
          statusText: res.statusText || "",
          contentType,
          requestBody: meta.requestBody,
          operationName: meta.operationName,
          requestIdentityComplete: meta.requestIdentityComplete,
          requestSequence: meta.requestSequence,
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
    let requestIdentityComplete = false;

    if (typeof input === "string") {
      rawUrl = input;
      requestIdentityComplete = true;
    } else if (typeof URL !== "undefined" && input instanceof URL) {
      rawUrl = input.href;
      requestIdentityComplete = true;
    } else if (input && typeof input === "object" && typeof input.url === "string") {
      rawUrl = input.url;
      if (typeof input.method === "string") method = input.method;
      requestIdentityComplete = input.body == null;
    }

    if (init && typeof init === "object") {
      if (typeof init.method === "string") method = init.method;
      if (typeof init.body === "string") {
        body = init.body;
        requestIdentityComplete = body.length <= MAX_REQUEST_BODY_CHARS;
      } else if (init.body === null) {
        requestIdentityComplete = true;
      } else if (init.body !== undefined) {
        requestIdentityComplete = false;
      }
    }

    const url = rawUrl ? safeUrl(rawUrl) : null;
    if (!url) return null;

    const requestBody = typeof body === "string" ? body.slice(0, MAX_REQUEST_BODY_CHARS) : null;
    if (typeof body === "string" && body.length > MAX_REQUEST_BODY_CHARS) requestIdentityComplete = false;
    return {
      url,
      method: String(method || "GET").toUpperCase(),
      requestBody,
      operationName: detectOperationName(requestBody),
      requestIdentityComplete,
      requestSequence: ++requestSequence,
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
      if (!meta) return promise;
      if (hasRulesForUrl(meta.url)) return promise.then((res) => mockFetchResponse(meta, res));
      try {
        promise.then(
          (res) => captureFetchResponse(meta, res),
          () => {}
        );
      } catch {
        /* ignore */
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
      xhrMeta.set(this, fullUrl
        ? {
            url: fullUrl,
            method: String(method || "GET").toUpperCase(),
            requestBody: null,
            operationName: null,
            requestIdentityComplete: false,
            requestSequence: 0,
            start: 0
          }
        : null);
    } catch {
      xhrMeta.set(this, null);
    }
    return originalOpen.apply(this, arguments);
  };

  xhrProto.send = function apiValueMapperSend(body) {
    try {
      const meta = xhrMeta.get(this);
      xhrMeta.delete(this);
      if (meta) {
        if (typeof body === "string") {
          const requestBody = body.slice(0, MAX_REQUEST_BODY_CHARS);
          meta.requestBody = requestBody;
          meta.operationName = detectOperationName(requestBody);
          meta.requestIdentityComplete = body.length <= MAX_REQUEST_BODY_CHARS;
        } else if (body == null) {
          meta.requestIdentityComplete = true;
        } else {
          meta.requestIdentityComplete = false;
        }
        meta.requestSequence = ++requestSequence;
        meta.start = performance.now();
        const xhr = this;
        if (hasRulesForUrl(meta.url)) {
          installMockXhrGetters(xhr, meta);
        } else {
          xhr.addEventListener(
            "loadend",
            function apiValueMapperOnLoadEnd() {
              try {
                captureXhrResponse(xhr, meta);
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
