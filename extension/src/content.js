/*
 * Lifecycle bootstrap: listener registration, inspect enable/disable, popup messaging, and initialization calls. Final part of the isolated-world content script.
 * Loaded in manifest order with the other content parts; they share one
 * top-level scope. Do not load this file standalone.
 */
"use strict";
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
