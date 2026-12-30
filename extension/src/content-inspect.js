/*
 * Hover/click inspection: element context, match computation, and pointer handling. Part 5 of the isolated-world content script.
 * Loaded in manifest order with the other content parts; they share one
 * top-level scope. Do not load this file standalone.
 */
"use strict";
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

