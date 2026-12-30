/*
 * Isolated-world content script.
 *  - Receives JSON API captures from injected.js (MAIN world).
 *  - Indexes response values and previews matches for the element under the pointer.
 *  - Renders an isolated Shadow DOM hover preview and details drawer.
 *  - Serves state/toggle messages from the popup.
 */
(() => {
  "use strict";

  if (window.__apiValueMapperContent) return;
  window.__apiValueMapperContent = true;

  const AVM = globalThis.AVM;
  if (!AVM) return;


  const SOURCE = "api-value-mapper";
  const MAX_CAPTURES = 150;
  const MAX_MARKS = 250;
  const MAX_CANDIDATES = 900;
  const MAX_VISITED_TEXT_NODES = 12000;
  const MAX_FIELDS = 2000;
  const DRAWER_MATCH_LIMIT = 20;
  const PALETTE = [
    "#2563eb",
    "#dc2626",
    "#059669",
    "#d97706",
    "#7c3aed",
    "#0891b2",
    "#db2777",
    "#65a30d",
    "#ea580c",
    "#4f46e5",
    "#0d9488",
    "#be123c"
  ];

  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "HEAD",
    "TITLE",
    "META",
    "LINK",
    "SELECT",
    "OPTION",
    "TEXTAREA"
  ]);
  const NON_TEXT_INPUT_TYPES = new Set([
    "hidden",
    "password",
    "checkbox",
    "radio",
    "file",
    "submit",
    "button",
    "image",
    "range",
    "color",
    "reset"
  ]);
  const BLOCK_EVENTS = [
    "pointerdown",
    "pointerup",
    "pointercancel",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
    "auxclick",
    "contextmenu",
    "touchstart",
    "touchend",
    "touchcancel",
    "submit"
  ];
  const MATCH_TYPE_INFO = {
    exact: { label: "exact match", explanation: "The API value matches the page text directly." },
    case: { label: "case-insensitive match", explanation: "The text matches after ignoring letter case." },
    substring: { label: "partial text match", explanation: "The matched page text is only part of the API value or a longer page phrase." },
    numeric: { label: "formatted number match", explanation: "The number matches after formatting differences are removed." }
  };
  const PARTIAL_TOKEN_RE = /[-+]?[$€£¥]?[0-9][0-9,]*(?:[.][0-9]+)?|[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g;

  // ---------------------------------------------------------------------------
  // Capture storage
  // ---------------------------------------------------------------------------

  /** @type {Array<any>} */
  const captures = [];
  const captureById = new Map();
  const captureByRequestKey = new Map();
  let captureSeq = 0;
  let searchIndex = null;
  let searchVersion = 0;
  let elementMatchCache = new WeakMap();
  let contextCache = new WeakMap();
  const recordContextCache = new Map();
  const metrics = {
    ingests: 0, parseMs: 0, indexMs: 0, queries: 0, hitsExamined: 0,
    scans: 0, incrementalScans: 0, contextComputations: 0, rankerVersion: 2
  };
  try {
    if (window.sessionStorage.getItem("avm:ranker") === "1") metrics.rankerVersion = 1;
  } catch { /* storage unavailable */ }
  window.__avmDebug = {
    metrics,
    get searchVersion() { return searchVersion; },
    setRankerVersion(version) {
      metrics.rankerVersion = version === 1 ? 1 : 2;
      try { window.sessionStorage.setItem("avm:ranker", String(metrics.rankerVersion)); } catch { /* ignore */ }
      elementMatchCache = new WeakMap();
      return metrics.rankerVersion;
    }
  };

  function invalidateRecordContext(captureId) {
    if (!captureId) { recordContextCache.clear(); return; }
    const prefix = captureId + "\u0000";
    for (const key of recordContextCache.keys()) {
      if (key.startsWith(prefix)) recordContextCache.delete(key);
    }
  }

  function hashResponseText(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return text.length + ":" + (hash >>> 0).toString(16);
  }

  function ensureSearchIndex() {
    if (!searchIndex || !searchIndex.segments) {
      searchIndex = AVM.createSegmentedIndex(captures);
    }
    searchVersion = searchIndex.version || 0;
    return searchIndex;
  }

  function upsertCaptureSegment(capture) {
    const started = performance.now();
    AVM.upsertSegmentIndex(ensureSearchIndex(), capture);
    metrics.indexMs += Math.round(performance.now() - started);
    searchVersion = searchIndex.version || 0;
    capture.index = {
      valueCount: capture.segment.valueCount,
      leafCount: capture.segment.leafCount,
      truncated: capture.segment.truncated,
      numeric: capture.segment.numeric
    };
  }
  const CAPTURE_DOMAINS_KEY = "avm:captureDomains";
  const CAPTURE_URL_EXCLUSIONS_KEY = "avm:captureUrlExclusions";
  const observedDomains = new Set();
  const observedUrls = new Map();
  const pendingCaptures = [];
  let captureDomains = null;
  let captureUrlExclusions = new Set();
  let captureSettingsReady = false;
  let captureSettingsRevision = 0;

  function getCapture(id) {
    return captureById.get(id) || null;
  }

  function responseCount() {
    let count = 0;
    for (const capture of captures) count += capture.observationCount || 1;
    return count;
  }

  function notifyBadge() {
    try {
      const result = chrome.runtime.sendMessage({ type: "avm:badge", count: responseCount() });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      /* extension context may be invalidated after an update */
    }
  }

  function ingestCapture(raw) {
    if (!raw || typeof raw !== "object") return;
    if (!captureSettingsReady) {
      if (pendingCaptures.length >= MAX_CAPTURES) pendingCaptures.shift();
      pendingCaptures.push(raw);
      return;
    }
    ingestCaptureNow(raw);
  }

  function sameJson(left, right) {
    const pending = [[left, right]];
    while (pending.length) {
      const [a, b] = pending.pop();
      if (a === b) continue;
      if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
      if (Array.isArray(a) !== Array.isArray(b)) return false;
      const keysA = Object.keys(a);
      const keysB = Object.keys(b);
      if (keysA.length !== keysB.length) return false;
      for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
        pending.push([a[key], b[key]]);
      }
    }
    return true;
  }

  function ingestCaptureNow(raw) {
    const url = typeof raw.url === "string" ? raw.url : "";
    if (!/^https?:/i.test(url)) return;
    const responseText = typeof raw.responseText === "string" ? raw.responseText : "";
    if (!responseText) return;

    let json;
    const parseStarted = performance.now();
    try {
      json = JSON.parse(responseText);
    } catch {
      return;
    }
    metrics.parseMs += Math.round(performance.now() - parseStarted);
    metrics.ingests++;
    const responseHash = hashResponseText(responseText);
    if (json === null || typeof json !== "object") return;

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return;
    }
    const domain = parsedUrl.hostname.toLowerCase();
    const pathname = parsedUrl.pathname;
    if (!domain) return;
    observedDomains.add(domain);
    if (!observedUrls.has(domain)) observedUrls.set(domain, new Set());
    observedUrls.get(domain).add(pathname);
    if (!isCaptureAllowed(domain, pathname)) return;

    const method = String(raw.method || "GET").toUpperCase();
    const requestKey = raw.requestIdentityComplete === true
      ? JSON.stringify([method, url, typeof raw.requestBody === "string" ? raw.requestBody : null])
      : null;
    const previous = requestKey ? captureByRequestKey.get(requestKey) : null;
    const requestSequence = Number.isSafeInteger(raw.requestSequence) ? raw.requestSequence : null;
    const time = Number(raw.time) || Date.now();
    let responseChanged = false;

    if (previous) {
      previous.observationCount++;
      const isLatestRequest = requestSequence == null || previous.requestSequence == null || requestSequence >= previous.requestSequence;
      if (isLatestRequest) {
        const unchanged = previous.responseHash != null
          ? previous.responseHash === responseHash
          : sameJson(previous.json, json);
        responseChanged = !unchanged;
        Object.assign(previous, {
          status: Number(raw.status) || 0,
          statusText: typeof raw.statusText === "string" ? raw.statusText : "",
          time,
          durationMs: Number.isFinite(raw.durationMs) ? Math.round(raw.durationMs) : null,
          operationName: typeof raw.operationName === "string" && raw.operationName ? raw.operationName : null,
          requestBody: typeof raw.requestBody === "string" ? raw.requestBody : null,
          requestSequence: requestSequence == null ? previous.requestSequence : requestSequence,
          snapshotObservationCount: unchanged ? previous.snapshotObservationCount + 1 : 1,
          json: unchanged ? previous.json : json,
          responseHash,
          mockMap: raw.mockMap && typeof raw.mockMap === "object" ? raw.mockMap : null
        });
        if (responseChanged) {
          upsertCaptureSegment(previous);
          invalidateRecordContext(previous.id);
        }
        const index = captures.indexOf(previous);
        if (index !== captures.length - 1) {
          captures.splice(index, 1);
          captures.push(previous);
        }
      }
    } else {
      const capture = {
        id: "c" + ++captureSeq,
        requestKey,
        requestSequence,
        observationCount: 1,
        snapshotObservationCount: 1,
        method,
        url,
        domain,
        pathname,
        status: Number(raw.status) || 0,
        statusText: typeof raw.statusText === "string" ? raw.statusText : "",
        time,
        durationMs: Number.isFinite(raw.durationMs) ? Math.round(raw.durationMs) : null,
        operationName: typeof raw.operationName === "string" && raw.operationName ? raw.operationName : null,
        requestBody: typeof raw.requestBody === "string" ? raw.requestBody : null,
        json,
        responseHash,
        mockMap: raw.mockMap && typeof raw.mockMap === "object" ? raw.mockMap : null,
        index: null,
        segment: null
      };
      captures.push(capture);
      captureById.set(capture.id, capture);
      if (requestKey) captureByRequestKey.set(requestKey, capture);

      upsertCaptureSegment(capture);
      while (captures.length > MAX_CAPTURES) {
        const old = captures.shift();
        captureById.delete(old.id);
        if (old.requestKey && captureByRequestKey.get(old.requestKey) === old) {
          captureByRequestKey.delete(old.requestKey);
        }
        if (searchIndex && searchIndex.segments) AVM.removeSegmentIndex(searchIndex, old.id);
        invalidateRecordContext(old.id);
      }
      searchVersion = searchIndex ? searchIndex.version || 0 : searchVersion;
    }

    if (responseChanged && inspectOn) {
      lastDrawerInfo = null;
      if (ui && ui.drawer) ui.drawer.hidden = true;
    }
    notifyBadge();
    if (inspectOn) {
      clearPendingHover();
      if (autoMarksOn) scheduleRescan(180);
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE || data.kind !== "capture") return;
    ingestCapture(data.capture);
  });

  let mockRules = [];

  function normalizeCaptureDomains(value) {
    if (!Array.isArray(value)) return null;
    return new Set(value.filter((domain) => typeof domain === "string" && domain).map((domain) => domain.toLowerCase()));
  }

  function captureUrlKey(domain, pathname) {
    return JSON.stringify([domain, pathname]);
  }

  function normalizeCaptureUrlExclusions(value) {
    return new Set(Array.isArray(value) ? value.filter((key) => typeof key === "string") : []);
  }

  function isCaptureAllowed(domain, pathname) {
    return (!captureDomains || captureDomains.has(domain)) && !captureUrlExclusions.has(captureUrlKey(domain, pathname));
  }

  function pruneFilteredCaptures() {
    let removedPins = false;
    for (const [key, pin] of pins) {
      let allowed = false;
      try {
        const parsed = new URL(pin.url);
        allowed = isCaptureAllowed(parsed.hostname.toLowerCase(), parsed.pathname);
      } catch {
        /* discard pins without a valid source URL while filtering */
      }
      if (!allowed) {
        pins.delete(key);
        removedPins = true;
      }
    }
    if (removedPins) saveSession();

    const retained = captures.filter((capture) => isCaptureAllowed(capture.domain, capture.pathname));
    const removedCaptures = retained.length !== captures.length;
    if (removedCaptures) {
      captures.splice(0, captures.length, ...retained);
      captureById.clear();
      captureByRequestKey.clear();
      for (const capture of captures) {
        captureById.set(capture.id, capture);
        if (capture.requestKey) captureByRequestKey.set(capture.requestKey, capture);
      }
      recordContextCache.clear();
      searchIndex = AVM.createSegmentedIndex(retained);
      searchVersion = searchIndex.version || 0;
    }
    if (!removedCaptures && !removedPins) return;

    elementMatchCache = new WeakMap();
    lastDrawerInfo = null;
    if (inspectOn) {
      if (ui && ui.drawer) ui.drawer.hidden = true;
      invalidateMatches();
    }
    if (removedCaptures) notifyBadge();
    if (removedPins && inspectOn) updateBanner();
  }

  function applyCaptureDomains(value) {
    const next = normalizeCaptureDomains(value);
    const same = captureDomains === null
      ? next === null
      : next !== null && captureDomains.size === next.size && Array.from(captureDomains).every((domain) => next.has(domain));
    if (same) return;
    captureDomains = next;
    pruneFilteredCaptures();
  }

  function applyCaptureUrlExclusions(value) {
    const next = normalizeCaptureUrlExclusions(value);
    if (captureUrlExclusions.size === next.size && Array.from(captureUrlExclusions).every((key) => next.has(key))) return;
    captureUrlExclusions = next;
    pruneFilteredCaptures();
  }

  function loadCaptureSettings() {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      const domainsChanged = Object.prototype.hasOwnProperty.call(changes, CAPTURE_DOMAINS_KEY);
      const urlsChanged = Object.prototype.hasOwnProperty.call(changes, CAPTURE_URL_EXCLUSIONS_KEY);
      if (!domainsChanged && !urlsChanged) return;
      captureSettingsRevision++;
      if (domainsChanged) applyCaptureDomains(changes[CAPTURE_DOMAINS_KEY].newValue);
      if (urlsChanged) applyCaptureUrlExclusions(changes[CAPTURE_URL_EXCLUSIONS_KEY].newValue);
    });

    const revision = captureSettingsRevision;
    chrome.storage.local.get([CAPTURE_DOMAINS_KEY, CAPTURE_URL_EXCLUSIONS_KEY], (items) => {
      if (captureSettingsRevision === revision && !chrome.runtime.lastError) {
        captureDomains = normalizeCaptureDomains(items[CAPTURE_DOMAINS_KEY]);
        captureUrlExclusions = normalizeCaptureUrlExclusions(items[CAPTURE_URL_EXCLUSIONS_KEY]);
      }
      captureSettingsReady = true;
      for (const raw of pendingCaptures.splice(0)) ingestCaptureNow(raw);
    });
  }
  let pins = new Map();
  let lastDrawerInfo = null;
  let ruleRequestSeq = 0;
  let bulkMockInProgress = false;

  const SESSION_RULES = "avm:mockRules";
  const SESSION_PINS = "avm:pins";

  function loadSession() {
    try {
      const savedRules = JSON.parse(sessionStorage.getItem(SESSION_RULES) || "[]");
      if (Array.isArray(savedRules)) {
        mockRules = savedRules.filter((r) => r && typeof r.url === "string" && typeof r.path === "string");
      }
      const savedPins = JSON.parse(sessionStorage.getItem(SESSION_PINS) || "[]");
      if (Array.isArray(savedPins)) {
        pins = new Map(savedPins.filter((p) => p && typeof p.key === "string").map((p) => [p.key, p]));
      }
    } catch {
      /* ignore corrupt session data */
    }

  }

  function saveSession() {
    try {
      sessionStorage.setItem(SESSION_RULES, JSON.stringify(mockRules));
      sessionStorage.setItem(SESSION_PINS, JSON.stringify(Array.from(pins.values())));
    } catch {
      /* storage unavailable */
    }
  }

  function postMockRules() {
    try {
      window.postMessage({ source: SOURCE, kind: "mockRules", rules: mockRules }, "*");
    } catch {
      /* never break the page */
    }
  }

  function invalidateMatches() {
    elementMatchCache = new WeakMap();
    clearPendingHover();
    if (inspectOn) {
      if (autoMarksOn) scanPage();
      else clearMarks();
    }
  }

  function collectExistingNumbers() {
    const numbers = [];
    const seen = new Set();
    for (let i = captures.length - 1; i >= 0 && numbers.length < 6000; i--) {
      if (!captures[i].segment) upsertCaptureSegment(captures[i]);
      for (const key of captures[i].segment.numeric.keys()) {
        const num = Number(key);
        if (Number.isFinite(num) && !seen.has(num)) {
          seen.add(num);
          numbers.push(num);
          if (numbers.length >= 6000) break;
        }
      }
    }
    return numbers;
  }

  function addMockRule(spec) {
    return new Promise((resolve) => {
      const requestId = ++ruleRequestSeq;
      const finish = (result) => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve(result);
      };
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.source !== SOURCE || data.kind !== "mockRuleResult" || data.requestId !== requestId) return;
        if (data.ok && Array.isArray(data.rules)) {
          mockRules = data.rules;
          saveSession();
        }
        finish({ ok: !!data.ok, reason: data.reason || null, rule: data.rule || null, rules: mockRules });
      };
      const timer = setTimeout(() => {
        finish({ ok: false, reason: "Page interceptor did not respond." });
      }, 4000);
      window.addEventListener("message", onMessage);
      try {
        window.postMessage(
          {
            source: SOURCE,
            kind: "createMockRule",
            spec: Object.assign({}, spec, { existingNumbers: collectExistingNumbers() }),
            requestId
          },
          "*"
        );
      } catch {
        finish({ ok: false, reason: "Could not reach the page interceptor." });
      }
    });
  }


  function mockSpecForMatch(match, capture) {
    if (!match || !capture) return null;
    const original = AVM.originalValueForMatch(match, capture.json, capture.mockMap);
    if (typeof original !== "string" && !(typeof original === "number" && Number.isFinite(original))) return null;
    return { url: capture.url, path: match.path, value: original };
  }

  function hasMockRule(spec) {
    return mockRules.some((rule) => rule.url === spec.url && rule.path === spec.path && rule.value === spec.value);
  }

  async function mockListedCandidates(matches) {
    const result = { added: 0, skipped: 0, failed: 0 };
    const seen = new Set();
    for (const match of matches) {
      const spec = mockSpecForMatch(match, getCapture(match.captureId));
      if (!spec) {
        result.skipped++;
        continue;
      }
      const key = JSON.stringify([spec.url, spec.path, typeof spec.value, spec.value]);
      if (seen.has(key) || hasMockRule(spec)) {
        result.skipped++;
        continue;
      }
      seen.add(key);
      const created = await addMockRule(spec);
      if (created.ok) result.added++;
      else if (/Identifier-like|Only string and finite number|must stay unchanged/.test(created.reason || "")) result.skipped++;
      else result.failed++;
    }
    return result;
  }

  function clearScoped() {
    mockRules = [];

    pins = new Map();
    saveSession();
    postMockRules();
    invalidateMatches();
    if (ui) ui.drawer.hidden = true;
    updateBanner();
    return buildState();
  }

  function hashKey(text, context) {
    const primary = AVM.normalizeText(text).toLowerCase().slice(0, 600);
    const input = primary + "\u0000" + String(context || "").slice(0, 320);
    let hash = 2166136261;
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function formatOriginalValue(match, capture) {
    const map = capture && capture.mockMap;
    if (!map || !Object.prototype.hasOwnProperty.call(map, match.path)) return "";
    const original = map[match.path];
    return " · original " + (typeof original === "number" ? String(original) : '"' + truncate(String(original), 60) + '"');
  }


  function getSearchIndex() {
    return ensureSearchIndex();
  }

  // ---------------------------------------------------------------------------
  // State + UI references
  // ---------------------------------------------------------------------------

  let inspectOn = false;
  let manualTextSelectOn = false;
  let selectionDragOn = false;
  let selectionRaf = 0;
  let autoMarksOn = false;
  let marks = [];
  let observer = null;
  let rescanTimer = 0;
  let dirtyTimer = 0;
  let scanTimer = 0;
  let scanGeneration = 0;
  let scanInFlight = false;
  let registeredElements = new Set();
  let pendingDirtyElements = new Set();
  let layoutRaf = 0;
  let host = null;
  let shadow = null;
  let ui = null;
  let hoverRaf = 0;
  let pendingPointer = null;
  let drawerDrag = null;
  let drawerResize = null;
  let bannerDrag = null;
  let lifecycle = [];

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function resolvePinnedMatch(pin, contextText, visibleText) {
    const matchesIdentity = (capture) => {
      if (!capture || capture.url !== pin.url) return false;
      const value = AVM.getByPath(capture.json, pin.path);
      return value != null && typeof value !== "object" && String(value) === String(pin.value);
    };
    const primary = getCapture(pin.captureId);
    const capture = (primary && matchesIdentity(primary) ? primary : null) || captures.find(matchesIdentity);
    if (!capture) return null;
    const hit = AVM.findMatches(String(pin.value), capture.segment || AVM.buildSegmentIndex(capture), {
      mode: "inspect",
      maxResults: 100
    }).find((m) => m.path === pin.path);
    if (!hit) return null;
    const ranked = AVM.rankMatches([hit], { pageUrl: location.href, contextText, visibleText, rankerVersion: metrics.rankerVersion });
    attachRecordContext(ranked);
    ranked[0].pageText = visibleText;
    ranked[0].pinned = true;
    return ranked[0];
  }

  // Pins are created from a full inspected text (e.g. select-text "Maya Chen") but
  // later hover/click inspection may only produce a token ("Maya"). Fall back to a
  // same-context pin whose stored text/value matches this token, not just the exact key.
  function findPin(pinKey, text, contextText) {
    const exact = pins.get(pinKey);
    if (exact) return exact;
    const wanted = AVM.normalizeText(text).toLowerCase();
    if (!wanted) return null;
    for (const pin of pins.values()) {
      if (!pin || pin.contextText !== contextText) continue;
      const pinnedText = AVM.normalizeText(pin.text || "").toLowerCase();
      if (pinnedText && (pinnedText === wanted || pinnedText.startsWith(wanted + " ") || wanted.startsWith(pinnedText + " "))) return pin;
      const pinnedValue = AVM.normalizeText(pin.value == null ? "" : pin.value).toLowerCase();
      if (pinnedValue && pinnedValue === wanted) return pin;
    }
    return null;
  }

  function savePin(pinKey, pin) {
    pins.set(pinKey, pin);
    saveSession();
    invalidateMatches();
    updateBanner();
  }

  function removePin(pinKey) {
    pins.delete(pinKey);
    saveSession();
    invalidateMatches();
    updateBanner();
  }

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function truncate(text, length) {
    const value = String(text == null ? "" : text);
    return value.length > length ? value.slice(0, length - 1) + "…" : value;
  }

  function formatClock(time) {
    try {
      return new Date(time).toLocaleTimeString([], { hour12: false });
    } catch {
      return "";
    }
  }

  function displayUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.pathname + parsed.search;
    } catch {
      return url;
    }
  }

  function colorForCapture(captureId) {
    const num = parseInt(String(captureId).replace(/^c/, ""), 10);
    return PALETTE[(Number.isFinite(num) ? num : 0) % PALETTE.length];
  }


  function matchTypeLabel(match) {
    const info = MATCH_TYPE_INFO[match.matchType];
    const label = info ? info.label : String(match.matchType || "unknown match");
    return match.caseInsensitive ? label + " (case-insensitive)" : label;
  }

  function formatValueDisplay(match) {
    if (match.valueType === "number") return String(match.value);
    return '"' + truncate(String(match.value), 120) + '"';
  }

  function isBetterMatch(a, b) {
    if (!b) return true;
    if (a.score !== b.score) return a.score > b.score;
    if (a.tier !== b.tier) return a.tier < b.tier;
    const aLen = String(a.value).length;
    const bLen = String(b.value).length;
    if (aLen !== bLen) return aLen > bLen;
    if (a.matchedText.length !== b.matchedText.length) {
      return a.matchedText.length > b.matchedText.length;
    }
    return (a.time || 0) > (b.time || 0);
  }

  function isVisibleElement(el) {
    if (!el || !el.isConnected) return false;
    let usedCheckVisibility = false;
    try {
      if (typeof el.checkVisibility === "function") {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        usedCheckVisibility = true;
      }
    } catch {
      /* fall through to computed-style check */
    }
    if (!usedCheckVisibility) {
      const visibility = getComputedStyle(el).visibility;
      if (visibility === "hidden" || visibility === "collapse") return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM UI
  // ---------------------------------------------------------------------------

  const STYLE = `
:host {
  --bg: #ffffff;
  --fg: #0f172a;
  --muted: #64748b;
  --border: #e2e8f0;
  --surface: #f8fafc;
  --accent: #2563eb;
  --ok: #059669;
  --err: #dc2626;
  --shadow: 0 16px 40px rgba(15, 23, 42, 0.2), 0 2px 6px rgba(15, 23, 42, 0.08);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :host {
    --bg: #0b1220;
    --fg: #e2e8f0;
    --muted: #94a3b8;
    --border: #1e293b;
    --surface: #111b2e;
    --accent: #60a5fa;
    --ok: #34d399;
    --err: #f87171;
    --shadow: 0 20px 50px rgba(0, 0, 0, 0.55), 0 2px 8px rgba(0, 0, 0, 0.35);
  }
}
[hidden] { display: none !important; }
.layer, .banner, .drawer, .tooltip {
  font-family: var(--sans);
  font-size: 13px;
  line-height: 1.45;
  color: var(--fg);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
button { font: inherit; color: inherit; cursor: pointer; }
code, pre { font-family: var(--mono); }
.layer { position: fixed; inset: 0; pointer-events: none; z-index: 0; }
.mark {
  position: fixed; top: 0; left: 0; display: none;
  border: 1.5px solid var(--c); border-radius: 4px;
  background: color-mix(in srgb, var(--c) 8%, transparent);
  pointer-events: none;
}
.badge {
  position: fixed; top: 0; left: 0; display: none;
  transform: translateX(-100%); max-width: 150px; padding: 1px 6px;
  border-radius: 999px; background: var(--c); color: #fff;
  font: 600 10px/1.5 var(--sans); white-space: nowrap; overflow: hidden;
  text-overflow: ellipsis; pointer-events: none;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28);
}
.hoverbox {
  position: fixed; top: 0; left: 0; display: none;
  border: 2px solid var(--c, var(--accent)); border-radius: 4px;
  background: transparent; pointer-events: none;
}
.hoverbox.marked { background: color-mix(in srgb, var(--c) 10%, transparent); }
.tooltip {
  position: fixed; top: 0; left: 0; display: none;
  max-width: 340px; min-width: 210px; padding: 8px 10px;
  background: var(--bg); border: 1px solid var(--border); border-radius: 10px;
  box-shadow: var(--shadow); pointer-events: none;
}
.tt-head { display: flex; align-items: center; gap: 6px; }
.dot { width: 8px; height: 8px; border-radius: 999px; background: var(--c); flex: none; }
.tt-method, .method {
  font: 700 10px/1.5 var(--mono); padding: 0 5px; border-radius: 4px;
  background: var(--surface); border: 1px solid var(--border);
  color: var(--muted); letter-spacing: .02em; flex: none;
}
.method-get { color: #2563eb; }
.method-post { color: #059669; }
.method-put, .method-patch { color: #b45309; }
.method-delete { color: #dc2626; }
.tt-url {
  flex: 1; min-width: 0; font: 12px/1.4 var(--mono); color: var(--fg);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.tt-status { font: 700 11px/1.5 var(--mono); flex: none; }
.tt-status.ok, .m-status.ok { color: var(--ok); }
.tt-status.err, .m-status.err { color: var(--err); }
.tt-path {
  display: block; margin-top: 6px; font: 11px/1.45 var(--mono);
  color: var(--accent); word-break: break-all;
}
.tt-value {
  margin-top: 2px; font: 12px/1.45 var(--mono); color: var(--fg);
  word-break: break-all;
}
.tt-matched-text { margin-top: 4px; color: var(--fg); font-size: 11px; word-break: break-word; }
.tt-match { margin-top: 5px; color: var(--accent); font-size: 11px; word-break: break-word; }
.tt-score { margin-top: 4px; color: var(--muted); font: 600 10px/1.4 var(--mono); }
.tt-hint { margin-top: 5px; font-size: 11px; color: var(--muted); }
.banner {
  position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
  display: flex; align-items: center; gap: 8px;
  padding: 5px 6px 5px 12px; background: var(--bg);
  border: 1px solid var(--border); border-radius: 999px;
  box-shadow: var(--shadow); pointer-events: auto; white-space: nowrap; z-index: 4;
}
.banner-dot {
  width: 8px; height: 8px; border-radius: 999px; background: var(--ok);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 22%, transparent);
  animation: avm-pulse 1.6s ease-in-out infinite; flex: none;
}
.banner-grip {
  flex: none; color: var(--muted); font-size: 15px; line-height: 1;
  cursor: grab; user-select: none; touch-action: none;
}
.banner.dragging .banner-grip { cursor: grabbing; }
@keyframes avm-pulse { 50% { opacity: 0.4; } }
.banner-text { font-size: 12px; color: var(--fg); }
.banner-text-select {
  border: 1px solid var(--border); background: var(--surface); padding: 3px 9px;
  border-radius: 999px; font-size: 11px; font-weight: 600;
}
.banner-text-select[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.banner-text-select:hover, .banner-marks:hover { background: var(--border); }
.banner-marks {
  border: 1px solid var(--border); background: var(--surface); padding: 3px 9px;
  border-radius: 999px; font-size: 11px; font-weight: 600;
}
.banner-marks[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.banner-stop {
  border: 0; background: var(--surface); padding: 3px 9px; border-radius: 999px;
  font-size: 11px; font-weight: 600; display: inline-flex; align-items: center; gap: 5px;
}
.banner-stop:hover { background: var(--border); }
.banner-stop kbd {
  font: 600 10px/1 var(--mono); padding: 2px 4px; border-radius: 3px;
  border: 1px solid var(--border); background: var(--bg); color: var(--muted);
}
.banner button:focus-visible, .d-close:focus-visible, .d-stop:focus-visible, .copy-btn:focus-visible {
  outline: 2px solid var(--accent); outline-offset: 2px;
}
@media (max-width: 640px) {
  .banner {
    left: 8px; right: 8px; bottom: 8px; transform: none;
    max-width: none; flex-wrap: wrap; justify-content: center;
    padding: 8px; border-radius: 14px; white-space: normal;
  }
  .banner-text { flex: 1 1 calc(100% - 32px); }
}
@media (prefers-reduced-motion: reduce) {
  .banner-dot { animation: none; }
}
.drawer {
  position: fixed; top: 12px; right: 12px; width: 390px;
  height: min(760px, calc(100vh - 24px));
  min-width: min(280px, calc(100vw - 24px));
  min-height: min(220px, calc(100vh - 16px));
  max-width: calc(100vw - 24px); max-height: calc(100vh - 16px);
  display: flex; flex-direction: column;
  background: var(--bg); border: 1px solid var(--border); border-radius: 14px;
  box-shadow: var(--shadow); pointer-events: auto; z-index: 3; overflow: hidden;
}
.d-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 11px 10px 11px 16px; border-bottom: 1px solid var(--border); flex: none;
}
.d-drag-handle {
  display: flex; align-items: center; gap: 9px; flex: 1; min-width: 0;
  cursor: grab; user-select: none; touch-action: none;
}
.drawer.dragging .d-drag-handle { cursor: grabbing; }
.d-drag-hint { color: var(--muted); font-size: 10px; white-space: nowrap; }
.d-logo {
  width: 22px; height: 22px; border-radius: 7px; background: #2563eb; color: #fff;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 13px; font-weight: 700; flex: none;
}
.d-title { font-size: 13px; font-weight: 700; letter-spacing: .01em; }
.d-close {
  width: 26px; height: 26px; border: 0; border-radius: 8px; background: transparent;
  color: var(--muted); font-size: 18px; line-height: 1; touch-action: manipulation;
  display: inline-flex; align-items: center; justify-content: center;
}
.d-close:hover { background: var(--surface); color: var(--fg); }
.d-resize-handle {
  position: absolute; right: 2px; bottom: 2px; width: 18px; height: 18px;
  padding: 0; border: 0; border-radius: 4px; background: transparent;
  cursor: nwse-resize; touch-action: none; z-index: 4;
}
.d-resize-handle::after {
  content: ""; position: absolute; right: 4px; bottom: 4px; width: 8px; height: 8px;
  border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted);
}
.d-resize-handle:hover::after, .d-resize-handle:focus-visible::after { border-color: var(--accent); }
.d-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px 16px; }
.d-clicked {
  padding: 10px 12px; background: var(--surface);
  border: 1px solid var(--border); border-radius: 10px;
}
.d-label {
  font-size: 10px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .08em; color: var(--muted);
}
.d-clicked-text { margin-top: 2px; font-size: 14px; font-weight: 600; word-break: break-word; }
.d-section { margin-top: 14px; }
.d-section-title {
  font-size: 11px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .07em; color: var(--muted); margin-bottom: 8px;
}
.d-matches { display: flex; flex-direction: column; gap: 8px; }
.m-card {
  border: 1px solid var(--border); border-left: 3px solid var(--c);
  border-radius: 10px; padding: 10px 12px; background: var(--bg);
}
.m-head { display: flex; align-items: center; gap: 6px; }
.m-url {
  flex: 1; min-width: 0; font: 12px/1.4 var(--mono);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.m-status { font: 700 11px/1.5 var(--mono); flex: none; }
.m-op { margin-top: 4px; font-size: 11px; color: var(--muted); }
.m-path-row { margin-top: 8px; }
.m-path {
  display: block; font: 11.5px/1.5 var(--mono); color: var(--accent);
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 6px; padding: 4px 7px; word-break: break-all;
}
.m-value {
  margin-top: 6px; display: flex; gap: 6px; align-items: baseline;
  font: 12px/1.45 var(--mono);
}
.m-eq { color: var(--muted); flex: none; }
.m-val { word-break: break-all; color: var(--fg); }
.m-meta { margin-top: 6px; font-size: 11px; color: var(--muted); word-break: break-word; }
.m-source-variants {
  margin-top: 8px; padding: 7px 8px; background: var(--surface);
  border: 1px solid var(--border); border-radius: 7px;
}
.m-source-variants summary { color: var(--muted); font-size: 10px; cursor: pointer; }
.m-source-variant-list { display: grid; gap: 3px; margin-top: 5px; }
.m-source-variant { font: 11px/1.45 var(--mono); color: var(--fg); word-break: break-word; }
.m-score { margin-top: 8px; display: flex; align-items: baseline; gap: 6px; }
.m-score-label { color: var(--muted); font-size: 10px; }
.m-score-value { margin-left: auto; color: var(--accent); font: 700 12px/1.4 var(--mono); }
.m-score-signals { margin-top: 3px; color: var(--muted); font-size: 10px; word-break: break-word; }
.m-candidate {
  margin-bottom: 5px; font-size: 10px; font-weight: 700; color: var(--muted);
  letter-spacing: .04em; text-transform: uppercase;
}
.m-match { margin-top: 8px; display: flex; align-items: flex-start; gap: 7px; }
.m-reason {
  flex: none; padding: 2px 6px; border-radius: 999px;
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--accent); font-size: 10px; font-weight: 700;
}
.m-explanation { padding-top: 2px; color: var(--muted); font-size: 11px; }
.m-evidence {
  display: grid; gap: 7px; margin-top: 8px; padding: 8px;
  background: var(--surface); border: 1px solid var(--border); border-radius: 7px;
}
.m-evidence-item { display: grid; gap: 2px; min-width: 0; }
.m-field-label {
  color: var(--muted); font-size: 9px; font-weight: 700;
  letter-spacing: .06em; text-transform: uppercase;
}
.m-evidence-text { font: 11px/1.45 var(--mono); color: var(--fg); word-break: break-word; }
.m-record {
  margin-top: 8px; padding: 8px;
  background: var(--surface); border: 1px solid var(--border); border-radius: 7px;
}
.m-record-list { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 4px; }
.m-record-item { display: inline-flex; gap: 4px; min-width: 0; font: 11px/1.45 var(--mono); }
.m-record-key { color: var(--muted); }
.m-record-eq { color: var(--muted); }
.m-record-value { color: var(--fg); word-break: break-word; }
.tt-record { margin-top: 4px; color: var(--muted); font-size: 10px; line-height: 1.4; word-break: break-word; }
.d-rank-hint { margin: -4px 0 8px; color: var(--muted); font-size: 11px; }
.bulk-mock-controls {
  display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
  max-width: 100%; margin: 8px 0 12px;
}
.bulk-mock-controls .copy-btn { max-width: 100%; white-space: normal; text-align: left; }
.bulk-mock-btn, .bulk-mock-reload { border-color: var(--accent); color: var(--accent); }
.bulk-mock-result {
  width: 100%; margin: 0; padding: 7px 9px; border: 1px solid var(--border);
  border-radius: 6px; background: var(--surface); color: var(--muted);
  font-size: 11px; line-height: 1.45; overflow-wrap: anywhere;
}
.copy-btn:disabled { opacity: .55; cursor: default; }
.m-actions { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px; }
.copy-btn {
  border: 1px solid var(--border); background: var(--surface); border-radius: 6px;
  padding: 3px 8px; font-size: 11px; font-weight: 600; color: var(--fg);
}
.copy-btn:hover { border-color: var(--accent); color: var(--accent); }
.copy-btn.copied { color: var(--ok); border-color: var(--ok); }
.m-resp { margin-top: 8px; }
.m-resp summary {
  font-size: 11px; font-weight: 600; color: var(--muted);
  cursor: pointer; user-select: none;
}
.m-resp summary:hover { color: var(--accent); }
.m-json {
  margin: 6px 0 0; padding: 8px; max-height: 220px; overflow: auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 6px;
  font: 10.5px/1.5 var(--mono); white-space: pre; color: var(--fg);
}
.d-empty {
  margin-top: 14px; padding: 14px; border: 1px dashed var(--border);
  border-radius: 10px; background: var(--surface);
}
.d-empty-title { font-weight: 600; font-size: 13px; }
.d-empty-hint { margin-top: 4px; font-size: 12px; color: var(--muted); }
.d-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 30px 10px 16px; border-top: 1px solid var(--border); flex: none;
}
.d-stop {
  border: 0; border-radius: 8px; padding: 6px 12px;
  background: #2563eb; color: #fff; font-size: 12px; font-weight: 600;
}
.d-stop:hover { filter: brightness(1.08); }
.d-foot-hint {
  font: 600 10px/1.5 var(--mono); color: var(--muted);
  border: 1px solid var(--border); border-radius: 4px; padding: 1px 5px;
}
`;

  function ensureUi() {
    if (host) return;

    host = document.createElement("div");
    host.id = "avm-host";
    host.setAttribute("data-avm-root", "");
    host.style.cssText = [
      "position: fixed !important",
      "top: 0 !important",
      "left: 0 !important",
      "width: 0 !important",
      "height: 0 !important",
      "margin: 0 !important",
      "padding: 0 !important",
      "border: 0 !important",
      "background: none !important",
      "display: block !important",
      "visibility: visible !important",
      "opacity: 1 !important",
      "pointer-events: none !important",
      "z-index: 2147483646 !important",
      "transform: none !important",
      "overflow: visible !important",
      "contain: none !important",
      "filter: none !important"
    ].join("; ");

    shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    shadow.appendChild(style);

    const layer = h("div", "layer");
    const hoverBox = h("div", "hoverbox");
    const tooltip = h("div", "tooltip");
    const ttHead = h("div", "tt-head");
    const ttDot = h("span", "dot");
    const ttMethod = h("span", "tt-method");
    const ttUrl = h("span", "tt-url");
    const ttStatus = h("span", "tt-status");
    ttHead.append(ttDot, ttMethod, ttUrl, ttStatus);
    const ttPath = h("code", "tt-path");
    const ttValue = h("div", "tt-value");
    const ttMatchedText = h("div", "tt-matched-text");
    const ttMatch = h("div", "tt-match");
    const ttRecord = h("div", "tt-record");
    const ttScore = h("div", "tt-score");
    const ttHint = h("div", "tt-hint", "Click for details");
    tooltip.append(ttHead, ttPath, ttValue, ttMatchedText, ttMatch, ttRecord, ttScore, ttHint);
    layer.append(hoverBox, tooltip);

    const banner = h("div", "banner");
    const bannerDot = h("span", "banner-dot");
    const bannerGrip = h("span", "banner-grip", "⋮");
    bannerGrip.title = "Drag to move the Select toolbar";
    bannerGrip.addEventListener("pointerdown", beginBannerDrag);
    bannerGrip.addEventListener("pointermove", moveBanner);
    bannerGrip.addEventListener("pointerup", endBannerDrag);
    bannerGrip.addEventListener("pointercancel", endBannerDrag);
    const bannerText = h("span", "banner-text", "Select mode · hover a match, then click to inspect");
    const bannerTextSelect = h("button", "banner-text-select", "Select text");
    bannerTextSelect.type = "button";
    bannerTextSelect.setAttribute("aria-pressed", "false");
    bannerTextSelect.addEventListener("click", toggleManualTextSelect);
    const bannerMarks = h("button", "banner-marks", "Auto marks: Off");
    bannerMarks.type = "button";
    bannerMarks.title = "Toggle page-wide match outlines";
    bannerMarks.setAttribute("aria-pressed", "false");
    bannerMarks.addEventListener("click", toggleAutoMarks);
    const bannerMock = h("button", "banner-marks banner-mock", "Rules: 0 · Pins: 0");
    bannerMock.type = "button";
    bannerMock.title = "Scoped mock rules and pinned sources; click to clear them";
    bannerMock.addEventListener("click", clearScoped);
    const bannerStop = h("button", "banner-stop");
    bannerStop.type = "button";
    bannerStop.append(document.createTextNode("Stop"), h("kbd", null, "Esc"));
    bannerStop.addEventListener("click", disableInspect);
    banner.append(bannerDot, bannerGrip, bannerText, bannerTextSelect, bannerMarks, bannerMock, bannerStop);

    const drawer = h("aside", "drawer");
    drawer.hidden = true;

    shadow.append(layer, banner, drawer);
    (document.documentElement || document.body).appendChild(host);

    ui = {
      layer,
      hoverBox,
      tooltip,
      ttDot,
      ttMethod,
      ttUrl,
      ttStatus,
      ttPath,
      ttValue,
      ttMatchedText,
      ttMatch,
      ttRecord,
      ttScore,
      banner,
      bannerText,
      bannerTextSelect,
      bannerMarks,
      bannerMock,
      drawer
    };
    updateBanner();
  }

  function toggleManualTextSelect() {
    manualTextSelectOn = !manualTextSelectOn;
    selectionDragOn = false;
    if (selectionRaf) {
      cancelAnimationFrame(selectionRaf);
      selectionRaf = 0;
    }
    if (manualTextSelectOn) clearPendingHover();
    updateBanner();
  }
  function toggleAutoMarks() {
    if (!inspectOn || !ui) return;
    autoMarksOn = !autoMarksOn;
    if (autoMarksOn) {
      startMarkObserver();
      scanPage();
    } else {
      // Keep the observer: it also invalidates the hover context cache while inspecting.
      if (dirtyTimer) { clearTimeout(dirtyTimer); dirtyTimer = 0; }
      pendingDirtyElements.clear();
      clearMarks();
    }
    updateBanner();
  }

  function clearMarks() {
    scanGeneration++;
    scanInFlight = false;
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = 0; }
    for (const mark of marks) {
      mark.box.remove();
      mark.badge.remove();
    }
    marks = [];
    if (ui) hideHover();
  }

  function pathLabel(path) {
    if (!path) return "value";
    const parts = String(path).split(".");
    const label = (parts[parts.length - 1] || "value").split("[")[0] || "value";
    return truncate(label, 20);
  }

  function createMark(el, match) {
    const color = colorForCapture(match.captureId);
    const box = h("div", "mark");
    const badge = h("div", "badge", pathLabel(match.path));
    box.style.setProperty("--c", color);
    badge.style.setProperty("--c", color);
    ui.layer.insertBefore(box, ui.hoverBox);
    ui.layer.insertBefore(badge, ui.hoverBox);
    const mark = { el, match, box, badge, color };
    marks.push(mark);
    layoutMark(mark);
  }

  function layoutMark(mark) {
    if (!isVisibleElement(mark.el)) {
      mark.box.style.display = "none";
      mark.badge.style.display = "none";
      return;
    }
    const rect = mark.el.getBoundingClientRect();
    mark.box.style.display = "block";
    mark.box.style.transform = "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px)";
    mark.box.style.width = Math.round(rect.width) + "px";
    mark.box.style.height = Math.round(rect.height) + "px";
    mark.badge.style.display = "block";
    mark.badge.style.transform = "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px) translateX(-100%)";
  }

  function layoutMarks() {
    for (const mark of marks) layoutMark(mark);
  }

  function scheduleLayout() {
    if (!autoMarksOn || layoutRaf) return;
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = 0;
      layoutMarks();
    });
  }

  function isSkippedTree(el) {
    for (let current = el; current && current !== document.documentElement; current = current.parentElement) {
      if (SKIP_TAGS.has(current.tagName) || current.isContentEditable || (host && current === host)) return true;
    }
    return false;
  }

  function runScanItems(items, generation, bestByElement, finish) {
    let index = 0;
    scanInFlight = true;
    const lastIndexByEl = new Map();
    for (let i = 0; i < items.length; i++) lastIndexByEl.set(items[i].el, i);
    const createCompleted = (el) => {
      if (marks.length >= MAX_MARKS) return;
      const match = bestByElement.get(el);
      if (!match) return;
      bestByElement.delete(el);
      if (marks.some((mark) => mark.el === el)) return;
      createMark(el, match);
    };
    const finishScan = () => {
      scanInFlight = false;
      finish(bestByElement);
      if (pendingDirtyElements.size && inspectOn && autoMarksOn && !dirtyTimer) scheduleDirtyRescan();
    };
    const step = () => {
      if (generation !== scanGeneration || !inspectOn || !autoMarksOn) { scanInFlight = false; return; }
      const deadline = performance.now() + 10;
      while (index < items.length && performance.now() < deadline) {
        const itemIndex = index;
        const item = items[index++];
        const match = findMatchesForElement(item.el, item.text, "annotate").matches[0];
        if (match) {
          const previous = bestByElement.get(item.el);
          if (!previous || isBetterMatch(match, previous)) bestByElement.set(item.el, match);
        }
        if (lastIndexByEl.get(item.el) === itemIndex) createCompleted(item.el);
      }
      if (index < items.length) { scanTimer = setTimeout(step, 0); return; }
      finishScan();
    };
    step();
  }

  function createMarksFromBest(bestByElement) {
    for (const [el, match] of bestByElement) {
      if (marks.length >= MAX_MARKS) break;
      if (marks.some((mark) => mark.el === el)) continue;
      createMark(el, match);
    }
  }

  function scanPage() {
    if (!inspectOn || !ui || !autoMarksOn) return;
    clearMarks();
    if (!captures.length) return;
    metrics.scans++;

    const generation = ++scanGeneration;
    scanInFlight = true;
    const root = document.body || document.documentElement;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const visibilityCache = new WeakMap();
    const isVisible = (el) => {
      if (!visibilityCache.has(el)) visibilityCache.set(el, isVisibleElement(el));
      return visibilityCache.get(el);
    };
    const items = [];
    registeredElements = new Set();
    let visited = 0;
    let candidates = 0;
    let phase = "text";
    let fields = null;
    let fieldIndex = 0;
    const collectStep = () => {
      if (generation !== scanGeneration) return;
      if (!inspectOn || !autoMarksOn) { scanInFlight = false; return; }
      const deadline = performance.now() + 10;
      while (performance.now() < deadline) {
        if (phase === "text") {
          if (visited >= MAX_VISITED_TEXT_NODES || candidates >= MAX_CANDIDATES) { phase = "fields"; continue; }
          const node = walker.nextNode();
          if (!node) { phase = "fields"; continue; }
          visited++;
          const el = node.parentElement;
          if (!el || isSkippedTree(el) || !isVisible(el)) continue;
          const text = AVM.normalizeText(node.nodeValue);
          if (!text || text.length > 400) continue;
          candidates++;
          items.push({ el, text });
          if (registeredElements.size < 6000) registeredElements.add(el);
          continue;
        }
        if (!fields) fields = document.querySelectorAll("input, textarea, select");
        if (fieldIndex >= fields.length || fieldIndex >= MAX_FIELDS) {
          runScanItems(items, generation, new Map(), createMarksFromBest);
          return;
        }
        const field = fields[fieldIndex++];
        if (isSkippedTree(field.parentElement) || !isVisible(field)) continue;
        if (registeredElements.size < 6000) registeredElements.add(field);
        for (const value of collectElementTexts(field)) items.push({ el: field, text: value });
      }
      scanTimer = setTimeout(collectStep, 0);
    };
    collectStep();
  }

  function addSubtreeElements(rootEl, dirty, expandRow) {
    if (!rootEl || rootEl.nodeType !== 1) {
      const parent = rootEl && rootEl.parentElement;
      if (parent && !(host && (parent === host || host.contains(parent)))) dirty.add(parent);
      return;
    }
    if (host && (rootEl === host || host.contains(rootEl))) return;
    dirty.add(rootEl);
    if (rootEl.querySelectorAll && typeof document.createTreeWalker === "function") {
      const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
      let visited = 0;
      let node;
      while ((node = walker.nextNode()) && visited++ < 500) {
        if (node.parentElement) dirty.add(node.parentElement);
      }
      for (const field of rootEl.querySelectorAll("input, textarea, select")) dirty.add(field);
    }
    if (expandRow && rootEl.closest) {
      const row = rootEl.closest("tr, [role='row']");
      if (row && row !== rootEl) addSubtreeElements(row, dirty, false);
    }
  }

  function collectDirtyItems(dirtyEls) {
    const items = [];
    const seen = new Set();
    const push = (el, text) => {
      if (!el || !text || items.length >= 5000) return;
      if (!seen.has(el)) { seen.add(el); elementMatchCache.delete(el); contextCache.delete(el); }
      items.push({ el, text });
    };
    for (const el of dirtyEls) {
      if (items.length >= 5000) break;
      if (!el || el.nodeType !== 1 || !el.isConnected) continue;
      if (el.matches && el.matches("input, textarea, select")) {
        for (const value of collectElementTexts(el)) push(el, value);
        continue;
      }
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node;
      let count = 0;
      while ((node = walker.nextNode()) && count++ < 120) {
        const text = AVM.normalizeText(node.nodeValue);
        if (text && text.length <= 400 && node.parentElement) push(node.parentElement, text);
      }
      if (el.querySelectorAll) {
        for (const field of el.querySelectorAll("input, textarea, select")) {
          for (const value of collectElementTexts(field)) push(field, value);
        }
      }
    }
    return items;
  }

  function rescanDirtyElements() {
    if (!inspectOn || !autoMarksOn) { pendingDirtyElements.clear(); return; }
    if (!pendingDirtyElements.size || !captures.length) { pendingDirtyElements.clear(); return; }
    if (scanInFlight) {
      // Queue behind the running (chunked) scan; runScanItems also retries on finish.
      scheduleDirtyRescan();
      return;
    }
    metrics.incrementalScans++;
    const dirty = new Set(pendingDirtyElements);
    pendingDirtyElements.clear();
    marks = marks.filter((mark) => {
      if (!dirty.has(mark.el)) return true;
      mark.box.remove();
      mark.badge.remove();
      return false;
    });
    const items = collectDirtyItems(dirty);
    for (const item of items) registeredElements.add(item.el);
    const generation = ++scanGeneration;
    runScanItems(items, generation, new Map(), createMarksFromBest);
  }

  function scheduleDirtyRescan(delay) {
    if (!inspectOn || !autoMarksOn) return;
    if (dirtyTimer) clearTimeout(dirtyTimer);
    if (delay == null) {
      const size = pendingDirtyElements.size;
      delay = size <= 16 ? 40 : size <= 80 ? 90 : 180;
    }
    dirtyTimer = setTimeout(() => {
      dirtyTimer = 0;
      rescanDirtyElements();
    }, delay);
  }

  function scheduleRescan(delay) {
    if (!inspectOn || !autoMarksOn) return;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      rescanTimer = 0;
      if (inspectOn && autoMarksOn) scanPage();
    }, delay);
  }

  function onFieldValueChange(event) {
    if (!inspectOn || !autoMarksOn) return;
    const target = event.target;
    if (target instanceof Element && target.matches("input, textarea, select")) {
      elementMatchCache.delete(target);
      contextCache.delete(target);
      pendingDirtyElements.add(target);
      scheduleDirtyRescan();
    }
  }

  function onDomMutations(mutations) {
    if (!inspectOn) return;
    if (!autoMarksOn) {
      // Hover-only mode: cheap invalidation (no subtree walks) so cached
      // context/matches for the mutated element are recomputed lazily.
      for (const mutation of mutations) {
        const target = mutation.target;
        if (host && (target === host || host.contains(target))) continue;
        contextCache = new WeakMap();
        const el = target && target.nodeType === 1 ? target : target && target.parentElement;
        if (el) elementMatchCache.delete(el);
      }
      return;
    }
    const dirty = new Set();
    const rootEls = [];
    for (const mutation of mutations) {
      const nodes = [mutation.target];
      if (mutation.type === "childList") nodes.push(...mutation.addedNodes, ...mutation.removedNodes);
      for (const node of nodes) {
        const el = node && node.nodeType === 1 ? node : node && node.parentElement;
        if (el) rootEls.push(el);
      }
    }
    const uniqueRoots = Array.from(new Set(rootEls));
    const roots = uniqueRoots.length <= 400
      ? uniqueRoots.filter((el, i) => !uniqueRoots.some((other, j) => j !== i && other.contains && other.contains(el)))
      : uniqueRoots;
    for (const el of roots) addSubtreeElements(el, dirty, true);
    if (!dirty.size) return;
    contextCache = new WeakMap();
    for (const el of dirty) {
      elementMatchCache.delete(el);
      if (registeredElements.size < 12000) registeredElements.add(el);
      if (autoMarksOn) pendingDirtyElements.add(el);
    }
    if (autoMarksOn) scheduleDirtyRescan();
  }

  function startMarkObserver() {
    if (!inspectOn || observer) return;
    observer = new MutationObserver(onDomMutations);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "aria-hidden", "value"]
    });
    window.addEventListener("input", onFieldValueChange, true);
    window.addEventListener("change", onFieldValueChange, true);
  }

  function stopMarkObserver() {
    scanGeneration++;
    scanInFlight = false;
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = 0; }
    if (dirtyTimer) { clearTimeout(dirtyTimer); dirtyTimer = 0; }
    pendingDirtyElements.clear();
    registeredElements = new Set();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    window.removeEventListener("input", onFieldValueChange, true);
    window.removeEventListener("change", onFieldValueChange, true);
    clearTimeout(rescanTimer);
    rescanTimer = 0;
  }
  function updateBanner() {
    if (!ui) return;
    ui.bannerText.textContent = manualTextSelectOn
      ? "Drag across text to inspect it"
      : "Select mode · hover a match, then click to inspect";
    ui.bannerTextSelect.textContent = manualTextSelectOn ? "Cancel" : "Select text";
    ui.bannerTextSelect.setAttribute("aria-pressed", String(manualTextSelectOn));
    ui.bannerMarks.textContent = "Auto marks: " + (autoMarksOn ? "On" : "Off");
    ui.bannerMarks.setAttribute("aria-pressed", String(autoMarksOn));
    ui.bannerMock.textContent = "Rules: " + mockRules.length + " · Pins: " + pins.size;
  }

  // ---------------------------------------------------------------------------
  // Match the hovered or clicked element
  // ---------------------------------------------------------------------------


  function collectElementContext(el) {
    if (!el) return "";
    const cachedContext = contextCache.get(el);
    if (cachedContext != null) return cachedContext;
    metrics.contextComputations++;
    const parts = [];
    const seen = new Set();
    const add = (value) => {
      const text = AVM.normalizeText(value);
      if (!text || text.length > 120 || parts.length >= 24 || seen.has(text)) return;
      seen.add(text);
      parts.push(text);
    };

    for (let current = el, depth = 0; current && depth < 4 && current !== document.body; current = current.parentElement, depth++) {
      for (const name of ["aria-label", "title", "name", "id", "class", "data-testid"]) {
        add(current.getAttribute && current.getAttribute(name));
      }
    }

    if (el.labels) {
      for (const label of el.labels) add(label.textContent);
    }

    const cell = el.closest && el.closest("td, th, [role='gridcell'], [role='cell']");
    const row = cell && cell.closest("tr, [role='row']");
    if (row && cell) {
      const column = Array.prototype.indexOf.call(row.children, cell);
      const table = row.closest("table");
      const headerRow = table && table.querySelector("thead tr");
      const header = headerRow && headerRow.children[column];
      if (header) add(header.textContent);
      for (const sibling of row.children) {
        if (sibling === cell) continue;
        add(sibling.textContent);
      }
    }

    const result = parts.join(" ");
    contextCache.set(el, result);
    return result;
  }
  // ---------------------------------------------------------------------------
  // Hover + click inspection
  // ---------------------------------------------------------------------------

  function onMouseMove(event) {
    if (!inspectOn || !ui) return;
    if (selectionDragOn) {
      hideHover();
      return;
    }
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    if (host && path.includes(host)) {
      clearPendingHover();
      return;
    }
    pendingPointer = { x: event.clientX, y: event.clientY, target: event.target };
    if (!hoverRaf) hoverRaf = requestAnimationFrame(processHover);
  }

  function textPartAtPoint(target, x, y) {
    let node = null;
    let offset = -1;
    if (typeof document.caretPositionFromPoint === "function") {
      const caret = document.caretPositionFromPoint(x, y);
      if (caret) {
        node = caret.offsetNode;
        offset = caret.offset;
      }
    } else if (typeof document.caretRangeFromPoint === "function") {
      const caret = document.caretRangeFromPoint(x, y);
      if (caret) {
        node = caret.startContainer;
        offset = caret.startOffset;
      }
    }
    if (!node || node.nodeType !== Node.TEXT_NODE || !target.contains(node)) return null;

    const text = node.nodeValue || "";
    PARTIAL_TOKEN_RE.lastIndex = 0;
    let token;
    while ((token = PARTIAL_TOKEN_RE.exec(text)) !== null) {
      const start = token.index;
      const end = start + token[0].length;
      if (offset >= start && offset <= end) {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        return { text: token[0], range };
      }
    }
    return { text: "", range: null };
  }

  function processHover() {
    hoverRaf = 0;
    const pending = pendingPointer;
    pendingPointer = null;
    if (!inspectOn || !ui || !pending || selectionDragOn) {
      hideHover();
      return;
    }

    const target = pending.target;
    if (!(target instanceof Element) || (host && (target === host || host.contains(target))) || !isVisibleElement(target)) {
      hideHover();
      return;
    }

    const textPart = textPartAtPoint(target, pending.x, pending.y);
    if (textPart && !textPart.text) {
      hideHover();
      return;
    }
    const match = findMatchesForElement(target, textPart && textPart.text ? textPart.text : undefined).matches[0];
    if (!match) {
      hideHover();
      return;
    }

    const color = colorForCapture(match.captureId);
    ui.hoverBox.style.setProperty("--c", color);
    ui.hoverBox.classList.add("marked");
    positionHoverBox(textPart && textPart.range ? textPart.range.getBoundingClientRect() : target.getBoundingClientRect());

    ui.ttDot.style.setProperty("--c", color);
    ui.ttMethod.textContent = match.method;
    ui.ttMethod.className = "tt-method method-" + String(match.method).toLowerCase();
    ui.ttUrl.textContent = displayUrl(match.url);
    ui.ttUrl.title = match.url;
    ui.ttStatus.textContent = String(match.status || "—");
    ui.ttStatus.className = "tt-status " + (match.status >= 400 || match.status === 0 ? "err" : "ok");
    ui.ttPath.textContent = match.path || "(root)";
    ui.ttMatchedText.textContent = "Page text: “" + truncate(match.pageText || match.matchedText, 100) + "”";
    const matchInfo = MATCH_TYPE_INFO[match.matchType];
    ui.ttMatch.textContent = matchInfo
      ? matchTypeLabel(match) + " · " + matchInfo.explanation
      : String(match.matchType || "");
    const hoverCapture = getCapture(match.captureId);
    ui.ttValue.textContent = "= " + formatValueDisplay(match) + formatOriginalValue(match, hoverCapture);
    ui.ttScore.textContent = "Heuristic score " + match.score + "/100 · not a probability";
    const recordText = formatRecordContext(match);
    ui.ttRecord.textContent = recordText;
    ui.ttRecord.style.display = recordText ? "block" : "none";

    const tooltip = ui.tooltip;
    tooltip.style.display = "block";
    const ttRect = tooltip.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = pending.x + 16;
    let top = pending.y + 18;
    if (left + ttRect.width > vw - 8) left = Math.max(8, pending.x - ttRect.width - 14);
    if (top + ttRect.height > vh - 8) top = Math.max(8, pending.y - ttRect.height - 14);
    tooltip.style.transform = "translate(" + Math.round(left) + "px, " + Math.round(top) + "px)";
  }

  function positionHoverBox(rect) {
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      ui.hoverBox.style.display = "none";
      return;
    }
    ui.hoverBox.style.display = "block";
    ui.hoverBox.style.transform = "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px)";
    ui.hoverBox.style.width = Math.round(rect.width) + "px";
    ui.hoverBox.style.height = Math.round(rect.height) + "px";
  }

  function hideHover() {
    if (!ui) return;
    ui.hoverBox.style.display = "none";
    ui.hoverBox.classList.remove("marked");
    ui.hoverBox.style.removeProperty("--c");
    ui.tooltip.style.display = "none";
  }

  function clearPendingHover() {
    hideHover();
    if (hoverRaf) {
      cancelAnimationFrame(hoverRaf);
      hoverRaf = 0;
    }
    pendingPointer = null;
  }

  function onScroll() {
    clearPendingHover();
    scheduleLayout();
  }

    function onResize() {
      clearPendingHover();
      scheduleLayout();
      clampDrawerPosition();
      clampBannerPosition();
  }

  function blockEvent(event) {
    if (!inspectOn) return;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    if (event.type === "mouseup" || event.type === "pointercancel" || event.type === "touchend" || event.type === "touchcancel") {
      if (selectionDragOn) selectionDragOn = false;
    }
    if (host && path.includes(host)) return;

    const passiveBoundary =
      event.type === "pointerdown" || event.type === "pointerup" ||
      event.type === "touchstart" || event.type === "touchend";
    if (manualTextSelectOn && (passiveBoundary || event.type === "mousedown" || event.type === "mouseup")) {
      if (event.type === "mousedown") {
        selectionDragOn = true;
        clearPendingHover();
      } else if (event.type === "mouseup") {
        selectionDragOn = false;
        scheduleManualTextInspection();
      }
      event.stopPropagation();
      event.stopImmediatePropagation();
      return;
    }

    event.stopPropagation();
    event.stopImmediatePropagation();
    // Avoid preventDefault on pointer/touch boundaries: it would suppress the
    // compatibility mouse/click events Select mode relies on for inspection.
    if (passiveBoundary) return;
    event.preventDefault();

    if (event.type === "click") {
      const selection = window.getSelection();
      if (manualTextSelectOn && selection && !selection.isCollapsed && selection.toString().trim()) return;
      const target = event.target;
      if (target instanceof Element && !(host && (target === host || host.contains(target)))) {
        inspectElement(target, event.clientX, event.clientY);
      }
    }
  }

  function onKeyDown(event) {
    if (!inspectOn) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      disableInspect();
    }
  }

  function scheduleManualTextInspection() {
    if (selectionRaf) cancelAnimationFrame(selectionRaf);
    selectionRaf = requestAnimationFrame(() => {
      selectionRaf = 0;
      if (!inspectOn || !manualTextSelectOn) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) return;

      manualTextSelectOn = false;
      selectionDragOn = false;
      clearPendingHover();
      updateBanner();
      inspectSelectedText(selection);
    });
  }

  function attachRecordContext(matches) {
    if (!matches || !matches.length || !AVM.recordContext) return matches;
    for (const match of matches) {
      const key = match.captureId + "\u0000" + match.path;
      if (recordContextCache.has(key)) {
        match.recordContext = recordContextCache.get(key);
        continue;
      }
      const capture = getCapture(match.captureId);
      const context = capture ? AVM.recordContext(capture.json, match.path) : [];
      if (recordContextCache.size >= 2000) recordContextCache.clear();
      recordContextCache.set(key, context);
      match.recordContext = context;
    }
    return matches;
  }

  function formatRecordContext(match) {
    const record = Array.isArray(match && match.recordContext) ? match.recordContext : [];
    if (!record.length) return "";
    return "Same record: " + record.map((entry) => entry.label + "=" + truncate(entry.value, 40)).join(" · ");
  }

  function inspectSelectedText(selection) {
    const selectedText = AVM.normalizeText(selection.toString());
    if (!selectedText) return;
    const searchText = selectedText.slice(0, 600);
    const anchor = selection.anchorNode;
    const focus = selection.focusNode;
    const anchorElement = anchor && (anchor.nodeType === Node.ELEMENT_NODE ? anchor : anchor.parentElement);
    const focusElement = focus && (focus.nodeType === Node.ELEMENT_NODE ? focus : focus.parentElement);
    const pinContext = collectElementContext(anchorElement || focusElement);
    const pinKey = hashKey(searchText, pinContext);
    const queryStats = {};
    const rawMatches = AVM.findMatches(searchText, getSearchIndex(), {
      mode: "inspect",
      maxResults: 24,
      maxTextLength: 600,
      stats: queryStats
    });
    metrics.queries++; metrics.hitsExamined += queryStats.hitsExamined || 0;
    attachRecordContext(rawMatches);
    const rankedMatches = AVM.rankMatches(rawMatches, {
      pageUrl: location.href,
      contextText: pinContext,
      visibleText: searchText,
      rankerVersion: metrics.rankerVersion
    });
    for (const match of rankedMatches) match.pageText = searchText;
    const matches = AVM.groupMatchesBySource(rankedMatches);
    const pin = findPin(pinKey, searchText, pinContext);
    const pinnedMatch = pin ? resolvePinnedMatch(pin, pinContext, searchText) : null;
    renderDrawer({
      texts: [searchText],
      matches: pinnedMatch ? [pinnedMatch] : matches,
      total: pinnedMatch ? 1 : matches.length,
      contextText: pinContext,
      selection: true,
      pinKey,
      pinned: !!pinnedMatch,
      unpinnedMatches: matches,
      truncated: selectedText.length > searchText.length
    });
  }
  function collectElementTexts(el) {
    const texts = [];
    const push = (text) => {
      const normalized = AVM.normalizeText(text);
      if (!normalized || normalized.length > 400) return;
      if (texts.length < 120 && !texts.includes(normalized)) texts.push(normalized);
    };

    if (el === document.body || el === document.documentElement) return texts;

    if (el.matches && el.matches("input, textarea")) {
      if (el.tagName === "INPUT" && NON_TEXT_INPUT_TYPES.has(String(el.type || "").toLowerCase())) return texts;
      push(el.value);
      return texts;
    }
    if (el.matches && el.matches("select")) {
      const option = el.options && el.options[el.selectedIndex];
      if (option) push(option.textContent);
      return texts;
    }

    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    while ((node = walker.nextNode()) && texts.length < 120) {
      if (node.nodeValue && node.nodeValue.trim()) push(node.nodeValue);
    }

    if (texts.length < 60 && el.querySelectorAll) {
      const fields = el.querySelectorAll("input, textarea");
      const limit = Math.min(fields.length, 40);
      for (let i = 0; i < limit && texts.length < 120; i++) {
        const field = fields[i];
        const type = String(field.type || "").toLowerCase();
        if (field.tagName === "INPUT" && NON_TEXT_INPUT_TYPES.has(type)) continue;
        push(field.value);
      }
    }
    return texts;
  }

  function computeMatches(texts, contextText, matchMode) {
    const index = getSearchIndex();
    const byKey = new Map();
    for (const text of texts) {
      const queryStats = {};
      const rawMatches = AVM.findMatches(text, index, { mode: matchMode, maxResults: 24, maxTextLength: 600, stats: queryStats });
      metrics.queries++; metrics.hitsExamined += queryStats.hitsExamined || 0;
      attachRecordContext(rawMatches);
      const ranked = AVM.rankMatches(rawMatches, { pageUrl: location.href, contextText, visibleText: text, rankerVersion: metrics.rankerVersion });
      for (const match of ranked) {
        match.pageText = text;
        const key = JSON.stringify([match.captureId, match.path]);
        const previous = byKey.get(key);
        if (!previous || isBetterMatch(match, previous)) {
          byKey.set(key, match);
        } else if (previous.tier === match.tier && match.matchedText.length > previous.matchedText.length) {
          previous.matchedText = match.matchedText;
        }
      }
    }
    const ordered = Array.from(byKey.values()).sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.tier !== b.tier) return a.tier - b.tier;
      const aLength = String(a.value).length;
      const bLength = String(b.value).length;
      if (aLength !== bLength) return bLength - aLength;
      return (b.time || 0) - (a.time || 0);
    });
    return AVM.groupMatchesBySource(ordered);
  }

  function findMatchesForElement(el, textOverride, mode) {
    const texts = textOverride === undefined ? collectElementTexts(el) : [textOverride];
    const matchMode = mode || "inspect";
    const cached = elementMatchCache.get(el);
    const useCached = cached && cached.mode === matchMode && cached.version === searchVersion && sameTextList(cached.texts, texts);
    const contextText = useCached ? cached.contextText : collectElementContext(el);
    const pinKey = useCached ? cached.pinKey : hashKey(texts[0], contextText);
    if (useCached) {
      if (matchMode === "inspect") {
        const pin = findPin(pinKey, texts[0], contextText);
        if (pin) {
          const pinnedMatch = resolvePinnedMatch(pin, contextText, texts[0]);
          if (pinnedMatch) return { texts, matches: [pinnedMatch], unpinnedMatches: cached.result.matches, pinKey, pinned: true, contextText };
        }
      }
      return cached.result;
    }
    const matches = computeMatches(texts, contextText, matchMode);
    const result = { texts, matches, pinKey, contextText };
    elementMatchCache.set(el, { contextText, texts, result, mode: matchMode, pinKey, version: searchVersion });
    if (matchMode === "inspect") {
      const pin = findPin(pinKey, texts[0], contextText);
      if (pin) {
        const pinnedMatch = resolvePinnedMatch(pin, contextText, texts[0]);
        if (pinnedMatch) return { texts, matches: [pinnedMatch], unpinnedMatches: matches, pinKey, pinned: true, contextText };
      }
    }
    return result;
  }

  function sameTextList(left, right) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return false;
    }
    return true;
  }

  function inspectElement(el, x, y) {
    if (!inspectOn || !ui) return;
    clearPendingHover();
    const textPart = Number.isFinite(x) && Number.isFinite(y) ? textPartAtPoint(el, x, y) : null;
    const result = findMatchesForElement(el, textPart && textPart.text ? textPart.text : undefined);
    renderDrawer({ texts: result.texts, matches: result.matches, total: result.matches.length, pinKey: result.pinKey, pinned: result.pinned, contextText: result.contextText });
  }

  // ---------------------------------------------------------------------------
  // Drawer rendering
  // ---------------------------------------------------------------------------

  function emptyState(title, hint) {
    const box = h("div", "d-empty");
    box.append(h("div", "d-empty-title", title), h("div", "d-empty-hint", hint));
    return box;
  }

  async function copyText(text, button) {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const helper = document.createElement("textarea");
        helper.value = text;
        helper.style.cssText = "position: fixed; opacity: 0; left: -9999px; top: 0;";
        shadow.appendChild(helper);
        helper.select();
        ok = document.execCommand("copy");
        helper.remove();
      } catch {
        ok = false;
      }
    }
    if (ok && button) {
      const previous = button.textContent;
      button.textContent = "Copied";
      button.classList.add("copied");
      setTimeout(() => {
        button.textContent = previous;
        button.classList.remove("copied");
      }, 1200);
    }
  }

  function buildJsonPreview(capture) {
    let text;
    try {
      text = JSON.stringify(capture.json, null, 2);
    } catch {
      text = String(capture.json);
    }
    if (text.length > 6000) text = text.slice(0, 6000) + "\n… (truncated)";
    return text;
  }

  function renderMatchCard(match, capture, candidateNumber, candidateTotal, info) {
    const color = colorForCapture(match.captureId);
    const card = h("article", "m-card");
    card.style.setProperty("--c", color);
    card.append(
      h(
        "div",
        "m-candidate",
        "Candidate " + candidateNumber + " of " + candidateTotal + (candidateNumber === 1 ? " · highest-ranked" : "")
      )
    );

    const head = h("div", "m-head");
    head.append(h("span", "dot"));
    head.append(h("span", "method method-" + String(match.method).toLowerCase(), match.method));
    const urlEl = h("span", "m-url", displayUrl(match.url));
    urlEl.title = match.url;
    head.append(urlEl);
    head.append(
      h("span", "m-status " + (match.status >= 400 || match.status === 0 ? "err" : "ok"), match.status || "—")
    );
    card.append(head);

    if (match.operationName) {
      card.append(h("div", "m-op", "GraphQL · " + match.operationName));
    }

    const pathRow = h("div", "m-path-row");
    pathRow.append(h("code", "m-path", match.path || "(root)"));
    card.append(pathRow);

    const matchInfo = MATCH_TYPE_INFO[match.matchType] || {
      label: String(match.matchType || "unknown match"),
      explanation: "The page text matched this API value."
    };
    const reason = h("div", "m-match");
    reason.append(h("span", "m-reason", matchTypeLabel(match)), h("span", "m-explanation", matchInfo.explanation));
    card.append(reason);

    const score = h("div", "m-score");
    score.append(
      h("span", "m-score-label", "Heuristic score · not a probability"),
      h("strong", "m-score-value", match.score + "/100")
    );
    card.append(score);
    const scoreSignals = match.scoreSignals || [];
    card.append(
      h(
        "div",
        "m-score-signals",
        scoreSignals.length
          ? scoreSignals.map((signal) => signal.label + " (+" + signal.points + ")").join(" · ")
          : "No extra URL/path context signals"
      )
    );

    const evidence = h("div", "m-evidence");
    const pageText = h("div", "m-evidence-item");
    pageText.append(
      h("span", "m-field-label", "Matched page text"),
      h("code", "m-evidence-text", "“" + truncate(match.pageText || match.matchedText, 120) + "”")
    );
    const apiValue = h("div", "m-evidence-item");
    apiValue.append(
      h("span", "m-field-label", "API value"),
      h("code", "m-evidence-text", "= " + formatValueDisplay(match) + formatOriginalValue(match, capture))
    );
    evidence.append(pageText, apiValue);
    card.append(evidence);

    if (match.sourceCaptureCount > 1) {
      const variants = match.sourceValueVariants || [];
      const visibleVariants = variants.slice(0, 3).map((variant) =>
        formatValueDisplay(variant) + (variant.count > 1 ? " ×" + variant.count : "")
      );
      const omittedValues = Math.max(0, variants.length - visibleVariants.length);
      const countLabel = variants.length === 1 ? "current value" : "current values";
      const sourceDetails = h("details", "m-source-variants");
      const summaryText =
        "Same source · " + match.sourceCaptureCount + " responses observed · " + variants.length + " " + countLabel +
        (visibleVariants.length ? ": " + visibleVariants.join(" · ") : "") +
        (omittedValues ? " · +" + omittedValues + " more" : "");
      sourceDetails.append(h("summary", null, summaryText));
      const variantList = h("div", "m-source-variant-list");
      for (const variant of variants) {
        const count = variant.count + (variant.count === 1 ? " latest snapshot" : " latest snapshots");
        variantList.append(h("div", "m-source-variant", formatValueDisplay(variant) + " · " + count));
      }
      sourceDetails.append(variantList);
      card.append(sourceDetails);
    }

    const recordContext = Array.isArray(match.recordContext) ? match.recordContext : [];
    if (recordContext.length) {
      const record = h("div", "m-record");
      record.append(h("span", "m-field-label", "Same record"));
      const list = h("div", "m-record-list");
      for (const entry of recordContext) {
        const item = h("span", "m-record-item");
        item.append(
          h("span", "m-record-key", entry.label),
          h("span", "m-record-eq", "="),
          h("span", "m-record-value", truncate(String(entry.value), 60))
        );
        list.append(item);
      }
      record.append(list);
      card.append(record);
    }

    const metaParts = [formatClock(match.time)];
    if (capture.durationMs != null) metaParts.push(capture.durationMs + " ms");
    card.append(h("div", "m-meta", metaParts.join(" · ")));

    const actions = h("div", "m-actions");
    const copyPath = h("button", "copy-btn", "Copy path");
    copyPath.type = "button";
    copyPath.addEventListener("click", () => copyText(match.path, copyPath));
    const copyUrl = h("button", "copy-btn", "Copy URL");
    copyUrl.type = "button";
    copyUrl.addEventListener("click", () => copyText(match.url, copyUrl));
    actions.append(copyPath, copyUrl);
    if (info && info.pinKey && info.total > 1) {
      const pinBtn = h("button", "copy-btn", "Pin this source");
      pinBtn.type = "button";
      pinBtn.title = "Force this UI value to resolve only to this API source (no data changes)";
      pinBtn.addEventListener("click", () => {
        savePin(info.pinKey, {
          key: info.pinKey, captureId: match.captureId, path: match.path, value: match.value, url: match.url,
          text: (info.texts && info.texts[0]) || "", contextText: info.contextText || ""
        });
        renderDrawer({
          ...info,
          matches: [match],
          total: 1,
          pinned: true,
          unpinnedMatches: info.matches,
          notice: "Pinned to " + match.method + " " + displayUrl(match.url) + " · " + match.path + ". This UI value now resolves 1 of 1 without changing page data."
        });
      });
      actions.append(pinBtn);
    }
    if (info && info.total > 1) {
      const spec = mockSpecForMatch(match, capture);
      const existingRule = spec && hasMockRule(spec);
      const mockBtn = h("button", "copy-btn mock-rule-btn", existingRule ? "Mocked · reload" : "Mock this value");
      mockBtn.type = "button";
      mockBtn.disabled = bulkMockInProgress || !spec || existingRule;
      mockBtn.title = "Tag only this leaf in future responses (changes page data; reload to apply)";
      mockBtn.addEventListener("click", async () => {
        if (bulkMockInProgress || !spec) return;
        const created = await addMockRule(spec);
        updateBanner();
        renderDrawer({
          ...info,
          notice: created.ok
            ? "Tagged " + match.path + " → " + formatValueDisplay({ value: created.rule.token, type: typeof created.rule.token }) + ". Reload the page or refresh data to see unique values across responses."
            : created.reason
        });
      });
      actions.append(mockBtn);
    }
    card.append(actions);

    const details = h("details", "m-resp");
    const summary = h("summary", null, "Response JSON");
    const pre = h("pre", "m-json");
    details.append(summary, pre);
    details.addEventListener("toggle", () => {
      if (details.open && !pre.textContent) pre.textContent = buildJsonPreview(capture);
    });
    card.append(details);

    return card;
  }

  function beginBannerDrag(event) {
    if (!inspectOn || !ui || event.button !== 0) return;
    const rect = ui.banner.getBoundingClientRect();
    ui.banner.style.left = Math.round(rect.left) + "px";
    ui.banner.style.top = Math.round(rect.top) + "px";
    ui.banner.style.bottom = "auto";
    ui.banner.style.transform = "none";
    const positioned = ui.banner.getBoundingClientRect();
    bannerDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: positioned.left,
      top: positioned.top,
      width: positioned.width,
      height: positioned.height
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    ui.banner.classList.add("dragging");
    event.preventDefault();
  }

  function moveBanner(event) {
    if (!bannerDrag || event.pointerId !== bannerDrag.pointerId || !ui) return;
    const maxLeft = Math.max(8, window.innerWidth - bannerDrag.width - 8);
    const maxTop = Math.max(8, window.innerHeight - bannerDrag.height - 8);
    const left = Math.min(maxLeft, Math.max(8, bannerDrag.left + event.clientX - bannerDrag.startX));
    const top = Math.min(maxTop, Math.max(8, bannerDrag.top + event.clientY - bannerDrag.startY));
    ui.banner.style.left = Math.round(left) + "px";
    ui.banner.style.top = Math.round(top) + "px";
  }

  function endBannerDrag(event) {
    if (!bannerDrag || event.pointerId !== bannerDrag.pointerId) return;
    bannerDrag = null;
    if (ui) ui.banner.classList.remove("dragging");
  }

  function clampBannerPosition() {
    if (!ui || !ui.banner.style.left) return;
    const rect = ui.banner.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    ui.banner.style.left = Math.round(Math.min(maxLeft, Math.max(8, rect.left))) + "px";
    ui.banner.style.top = Math.round(Math.min(maxTop, Math.max(8, rect.top))) + "px";
  }

  function positionDrawer(rect) {
    ui.drawer.style.left = Math.round(rect.left) + "px";
    ui.drawer.style.right = "auto";
    ui.drawer.style.top = Math.round(rect.top) + "px";
    ui.drawer.style.bottom = "auto";
    ui.drawer.style.width = Math.round(rect.width) + "px";
    ui.drawer.style.height = Math.round(rect.height) + "px";
  }

  function beginDrawerDrag(event) {
    if (!inspectOn || !ui || ui.drawer.hidden || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest(".d-close")) return;
    const rect = ui.drawer.getBoundingClientRect();
    positionDrawer(rect);
    const positioned = ui.drawer.getBoundingClientRect();
    drawerDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: positioned.left,
      top: positioned.top,
      width: positioned.width,
      height: positioned.height
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    ui.drawer.classList.add("dragging");
    clearPendingHover();
    event.preventDefault();
  }

  function resizeDrawerTo(width, height) {
    if (!ui) return;
    const rect = ui.drawer.getBoundingClientRect();
    const left = rect.left;
    const top = rect.top;
    const maxWidth = Math.max(1, window.innerWidth - left - 8);
    const maxHeight = Math.max(1, window.innerHeight - top - 8);
    const minWidth = Math.min(280, maxWidth);
    const minHeight = Math.min(220, maxHeight);
    ui.drawer.style.left = Math.round(left) + "px";
    ui.drawer.style.right = "auto";
    ui.drawer.style.top = Math.round(top) + "px";
    ui.drawer.style.bottom = "auto";
    ui.drawer.style.width = Math.round(Math.min(maxWidth, Math.max(minWidth, width))) + "px";
    ui.drawer.style.height = Math.round(Math.min(maxHeight, Math.max(minHeight, height))) + "px";
  }

  function beginDrawerResize(event) {
    if (!inspectOn || !ui || ui.drawer.hidden || event.button !== 0) return;
    const rect = ui.drawer.getBoundingClientRect();
    positionDrawer(rect);
    drawerResize = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, width: rect.width, height: rect.height };
    event.currentTarget.setPointerCapture(event.pointerId);
    ui.drawer.classList.add("resizing");
    event.preventDefault();
  }

  function moveDrawerResize(event) {
    if (!drawerResize || event.pointerId !== drawerResize.pointerId) return;
    resizeDrawerTo(
      drawerResize.width + event.clientX - drawerResize.startX,
      drawerResize.height + event.clientY - drawerResize.startY
    );
  }

  function endDrawerResize(event) {
    if (!drawerResize || event.pointerId !== drawerResize.pointerId) return;
    drawerResize = null;
    if (ui) ui.drawer.classList.remove("resizing");
  }

  function resizeDrawerWithKeys(event) {
    if (!ui) return;
    const amount = event.shiftKey ? 40 : 16;
    const rect = ui.drawer.getBoundingClientRect();
    let width = 0;
    let height = 0;
    if (event.key === "ArrowLeft") width = -amount;
    else if (event.key === "ArrowRight") width = amount;
    else if (event.key === "ArrowUp") height = -amount;
    else if (event.key === "ArrowDown") height = amount;
    else return;
    resizeDrawerTo(rect.width + width, rect.height + height);
    event.preventDefault();
  }

  function moveDrawer(event) {
    if (!drawerDrag || event.pointerId !== drawerDrag.pointerId || !ui) return;
    const maxLeft = Math.max(8, window.innerWidth - drawerDrag.width - 8);
    const maxTop = Math.max(8, window.innerHeight - drawerDrag.height - 8);
    const left = Math.min(maxLeft, Math.max(8, drawerDrag.left + event.clientX - drawerDrag.startX));
    const top = Math.min(maxTop, Math.max(8, drawerDrag.top + event.clientY - drawerDrag.startY));
    ui.drawer.style.left = Math.round(left) + "px";
    ui.drawer.style.top = Math.round(top) + "px";
  }

  function endDrawerDrag(event) {
    if (!drawerDrag || event.pointerId !== drawerDrag.pointerId) return;
    drawerDrag = null;
    if (ui) ui.drawer.classList.remove("dragging");
  }

  function clampDrawerPosition() {
    if (!ui || ui.drawer.hidden || !ui.drawer.style.left) return;
    const rect = ui.drawer.getBoundingClientRect();
    const maxWidth = Math.max(1, window.innerWidth - 16);
    const maxHeight = Math.max(1, window.innerHeight - 16);
    if (rect.width > maxWidth) ui.drawer.style.width = Math.round(maxWidth) + "px";
    if (rect.height > maxHeight) ui.drawer.style.height = Math.round(maxHeight) + "px";
    const resized = ui.drawer.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - resized.width - 8);
    const maxTop = Math.max(8, window.innerHeight - resized.height - 8);
    ui.drawer.style.left = Math.round(Math.min(maxLeft, Math.max(8, resized.left))) + "px";
    ui.drawer.style.top = Math.round(Math.min(maxTop, Math.max(8, resized.top))) + "px";
  }

  function renderDrawer(info) {
    lastDrawerInfo = info;
    const drawer = ui.drawer;
    drawer.replaceChildren();
    drawer.hidden = false;

    const header = h("header", "d-header");
    const dragHandle = h("div", "d-drag-handle");
    const brand = h("div", "d-brand");
    brand.append(h("span", "d-logo", "⇄"), h("span", "d-title", "API Value Mapper"));
    const dragHint = h("span", "d-drag-hint", "Drag to move");
    dragHandle.title = "Drag to move the details panel";
    dragHandle.append(brand, dragHint);
    dragHandle.addEventListener("pointerdown", beginDrawerDrag);
    dragHandle.addEventListener("pointermove", moveDrawer);
    dragHandle.addEventListener("pointerup", endDrawerDrag);
    dragHandle.addEventListener("pointercancel", endDrawerDrag);
    const closeBtn = h("button", "d-close", "×");
    closeBtn.type = "button";
    closeBtn.title = "Close";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.addEventListener("click", () => {
      drawer.hidden = true;
    });
    header.append(dragHandle, closeBtn);
    drawer.append(header);

    const body = h("div", "d-body");
    const clicked = h("div", "d-clicked");
    clicked.append(h("div", "d-label", info.selection ? "Selected text" : "Selected value"));
    const primary = info.texts[0] || "";
    let snippet = truncate(primary, 110);
    if (info.texts.length > 1) snippet += " (+" + (info.texts.length - 1) + " more)";
    clicked.append(h("div", "d-clicked-text", snippet || "(empty)"));
    body.append(clicked);
    if (info.truncated) {
      clicked.append(h("div", "d-empty-hint", "Only the first 600 characters are searched."));
    }

    if (!captures.length) {
      body.append(
        emptyState("No API responses captured yet", "Use the page normally to trigger requests, then click the value again.")
      );
    } else if (!info.matches.length) {
      body.append(
        emptyState(
          info.selection ? "No API values match this selection" : "No API value matches this element",
          "Only JSON responses from fetch and XMLHttpRequest are indexed. Hover a value or select a shorter phrase."
        )
      );
    } else {
      const section = h("div", "d-section");
      const shown = Math.min(info.total, DRAWER_MATCH_LIMIT);
      const candidateLabel = info.pinned
        ? "Pinned source · 1 of 1"
        : info.total === 1
          ? "1 candidate source"
          : info.total + " candidate sources";
      section.append(
        h("div", "d-section-title", candidateLabel + (info.total > shown ? " · showing " + shown : ""))
      );
      if (info.notice) section.append(h("div", "d-rank-hint", info.notice));
      if (info.pinned && info.pinKey) {
        const unpinBtn = h("button", "copy-btn", "Unpin · show all candidates");
        unpinBtn.type = "button";
        unpinBtn.addEventListener("click", () => {
          removePin(info.pinKey);
          const restored = info.unpinnedMatches || info.matches;
          renderDrawer({
            ...info,
            matches: restored,
            total: restored.length,
            pinned: false,
            notice: "Unpinned. Showing all heuristic candidates again."
          });
        });
        section.append(unpinBtn);
      } else if (info.total > 1) {
        const firstValue = AVM.normalizeText(String(info.matches[0].value || "")).toLowerCase();
        const sameValueCount = info.matches.filter((m) => AVM.normalizeText(String(m.value || "")).toLowerCase() === firstValue).length;
        const ambiguous = sameValueCount > 1;
        section.append(
          h(
            "div",
            "d-rank-hint",
            ambiguous
              ? "Ambiguous value (" + sameValueCount + " candidates share the same value). Pin this source for an immediate 1-of-1 match, or mock this value to tag only that leaf in future responses (requires reload). Score is heuristic, not a probability."
              : metrics.rankerVersion === 2
                ? "Scores combine match type with UI, JSON-path, request, same-record, and rarity context (clamped to 100). Not a probability. Ties prefer longer values, then newer responses."
                : "Match type sets the score band; UI, JSON-path, request, and same-record context add points. Not a probability. Ties prefer longer values, then newer responses."
          )
        );
      }
      if (!info.pinned && info.total > 1) {
        const listedMatches = info.matches.slice(0, DRAWER_MATCH_LIMIT);
        const bulkControls = h("div", "bulk-mock-controls");
        const bulkBtn = h("button", "copy-btn bulk-mock-btn", "Mock all listed candidates (" + listedMatches.length + ")");
        bulkBtn.type = "button";
        bulkBtn.disabled = bulkMockInProgress;
        bulkBtn.title = "Add rules for eligible candidates shown here; reload to apply them.";
        bulkBtn.addEventListener("click", async () => {
          if (bulkMockInProgress) return;
          bulkMockInProgress = true;
          for (const button of drawer.querySelectorAll(".mock-rule-btn, .bulk-mock-btn")) button.disabled = true;
          bulkBtn.textContent = "Mocking listed candidates…";
          let result;
          try {
            result = await mockListedCandidates(listedMatches);
          } catch {
            result = { added: 0, skipped: 0, failed: listedMatches.length };
          }
          bulkMockInProgress = false;
          updateBanner();
          if (!drawer.hidden && lastDrawerInfo === info) renderDrawer({ ...info, bulkMockResult: result });
        });
        bulkControls.append(bulkBtn);
        if (info.bulkMockResult) {
          const result = info.bulkMockResult;
          bulkControls.append(
            h(
              "div",
              "bulk-mock-result",
              "Added " + result.added + (result.added === 1 ? " rule" : " rules") + "; skipped " + result.skipped + "; failed " + result.failed + "."
            )
          );
          if (result.added > 0) {
            const reloadBtn = h("button", "copy-btn bulk-mock-reload", "Reload page to apply");
            reloadBtn.type = "button";
            reloadBtn.addEventListener("click", () => location.reload());
            bulkControls.append(reloadBtn);
          }
        }
        section.append(bulkControls);
      }
      const list = h("div", "d-matches");
      for (const match of info.matches.slice(0, DRAWER_MATCH_LIMIT)) {
        const capture = getCapture(match.captureId);
        if (!capture) continue;
        list.append(renderMatchCard(match, capture, list.children.length + 1, info.total, info));
      }
      section.append(list);
      body.append(section);
    }

    drawer.append(body);

    const footer = h("footer", "d-foot");
    const stop = h("button", "d-stop", "Stop inspecting");
    stop.type = "button";
    stop.addEventListener("click", disableInspect);
    footer.append(stop, h("span", "d-foot-hint", "Esc"));
    const resizeHandle = h("button", "d-resize-handle");
    resizeHandle.type = "button";
    resizeHandle.title = "Resize the details panel";
    resizeHandle.setAttribute("aria-label", "Resize the details panel with the arrow keys");
    resizeHandle.addEventListener("pointerdown", beginDrawerResize);
    resizeHandle.addEventListener("pointermove", moveDrawerResize);
    resizeHandle.addEventListener("pointerup", endDrawerResize);
    resizeHandle.addEventListener("pointercancel", endDrawerResize);
    resizeHandle.addEventListener("keydown", resizeDrawerWithKeys);
    drawer.append(footer, resizeHandle);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------


  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    lifecycle.push([target, type, handler, options]);
  }

  function unlistenAll() {
    for (const [target, type, handler, options] of lifecycle) {
      target.removeEventListener(type, handler, options);
    }
    lifecycle = [];
  }

  function attachListeners() {
    listen(window, "mousemove", onMouseMove, { capture: true, passive: true });
    listen(window, "scroll", onScroll, { capture: true, passive: true });
    listen(window, "resize", onResize, { passive: true });
    listen(window, "mouseleave", hideHover, { passive: true });
    listen(document, "mouseleave", hideHover, { passive: true });
    listen(window, "blur", hideHover, { passive: true });
    listen(window, "keydown", onKeyDown, { capture: true });
    for (const type of BLOCK_EVENTS) {
      listen(window, type, blockEvent, { capture: true });
    }
  }

  function enableInspect() {
    if (inspectOn) return;
    inspectOn = true;
    autoMarksOn = false;
    ensureUi();
    postMockRules();
    attachListeners();
    startMarkObserver();
  }

  function disableInspect() {
    if (!inspectOn) return;
    inspectOn = false;
    unlistenAll();
    stopMarkObserver();
    autoMarksOn = false;
    clearMarks();
    if (layoutRaf) {
      cancelAnimationFrame(layoutRaf);
      layoutRaf = 0;
    }
    if (selectionRaf) {
      cancelAnimationFrame(selectionRaf);
      selectionRaf = 0;
    }
    manualTextSelectOn = false;
    selectionDragOn = false;
    clearPendingHover();
    drawerDrag = null;
    drawerResize = null;
    bannerDrag = null;
    elementMatchCache = new WeakMap();
    if (host) {
      host.remove();
      host = null;
    }
    shadow = null;
    ui = null;
  }

  function clearAllCaptures() {
    captures.length = 0;
    captureById.clear();
    captureByRequestKey.clear();
    recordContextCache.clear();
    searchIndex = null;
    searchVersion++;
    elementMatchCache = new WeakMap();

    if (inspectOn) {
      if (ui) ui.drawer.hidden = true;
      clearPendingHover();
      if (autoMarksOn) scanPage();
      else clearMarks();
    }
    notifyBadge();
  }

  function buildState() {
    return {
      ok: true,
      avmMetrics: metrics,
      inspectEnabled: inspectOn,
      responseCount: responseCount(),

      mockRules: mockRules.map((r) => ({ url: r.url, path: r.path, value: r.value, token: r.token })),
      pins: Array.from(pins.values()),
      domains: Array.from(new Set([
        ...observedDomains,
        ...(captureDomains || []),
        ...Array.from(captureUrlExclusions, (key) => {
          try { return JSON.parse(key)[0]; } catch { return ""; }
        }).filter(Boolean)
      ])).sort(),
      urls: Array.from(new Set([
        ...Array.from(observedUrls, ([domain, paths]) => Array.from(paths, (pathname) => captureUrlKey(domain, pathname))).flat(),
        ...captureUrlExclusions
      ])).map((key) => {
        try {
          const [domain, pathname] = JSON.parse(key);
          return { domain, pathname };
        } catch {
          return null;
        }
      }).filter(Boolean).sort((a, b) => a.domain.localeCompare(b.domain) || a.pathname.localeCompare(b.pathname)),
      captureDomains: captureDomains === null ? null : Array.from(captureDomains).sort(),
      captureUrlExclusions: Array.from(captureUrlExclusions).sort(),
      captures: captures.map((capture) => ({
        id: capture.id,
        method: capture.method,
        url: capture.url,
        status: capture.status,
        time: capture.time,
        durationMs: capture.durationMs,
        operationName: capture.operationName,
        observationCount: capture.observationCount,
        snapshotObservationCount: capture.snapshotObservationCount,
        valueCount: capture.index ? capture.index.valueCount : 0
      }))
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== "object" || sender.id !== chrome.runtime.id) return;
    try {
      if (message.type === "avm:state") {
        sendResponse(buildState());
      } else if (message.type === "avm:domains") {
        if (message.domains !== null && !Array.isArray(message.domains)) {
          sendResponse({ ok: false, error: "Invalid capture domain selection." });
          return;
        }
        applyCaptureDomains(message.domains);
        sendResponse(buildState());
      } else if (message.type === "avm:url-exclusions") {
        if (!Array.isArray(message.exclusions)) {
          sendResponse({ ok: false, error: "Invalid capture URL selection." });
          return;
        }
        applyCaptureUrlExclusions(message.exclusions);
        sendResponse(buildState());
      } else if (message.type === "avm:inspect") {
        if (message.enabled) enableInspect();
        else disableInspect();
        sendResponse(buildState());
      } else if (message.type === "avm:mockRule") {
        addMockRule(message).then((result) => {
          updateBanner();
          sendResponse({ ok: result.ok, reason: result.reason || null, rule: result.rule || null, state: buildState() });
        });
        return true;
      } else if (message.type === "avm:pin") {
        const pinKey = lastDrawerInfo && lastDrawerInfo.pinKey;
        const capture = getCapture(message.captureId);
        if (!pinKey || !capture || typeof message.path !== "string") {
          sendResponse({ ok: false, reason: "Inspect an ambiguous value first, then pin one of its candidates." });
          return;
        }
        const value = AVM.getByPath(capture.json, message.path);
        if (value == null || typeof value === "object") {
          sendResponse({ ok: false, reason: "Pinned path must resolve to a scalar value." });
          return;
        }
        const pin = {
          key: pinKey, captureId: capture.id, path: message.path, value, url: capture.url,
          text: (lastDrawerInfo.texts && lastDrawerInfo.texts[0]) || "", contextText: lastDrawerInfo.contextText || ""
        };
        savePin(pinKey, pin);
        if (ui && !ui.drawer.hidden && lastDrawerInfo) {
          const match = resolvePinnedMatch(pin, "", lastDrawerInfo.texts[0] || String(value));
          if (match) {
            renderDrawer({
              ...lastDrawerInfo,
              matches: [match],
              total: 1,
              pinned: true,
              unpinnedMatches: lastDrawerInfo.matches,
              notice: "Pinned to " + match.method + " " + displayUrl(match.url) + " · " + match.path + "."
            });
          }
        }
        sendResponse({ ok: true, pin, state: buildState() });
      } else if (message.type === "avm:mockClear") {
        sendResponse(clearScoped());
      } else if (message.type === "avm:clear") {
        clearAllCaptures();
        sendResponse(buildState());
      }
    } catch (error) {
      sendResponse({ ok: false, error: String((error && error.message) || error) });
    }
  });

  loadSession();
  loadCaptureSettings();
  postMockRules();
  notifyBadge();
})();
