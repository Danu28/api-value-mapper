/*
 * Details drawer rendering and drawer/banner drag and resize. Part 6 of the isolated-world content script.
 * Loaded in manifest order with the other content parts; they share one
 * top-level scope. Do not load this file standalone.
 */
"use strict";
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
  if (button) {
    const previous = button.textContent;
    button.textContent = ok ? "Copied" : "Copy failed";
    button.classList.add(ok ? "copied" : "copy-failed");
    setTimeout(() => {
      button.textContent = previous;
      button.classList.remove("copied", "copy-failed");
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
  const card = h("article", "m-card" + (candidateNumber === 1 ? " is-top" : ""));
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
  const scoreBar = h("div", "m-score-bar");
  scoreBar.setAttribute("role", "img");
  scoreBar.setAttribute("aria-label", "Heuristic score " + match.score + " of 100");
  const scoreFill = h("span", "m-score-fill");
  scoreFill.style.width = Math.max(0, Math.min(100, Number(match.score) || 0)) + "%";
  scoreBar.append(scoreFill);
  card.append(scoreBar);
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
    mockBtn.title = "Tag only this leaf in future responses (changes page data; reload to apply). Leave the custom value empty for an auto-generated token.";
    const customInput = h("input", "mock-custom-input");
    customInput.type = "text";
    customInput.autocomplete = "off";
    customInput.spellcheck = false;
    customInput.disabled = bulkMockInProgress || !spec || existingRule;
    customInput.placeholder = typeof spec.value === "number"
      ? "Custom value (optional), e.g. 10922"
      : "Custom value (optional), e.g. Test User";
    if (typeof spec.value === "number") customInput.inputMode = "decimal";
    customInput.title = "Optional: type your own mock value, then click Mock this value. Leave empty to keep the auto-generated unique token.";
    customInput.setAttribute("aria-label", "Optional custom mock value for " + match.path);
    const customError = h("div", "mock-custom-error");
    customError.hidden = true;
    customError.setAttribute("role", "alert");
    const showCustomError = (message) => {
      customError.textContent = message;
      customError.hidden = false;
      customInput.setAttribute("aria-invalid", "true");
      customInput.focus();
    };
    customInput.addEventListener("input", () => {
      customError.hidden = true;
      customInput.removeAttribute("aria-invalid");
    });
    customInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") mockBtn.click();
    });
    mockBtn.addEventListener("click", async () => {
      if (bulkMockInProgress || !spec) return;
      const raw = customInput.value.trim();
      let specToUse = spec;
      let usedCustom = false;
      if (raw) {
        if (typeof spec.value === "number") {
          const num = Number(raw);
          if (!Number.isFinite(num)) {
            showCustomError("Enter a number for this numeric field, or clear the box to use the auto-generated value.");
            return;
          }
          specToUse = { ...spec, customValue: num };
        } else {
          specToUse = { ...spec, customValue: raw };
        }
        usedCustom = true;
      }
      const created = await addMockRule(specToUse);
      updateBanner();
      renderDrawer({
        ...info,
        notice: created.ok
          ? "Tagged " + match.path + " → " + formatValueDisplay({ value: created.rule.token, type: typeof created.rule.token }) + (usedCustom ? " (your custom value)." : " (auto-generated).") + " Reload the page or refresh data to see it across responses."
          : created.reason
      });
    });
    actions.append(mockBtn, customInput, customError);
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

