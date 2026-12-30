/*
 * Shared UI state references and small helpers (element creation, formatting, pins). Part 2 of the isolated-world content script.
 * Loaded in manifest order with the other content parts; they share one
 * top-level scope. Do not load this file standalone.
 */
"use strict";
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

