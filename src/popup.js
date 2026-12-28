(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const els = {
    toggle: $("inspect-toggle"),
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
    domains: [],
    captureDomains: null,
    error: null,
    busy: false,
    domainsBusy: false
  };

  let lastSignature = "";
  let pollTimer = 0;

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
    els.mockDesc.textContent =
      state.ruleCount + " mock rule" + (state.ruleCount === 1 ? "" : "s") +
      " · " + state.pinCount + " pinned source" + (state.pinCount === 1 ? "" : "s") +
      ". Pin or mock an ambiguous value in the details panel.";
    els.mockClear.disabled = !connected || state.busy || (state.ruleCount === 0 && state.pinCount === 0);

    if (state.error === "unreachable") {
      els.status.hidden = false;
      els.status.className = "status error";
      els.status.textContent =
        "Can't reach this tab. Content scripts only run on http(s) pages and don't attach to tabs opened before the extension was installed — reload the tab and reopen this popup.";
    } else if (state.error === "no-tab") {
      els.status.hidden = false;
      els.status.className = "status error";
      els.status.textContent = "No active tab found.";
    } else if (state.error === "settings") {
      els.status.hidden = false;
      els.status.className = "status error";
      els.status.textContent = "Could not save the capture domain setting.";
    } else {
      els.status.hidden = true;
      els.status.textContent = "";
    }

    const domains = Array.from(new Set([...state.domains, ...(state.captureDomains || [])])).sort();
    els.domainsDesc.textContent = state.captureDomains === null
      ? "All API response domains are included until you choose a domain."
      : "Only checked API response domains are captured and indexed.";
    els.domainsAll.disabled = !connected || state.domainsBusy || state.captureDomains === null;
    els.domainsList.replaceChildren();
    els.domainsEmpty.hidden = domains.length > 0;
    for (const domain of domains) {
      const label = h("label", "domain-option");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.domain = domain;
      checkbox.checked = state.captureDomains === null || state.captureDomains.includes(domain);
      checkbox.disabled = !connected || state.domainsBusy;
      checkbox.addEventListener("change", () => changeDomain(domain, checkbox.checked));
      label.append(checkbox, h("span", null, domain));
      els.domainsList.append(label);
    }

    let totalValues = 0;
    for (const capture of captures) totalValues += capture.valueCount || 0;
    els.statCaptures.textContent = String(captures.length);
    els.statValues.textContent = String(totalValues);

    const ordered = captures.slice().reverse();
    els.listHead.hidden = ordered.length === 0;
    els.clearBtn.disabled = state.busy || ordered.length === 0;

    if (ordered.length === 0) {
      els.list.replaceChildren();
      els.empty.hidden = false;
      els.empty.textContent = connected
        ? "No JSON API responses captured yet. Use the page (load, filter, refresh), then check back here."
        : "Waiting for the page…";
      return;
    }

    els.empty.hidden = true;
    const fragment = document.createDocumentFragment();
    for (const capture of ordered) fragment.append(renderCapture(capture));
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
      state.domains = [];
      state.captureDomains = null;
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
        state.domains = Array.isArray(response.domains) ? response.domains : [];
        state.captureDomains = Array.isArray(response.captureDomains) ? response.captureDomains : null;
      } else {
        state.connected = false;
        state.error = "unreachable";
        state.inspectEnabled = false;
        state.ruleCount = 0;
        state.pinCount = 0;
        state.captures = [];
        state.domains = [];
        state.captureDomains = null;
      }
    } catch {
      state.connected = false;
      state.error = "unreachable";
      state.inspectEnabled = false;
      state.ruleCount = 0;
      state.pinCount = 0;
      state.captures = [];
      state.domains = [];
      state.captureDomains = null;
    }

    const signature = JSON.stringify([
      state.tabId,
      state.connected,
      state.error,
      state.inspectEnabled,
      state.ruleCount,
      state.pinCount,
      state.busy,
      state.domainsBusy,
      state.domains,
      state.captureDomains,
      state.captures.map((c) => [c.id, c.url, c.method, c.status, c.valueCount, c.operationName, c.durationMs, c.time])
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
      const response = await chrome.tabs.sendMessage(state.tabId, { type: "avm:inspect", enabled: next });
      if (response && response.ok) {
        state.inspectEnabled = !!response.inspectEnabled;
        state.captures = Array.isArray(response.captures) ? response.captures : [];
      }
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
      const response = await chrome.tabs.sendMessage(state.tabId, { type: "avm:clear" });
      if (response && response.ok) {
        state.captures = Array.isArray(response.captures) ? response.captures : [];
      }
    } catch {
      state.error = "unreachable";
      state.connected = false;
    }
    state.busy = false;
    await refresh(true);
  }
  async function changeDomain(domain, enabled) {
    if (!state.connected || state.domainsBusy || state.tabId == null) return;
    const selected = new Set(state.captureDomains === null ? state.domains : state.captureDomains);
    if (enabled) selected.add(domain);
    else selected.delete(domain);
    await saveDomainSelection(Array.from(selected));
  }

  async function saveDomainSelection(domains) {
    if (!state.connected || state.domainsBusy || state.tabId == null) return;
    const selection = domains === null ? null : Array.from(new Set(domains)).sort();
    state.domainsBusy = true;
    render();
    try {
      if (selection === null) await chrome.storage.local.remove("avm:captureDomains");
      else await chrome.storage.local.set({ "avm:captureDomains": selection });
    } catch {
      state.error = "settings";
      state.domainsBusy = false;
      render();
      return;
    }

    state.captureDomains = selection;
    try {
      await chrome.tabs.sendMessage(state.tabId, { type: "avm:domains", domains: selection });
    } catch {
      state.error = "unreachable";
      state.connected = false;
    }
    state.domainsBusy = false;
    await refresh(true);
  }

  async function resetDomainSelection() {
    await saveDomainSelection(null);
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
