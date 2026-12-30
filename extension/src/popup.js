(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const els = {
    toggle: $("inspect-toggle"),
    inspectDesc: $("inspect-desc"),
    mockDesc: $("mock-desc"),
    mockClear: $("mock-clear"),
    status: $("status"),
    domainsDesc: $("domains-desc"),
    domainsList: $("domain-list"),
    domainsEmpty: $("domains-empty"),
    domainsAll: $("domains-all"),
    statCaptures: $("stat-captures"),
    statValues: $("stat-values"),
    listHead: $("list-head"),
    filterRow: $("filter-row"),
    filter: $("capture-filter"),
    list: $("list"),
    clearBtn: $("clear-btn"),
    empty: $("empty")
  };

  const state = {
    tabId: null,
    connected: false,
    inspectEnabled: false,
    ruleCount: 0,
    pinCount: 0,
    captures: [],
    responseCount: 0,
    domains: [],
    urls: [],
    captureDomains: null,
    captureUrlExclusions: [],
    error: null,
    busy: false,
    domainsBusy: false,
    filterText: ""
  };

  let lastSignature = "";
  let pollTimer = 0;
  const expandedDomains = new Set();

  function displayUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.pathname + parsed.search;
    } catch {
      return url;
    }
  }

  function formatClock(time) {
    try {
      return new Date(time).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch {
      return "";
    }
  }

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  }

  function renderCapture(capture) {
    const item = h("li", "cap");

    const top = h("div", "cap-top");
    top.append(h("span", "method method-" + String(capture.method).toLowerCase(), capture.method));
    const url = h("span", "cap-url", displayUrl(capture.url));
    url.title = capture.url;
    top.append(url);
    top.append(h("span", "cap-status " + (capture.status >= 400 || capture.status === 0 ? "err" : "ok"), capture.status || "—"));
    item.append(top);

    const meta = h("div", "cap-meta");
    meta.append(h("span", null, capture.valueCount + (capture.valueCount === 1 ? " value" : " values")));
    if (capture.observationCount > 1) meta.append(h("span", null, capture.observationCount + " responses observed"));
    if (capture.operationName) meta.append(h("span", "cap-op", "GraphQL · " + capture.operationName));
    if (capture.durationMs != null) meta.append(h("span", null, capture.durationMs + " ms"));
    meta.append(h("span", null, formatClock(capture.time)));
    item.append(meta);

    return item;
  }

  function render() {
    const connected = state.connected;
    const captures = state.captures;

    els.toggle.disabled = !connected || state.busy;
    els.toggle.setAttribute("aria-checked", state.inspectEnabled ? "true" : "false");
    els.toggle.setAttribute("aria-busy", state.busy ? "true" : "false");
    if (document.activeElement !== els.filter && els.filter.value !== state.filterText) {
      els.filter.value = state.filterText;
    }
    els.inspectDesc.textContent = state.inspectEnabled
      ? "Select mode is on. Hover a match and click for details. Page clicks are paused; press Esc or Stop to resume."
      : "Turn on Select mode, then hover a value and click to trace its API source.";
    els.mockDesc.textContent =
      state.ruleCount + " mock rule" + (state.ruleCount === 1 ? "" : "s") +
      " · " + state.pinCount + " pinned source" + (state.pinCount === 1 ? "" : "s") +
      ". Pin or mock an ambiguous value in the details panel.";
    els.mockClear.disabled = !connected || state.busy || (state.ruleCount === 0 && state.pinCount === 0);

    let statusMessage = "";
    switch (state.error) {
      case "unreachable":
        statusMessage =
          "Can't reach this tab. Content scripts only run on http(s) pages and don't attach to tabs opened before the extension was installed — reload the tab and reopen this popup.";
        break;
      case "no-tab":
        statusMessage = "No active tab found.";
        break;
      case "settings":
        statusMessage = "Could not save the capture filters.";
        break;
    }
    els.status.hidden = !statusMessage;
    els.status.textContent = statusMessage;

    const urlsByDomain = new Map();
    for (const url of state.urls) {
      if (!urlsByDomain.has(url.domain)) urlsByDomain.set(url.domain, new Set());
      urlsByDomain.get(url.domain).add(url.pathname);
    }
    const domains = Array.from(new Set([
      ...state.domains,
      ...(state.captureDomains || []),
      ...urlsByDomain.keys()
    ])).sort();
    const excludedUrls = new Set(state.captureUrlExclusions);
    els.domainsDesc.textContent = state.captureDomains === null && excludedUrls.size === 0
      ? "All API response domains and URLs are included until you uncheck one."
      : "Only checked domains and URL paths are captured and indexed.";
    els.domainsAll.disabled = !connected || state.domainsBusy || (state.captureDomains === null && excludedUrls.size === 0);
    els.domainsList.replaceChildren();
    els.domainsEmpty.hidden = domains.length > 0;
    domains.forEach((domain, domainIndex) => {
      const group = h("div", "domain-group");
      const row = h("div", "domain-row");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "domain-checkbox";
      checkbox.dataset.domain = domain;
      checkbox.setAttribute("aria-label", "Capture all URLs on " + domain);
      const domainEnabled = state.captureDomains === null || state.captureDomains.includes(domain);
      const paths = Array.from(urlsByDomain.get(domain) || []).sort();
      const expanded = expandedDomains.has(domain);
      const urlListId = "domain-url-list-" + domainIndex;
      checkbox.checked = domainEnabled;
      checkbox.indeterminate = domainEnabled && paths.some((pathname) => excludedUrls.has(captureUrlKey(domain, pathname)));
      checkbox.disabled = !connected || state.domainsBusy;
      checkbox.addEventListener("change", () => changeDomain(domain, checkbox.checked));

      const toggle = h("button", "domain-toggle");
      toggle.type = "button";
      toggle.dataset.domain = domain;
      toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      toggle.setAttribute("aria-controls", urlListId);
      toggle.disabled = !connected || paths.length === 0;
      toggle.append(h("span", "domain-name", domain), h("span", "domain-chevron", expanded ? "▾" : "▸"));
      toggle.addEventListener("click", () => {
        if (expandedDomains.has(domain)) expandedDomains.delete(domain);
        else expandedDomains.add(domain);
        render();
      });
      row.append(checkbox, toggle);
      group.append(row);

      if (paths.length) {
        const urlList = h("div", "url-list");
        urlList.id = urlListId;
        urlList.hidden = !expanded;
        for (const pathname of paths) {
          const urlLabel = h("label", "url-option");
          const urlCheckbox = document.createElement("input");
          urlCheckbox.type = "checkbox";
          urlCheckbox.dataset.domain = domain;
          urlCheckbox.dataset.pathname = pathname;
          urlCheckbox.checked = domainEnabled && !excludedUrls.has(captureUrlKey(domain, pathname));
          urlCheckbox.disabled = !connected || state.domainsBusy || !domainEnabled;
          urlCheckbox.addEventListener("change", () => changeUrl(domain, pathname, urlCheckbox.checked));
          urlLabel.append(urlCheckbox, h("span", null, pathname));
          urlList.append(urlLabel);
        }
        group.append(urlList);
      }
      els.domainsList.append(group);
    });

    let totalValues = 0;
    for (const capture of captures) totalValues += capture.valueCount || 0;
    els.statCaptures.textContent = String(state.responseCount);
    els.statValues.textContent = String(totalValues);

    const ordered = captures.slice().sort((a, b) => (b.time || 0) - (a.time || 0));
    els.listHead.hidden = ordered.length === 0;
    els.filterRow.hidden = ordered.length === 0;
    els.clearBtn.disabled = state.busy || ordered.length === 0;

    const needle = state.filterText.trim().toLowerCase();
    const visible = needle
      ? ordered.filter((c) =>
          [c.url, c.method, c.operationName, c.status].some((field) =>
            String(field == null ? "" : field).toLowerCase().includes(needle)
          )
        )
      : ordered;

    if (ordered.length === 0) {
      els.list.replaceChildren();
      els.empty.hidden = false;
      els.empty.textContent = connected
        ? "No JSON API responses captured yet. Reload the page or trigger an API action (for example, search, filter, or refresh)."
        : state.error === "no-tab"
          ? "No active tab is available to capture."
          : state.error === "unreachable"
            ? "No captures available: open an HTTP(S) page and reload it if the extension was installed or reloaded while this tab was open."
            : "Connecting to this page…";
      return;
    }

    if (visible.length === 0) {
      els.list.replaceChildren();
      els.empty.hidden = false;
      els.empty.textContent = "No snapshots match \u201C" + state.filterText.trim() + "\u201D. Clear the filter to see all " + ordered.length + ".";
      return;
    }

    els.empty.hidden = true;
    const fragment = document.createDocumentFragment();
    for (const capture of visible) fragment.append(renderCapture(capture));
    els.list.replaceChildren(fragment);
  }

  async function refresh(force) {
    let tab;
    try {
      tab = await getActiveTab();
    } catch {
      tab = null;
    }

    if (!tab || tab.id == null) {
      state.tabId = null;
      state.connected = false;
      state.error = "no-tab";
      state.inspectEnabled = false;
      state.ruleCount = 0;
      state.pinCount = 0;
      state.captures = [];
      state.responseCount = 0;
      state.domains = [];
      state.urls = [];
      state.captureDomains = null;
      state.captureUrlExclusions = [];
      render();
      return;
    }

    state.tabId = tab.id;
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { type: "avm:state" });
      if (response && response.ok) {
        state.connected = true;
        state.error = null;
        state.inspectEnabled = !!response.inspectEnabled;
        state.ruleCount = Array.isArray(response.mockRules) ? response.mockRules.length : 0;
        state.pinCount = Array.isArray(response.pins) ? response.pins.length : 0;
        state.captures = Array.isArray(response.captures) ? response.captures : [];
        state.responseCount = Number.isFinite(response.responseCount) ? response.responseCount : state.captures.length;
        state.domains = Array.isArray(response.domains) ? response.domains : [];
        state.urls = Array.isArray(response.urls) ? response.urls : [];
        state.captureDomains = Array.isArray(response.captureDomains) ? response.captureDomains : null;
        state.captureUrlExclusions = Array.isArray(response.captureUrlExclusions) ? response.captureUrlExclusions : [];
      } else {
        state.connected = false;
        state.error = "unreachable";
        state.inspectEnabled = false;
        state.ruleCount = 0;
        state.pinCount = 0;
        state.captures = [];
        state.domains = [];
        state.urls = [];
        state.captureDomains = null;
        state.captureUrlExclusions = [];
      }
    } catch {
      state.connected = false;
      state.error = "unreachable";
      state.inspectEnabled = false;
      state.ruleCount = 0;
      state.pinCount = 0;
      state.captures = [];
      state.responseCount = 0;
      state.domains = [];
      state.urls = [];
      state.captureDomains = null;
      state.captureUrlExclusions = [];
    }

    const signature = JSON.stringify([
      state.tabId,
      state.connected,
      state.responseCount,
      state.error,
      state.inspectEnabled,
      state.ruleCount,
      state.pinCount,
      state.busy,
      state.domainsBusy,
      state.domains,
      state.urls,
      state.captureDomains,
      state.captureUrlExclusions,
      state.captures.map((c) => [c.id, c.url, c.method, c.status, c.valueCount, c.operationName, c.durationMs, c.time, c.observationCount])
    ]);
    if (force || signature !== lastSignature) {
      lastSignature = signature;
      render();
    }
  }

  async function toggleInspect() {
    if (!state.connected || state.busy || state.tabId == null) return;
    state.busy = true;
    render();
    const next = !state.inspectEnabled;
    try {
      await chrome.tabs.sendMessage(state.tabId, { type: "avm:inspect", enabled: next });
    } catch {
      state.error = "unreachable";
      state.connected = false;
    }
    state.busy = false;
    await refresh(true);
  }

  async function clearCaptures() {
    if (!state.connected || state.busy || state.tabId == null) return;
    state.busy = true;
    render();
    try {
      await chrome.tabs.sendMessage(state.tabId, { type: "avm:clear" });
    } catch {
      state.error = "unreachable";
      state.connected = false;
    }
    state.busy = false;
    await refresh(true);
  }
  function captureUrlKey(domain, pathname) {
    return JSON.stringify([domain, pathname]);
  }

  async function changeDomain(domain, enabled) {
    if (!state.connected || state.domainsBusy || state.tabId == null) return;
    let selected = state.captureDomains === null ? null : new Set(state.captureDomains);
    if (state.captureDomains === null && !enabled) selected = new Set(state.domains);
    if (selected) {
      if (enabled) selected.add(domain);
      else selected.delete(domain);
    }
    const exclusions = new Set(state.captureUrlExclusions);
    if (enabled) {
      for (const key of exclusions) {
        try {
          if (JSON.parse(key)[0] === domain) exclusions.delete(key);
        } catch {
          exclusions.delete(key);
        }
      }
    }
    await saveCaptureSelection(selected === null ? null : Array.from(selected), Array.from(exclusions));
  }

  async function changeUrl(domain, pathname, enabled) {
    if (!state.connected || state.domainsBusy || state.tabId == null) return;
    const exclusions = new Set(state.captureUrlExclusions);
    const key = captureUrlKey(domain, pathname);
    if (enabled) exclusions.delete(key);
    else exclusions.add(key);
    await saveCaptureSelection(state.captureDomains, Array.from(exclusions));
  }

  async function saveCaptureSelection(domains, exclusions) {
    if (!state.connected || state.domainsBusy || state.tabId == null) return;
    const domainSelection = domains === null ? null : Array.from(new Set(domains)).sort();
    const urlSelection = Array.from(new Set(exclusions)).sort();
    state.domainsBusy = true;
    render();
    try {
      if (domainSelection === null) await chrome.storage.local.remove("avm:captureDomains");
      else await chrome.storage.local.set({ "avm:captureDomains": domainSelection });
      if (urlSelection.length) await chrome.storage.local.set({ "avm:captureUrlExclusions": urlSelection });
      else await chrome.storage.local.remove("avm:captureUrlExclusions");
    } catch {
      state.error = "settings";
      state.domainsBusy = false;
      render();
      return;
    }

    state.captureDomains = domainSelection;
    state.captureUrlExclusions = urlSelection;
    try {
      await chrome.tabs.sendMessage(state.tabId, { type: "avm:domains", domains: domainSelection });
      await chrome.tabs.sendMessage(state.tabId, { type: "avm:url-exclusions", exclusions: urlSelection });
    } catch {
      state.error = "unreachable";
      state.connected = false;
    }
    state.domainsBusy = false;
    await refresh(true);
  }

  async function resetDomainSelection() {
    await saveCaptureSelection(null, []);
  }

  async function clearScoped() {
    if (!state.connected || state.busy || state.tabId == null) return;
    state.busy = true;
    render();
    try {
      await chrome.tabs.sendMessage(state.tabId, { type: "avm:mockClear" });
    } catch {
      state.error = "unreachable";
      state.connected = false;
    }
    state.busy = false;
    await refresh(true);
  }


  els.filter.addEventListener("input", () => {
    state.filterText = els.filter.value;
    render();
  });
  els.toggle.addEventListener("click", toggleInspect);
  els.mockClear.addEventListener("click", clearScoped);
  els.clearBtn.addEventListener("click", clearCaptures);
  els.domainsAll.addEventListener("click", resetDomainSelection);

  refresh(true).then(() => {
    pollTimer = setInterval(() => refresh(false), 750);
  });

  window.addEventListener("unload", () => {
    clearInterval(pollTimer);
  });
})();
