/*
 * Shadow-DOM UI construction, Auto marks page scanning, and DOM-mutation observation. Part 4 of the isolated-world content script.
 * Loaded in manifest order with the other content parts; they share one
 * top-level scope. Do not load this file standalone.
 */
"use strict";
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
  ui.bannerMock.disabled = mockRules.length === 0 && pins.size === 0;
  ui.bannerMock.title = ui.bannerMock.disabled
    ? "No mock rules or pinned sources to clear"
    : "Scoped mock rules and pinned sources; click to clear them";
}

