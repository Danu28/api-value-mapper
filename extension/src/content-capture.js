/*
 * Capture storage: constants, captured-response storage and indexing, capture domain/URL filters, and mock-rule/pin session persistence. Part 1 of the isolated-world content script; it also performs the load guard.
 * Loaded in manifest order with the other content parts; they share one
 * top-level scope. Do not load this file standalone.
 */
"use strict";
if (window.__apiValueMapperContent) throw new Error("API Value Mapper content scripts already loaded");
window.__apiValueMapperContent = true;

const AVM = globalThis.AVM;
if (!AVM) throw new Error("API Value Mapper matcher (AVM) not loaded");

const SOURCE = "api-value-mapper";
const MAX_CAPTURES = 150;
const MAX_TOTAL_LEAVES = 200000;
const MAX_CAPTURE_BODY_CHARS = 600 * 1024;
const MAX_MOCK_RULES = 100;
const MAX_MOCK_MAP_ENTRIES = 500;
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

function normalizeMockMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (!entries.length || entries.length > MAX_MOCK_MAP_ENTRIES) return null;
  const out = {};
  for (const [key, entry] of entries) {
    if (!key || key.length > 1000) return null;
    if (typeof entry !== "string" && !Number.isFinite(entry)) return null;
    Object.defineProperty(out, key, { value: entry, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function normalizeMockRules(rules) {
  if (!Array.isArray(rules)) return [];
  const out = [];
  for (const rule of rules) {
    if (out.length >= MAX_MOCK_RULES) break;
    if (!rule || typeof rule !== "object") continue;
    if (typeof rule.url !== "string" || !/^https?:\/\//i.test(rule.url) || rule.url.length > 2048) continue;
    if (typeof rule.path !== "string" || !rule.path || rule.path.length > 1000) continue;
    const valueOk = typeof rule.value === "string" ? rule.value.length <= 300 : Number.isFinite(rule.value);
    if (!valueOk || typeof rule.token !== typeof rule.value || rule.token === rule.value) continue;
    if (typeof rule.token === "number" && (!Number.isFinite(rule.token) || (Number.isInteger(rule.value) && !Number.isInteger(rule.token)))) continue;
    if (typeof rule.token !== "string" && typeof rule.token !== "number") continue;
    if (typeof rule.token === "string" && rule.token.length > 2000) continue;
    out.push({ url: rule.url, path: rule.path, value: rule.value, token: rule.token });
  }
  return out;
}

function totalLeafCount() {
  let total = 0;
  for (const capture of captures) total += (capture.segment && capture.segment.leafCount) || 0;
  return total;
}

function evictOldestCapture() {
  const old = captures.shift();
  if (!old) return;
  captureById.delete(old.id);
  if (old.requestKey && captureByRequestKey.get(old.requestKey) === old) captureByRequestKey.delete(old.requestKey);
  if (searchIndex && searchIndex.segments) AVM.removeSegmentIndex(searchIndex, old.id);
  invalidateRecordContext(old.id);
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
  if (!responseText || responseText.length > MAX_CAPTURE_BODY_CHARS) return;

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

  const method = /^[A-Z]{1,10}$/.test(String(raw.method || "GET").toUpperCase()) ? String(raw.method).toUpperCase() : "GET";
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
        operationName: typeof raw.operationName === "string" && raw.operationName ? raw.operationName.slice(0, 100) : null,
        requestBody: typeof raw.requestBody === "string" ? raw.requestBody.slice(0, 20 * 1024) : null,
        requestSequence: requestSequence == null ? previous.requestSequence : requestSequence,
        snapshotObservationCount: unchanged ? previous.snapshotObservationCount + 1 : 1,
        json: unchanged ? previous.json : json,
        responseHash,
        mockMap: normalizeMockMap(raw.mockMap)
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
      operationName: typeof raw.operationName === "string" && raw.operationName ? raw.operationName.slice(0, 100) : null,
      requestBody: typeof raw.requestBody === "string" ? raw.requestBody.slice(0, 20 * 1024) : null,
      json,
      responseHash,
      mockMap: normalizeMockMap(raw.mockMap),
      index: null,
      segment: null
    };
    captures.push(capture);
    captureById.set(capture.id, capture);
    if (requestKey) captureByRequestKey.set(requestKey, capture);

    upsertCaptureSegment(capture);
    while (captures.length > MAX_CAPTURES) evictOldestCapture();
    while (captures.length > 1 && totalLeafCount() > MAX_TOTAL_LEAVES) evictOldestCapture();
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
    if (Array.isArray(savedRules)) mockRules = normalizeMockRules(savedRules);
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
    window.postMessage({ source: SOURCE, kind: "mockRules", rules: mockRules }, location.origin || "*");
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
        mockRules = normalizeMockRules(data.rules);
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
        location.origin || "*"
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

