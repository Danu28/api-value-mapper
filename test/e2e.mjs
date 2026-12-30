/*
 * End-to-end test for API Value Mapper.
 *
 * Spawns demo/server.mjs, launches Chrome with the unpacked extension, drives the demo page
 * through raw CDP (no npm dependencies), and verifies captures, inspect overlay, drawer, popup.
 *
 * Usage: node test/e2e.mjs
 * Env:   CHROME_PATH=<browser binary>   AVM_KEEP=1 (keep profile dir / screenshots)
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const extensionDir = path.join(root, "extension");
const artifactsDir = path.join(here, "artifacts");

// Branded Chrome 137+ ignores --load-extension, so prefer Edge / Chromium / Chrome for Testing.
// Override with CHROME_PATH=<path to Chrome for Testing or Chromium>.
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome for Testing\\Application\\chrome.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
].filter(Boolean);

const chromePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!chromePath) throw new Error("No Chrome/Edge binary found. Set CHROME_PATH.");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, fn, timeoutMs = 12000, intervalMs = 100) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error("Timed out waiting for " + label + (lastError ? ": " + lastError.message : ""));
}

class CDP {
  constructor(wsUrl, label) {
    this.wsUrl = wsUrl;
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", () => reject(new Error("CDP socket error for " + this.label)), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
      const msg = JSON.parse(raw);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message + " (" + this.label + ")"));
        else resolve(msg.result);
      }
    });
    return this;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const err = res.exceptionDetails.exception;
      throw new Error("Evaluate failed (" + this.label + "): " + ((err && err.description) || res.exceptionDetails.text) + "\n" + expression);
    }
    return res.result ? res.result.value : undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function listTargets(port) {
  const response = await fetch("http://127.0.0.1:" + port + "/json/list");
  if (!response.ok) throw new Error("Target list failed: " + response.status);
  return response.json();
}

async function clickAt(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

async function hoverAt(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
}


async function centerOf(cdp, expression) {
  return cdp.evaluate(`(() => { const el = ${expression}; if (!el) throw new Error("element not found"); el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
}

async function dragSelectText(cdp, expression, text) {
  const points = await cdp.evaluate(`(() => {
    const el = ${expression};
    if (!el) throw new Error("selection target not found");
    const needle = ${JSON.stringify(text)};
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = node.nodeValue.indexOf(needle);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + needle.length);
      const rect = range.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      return { start: { x: rect.left + 1, y }, end: { x: rect.right - 1, y } };
    }
    throw new Error("selection text not found");
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: points.start.x, y: points.start.y });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: points.start.x,
    y: points.start.y,
    button: "left",
    buttons: 1,
    clickCount: 1
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: points.end.x,
    y: points.end.y,
    button: "left",
    buttons: 1
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: points.end.x,
    y: points.end.y,
    button: "left",
    buttons: 0,
    clickCount: 1
  });
}
async function resizeDrawerBy(cdp, dx, dy) {
  const start = await cdp.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const drawer = sr.querySelector(".drawer");
    const handle = sr.querySelector(".d-resize-handle");
    const rect = drawer.getBoundingClientRect();
    const grip = handle.getBoundingClientRect();
    return { width: rect.width, height: rect.height, point: { x: grip.left + grip.width / 2, y: grip.top + grip.height / 2 } };
  })()`);
  const end = { x: start.point.x + dx, y: start.point.y + dy };
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.point.x, y: start.point.y });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: start.point.x, y: start.point.y, button: "left", buttons: 1, clickCount: 1
  });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: end.x, y: end.y, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1
  });
  return cdp.evaluate(`(() => {
    const rect = document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").getBoundingClientRect();
    return { width: rect.width, height: rect.height, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, viewWidth: innerWidth, viewHeight: innerHeight };
  })()`);
}

async function dragDrawerBy(cdp, dx, dy) {
  const start = await cdp.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const drawer = sr.querySelector(".drawer");
    const handle = sr.querySelector(".d-drag-handle");
    const rect = drawer.getBoundingClientRect();
    const grip = handle.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: window.innerWidth,
      height: window.innerHeight,
      point: { x: grip.left + grip.width / 2, y: grip.top + grip.height / 2 }
    };
  })()`);
  const end = { x: start.point.x + dx, y: start.point.y + dy };
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.point.x, y: start.point.y });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: start.point.x, y: start.point.y, button: "left", buttons: 1, clickCount: 1
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: end.x, y: end.y, button: "left", buttons: 1
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1
  });
  return cdp.evaluate(`(() => {
    const rect = document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: window.innerWidth, height: window.innerHeight };
  })()`);
}
async function dragBannerBy(cdp, dx, dy) {
  const start = await cdp.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const banner = sr.querySelector(".banner");
    const grip = sr.querySelector(".banner-grip");
    const rect = banner.getBoundingClientRect();
    const handle = grip.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, viewWidth: innerWidth, viewHeight: innerHeight, point: { x: handle.left + handle.width / 2, y: handle.top + handle.height / 2 } };
  })()`);
  const end = { x: start.point.x + dx, y: start.point.y + dy };
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.point.x, y: start.point.y });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: start.point.x, y: start.point.y, button: "left", buttons: 1, clickCount: 1
  });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: end.x, y: end.y, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1
  });
  return cdp.evaluate(`(() => {
    const rect = document.querySelector("#avm-host").shadowRoot.querySelector(".banner").getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, viewWidth: innerWidth, viewHeight: innerHeight };
  })()`);
}

async function centerOfText(cdp, expression, text) {
  return cdp.evaluate(`(() => {
    const el = ${expression};
    if (!el) throw new Error("text element not found");
    el.scrollIntoView({ block: "center", inline: "center" });
    const needle = ${JSON.stringify(text)};
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = node.nodeValue.indexOf(needle);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + needle.length);
      const rect = range.getBoundingClientRect();
      const container = el.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        width: Math.round(rect.width),
        containerWidth: Math.round(container.width)
      };
    }
    throw new Error("text fragment not found");
  })()`);
}

const step = (name) => console.log("• " + name);

const demoPort = 4300 + Math.floor(Math.random() * 500);
const cdpPort = 9200 + Math.floor(Math.random() * 500);
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "avm-e2e-"));
const demoUrl = "http://127.0.0.1:" + demoPort + "/";

const children = [];
let chromeStderr = "";
let sw = null;
let page = null;
let popup = null;

function cleanup() {
  for (const child of children) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
  if (sw) sw.close();
  if (page) page.close();
  if (popup) popup.close();
  if (!process.env.AVM_KEEP) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* ignore */
    }
  }
}

try {
  fs.mkdirSync(artifactsDir, { recursive: true });

  // ---------------------------------------------------------------------------
  // 1. Start demo server + Chrome with unpacked extension
  // ---------------------------------------------------------------------------
  step("Starting demo server on port " + demoPort);
  const server = spawn(process.execPath, [path.join(root, "demo", "server.mjs")], {
    env: { ...process.env, PORT: String(demoPort), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(server);
  await waitFor("demo server", async () => {
    const response = await fetch("http://127.0.0.1:" + demoPort + "/api/profile");
    return response.ok;
  }, 8000);

  step("Launching Chrome: " + chromePath);
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate,msEdgeTranslate",
      "--user-data-dir=" + profileDir,
      "--disable-extensions-except=" + extensionDir,
      "--load-extension=" + extensionDir,
      "--remote-debugging-port=" + cdpPort,
      "--window-size=1280,900",
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  children.push(chrome);
  chrome.stderr.on("data", (chunk) => {
    chromeStderr += chunk.toString();
  });

  await waitFor("Chrome CDP endpoint", async () => {
    const response = await fetch("http://127.0.0.1:" + cdpPort + "/json/version");
    return response.ok;
  }, 15000);
  const targets = await waitFor("page target", async () => {
    const list = await listTargets(cdpPort);
    return list.some((target) => target.type === "page") ? list : null;
  }, 8000);
  const pageTarget = targets.find((target) => target.type === "page");

  // ---------------------------------------------------------------------------
  // 2. Load demo page, verify captures
  // ---------------------------------------------------------------------------
  page = await new CDP(pageTarget.webSocketDebuggerUrl, "page").connect();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  step("Navigating to " + demoUrl);
  await page.send("Page.navigate", { url: demoUrl });

  await waitFor("demo orders to render", async () => {
    const count = await page.evaluate(`document.querySelectorAll("#orders-body tr[data-order-id]").length`);
    return count === 6;
  }, 12000);
  await sleep(400);

  step("Waiting for extension service worker target");
  const extTarget = await waitFor("extension service worker", async () => {
    const list = await listTargets(cdpPort);
    return list.find(
      (target) =>
        target.type === "service_worker" &&
        String(target.url).startsWith("chrome-extension://") &&
        String(target.url).endsWith("/src/background.js")
    );
  }, 15000);
  const extensionId = new URL(extTarget.url).host;
  sw = await new CDP(extTarget.webSocketDebuggerUrl, "service-worker").connect();
  await sw.send("Runtime.enable");

  const tabs = await sw.evaluate(`chrome.tabs.query({}).then((list) => list.map((t) => ({ id: t.id, url: t.url || "", active: !!t.active, windowId: t.windowId })))`);
  const demoTab = tabs.find((tab) => tab.url.startsWith(demoUrl)) || tabs.find((tab) => tab.active);
  assert.ok(demoTab && demoTab.id != null, "demo tab not found: " + JSON.stringify(tabs));
  const demoTabId = demoTab.id;
  const sendToTab = (message) => sw.evaluate(`chrome.tabs.sendMessage(${demoTabId}, ${JSON.stringify(message)})`);

  const state1 = await waitFor("5 captured responses", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state && state.ok && state.captures.length >= 5 ? state : null;
  }, 8000);

  const urls = state1.captures.map((capture) => capture.url);
  for (const expected of [
    "/api/profile",
    "/api/orders?status=all",
    "/api/graphql",
    "/api/team",
    "/api/announcements"
  ]) {
    assert.ok(urls.some((url) => url.includes(expected)), "missing capture " + expected + " in " + JSON.stringify(urls));
  }
  const gql = state1.captures.find((capture) => capture.url.includes("/api/graphql"));
  assert.equal(gql.method, "POST");
  assert.equal(gql.operationName, "ProductDetails");
  assert.equal(state1.inspectEnabled, false);
  console.log("  captured:", state1.captures.map((c) => c.method + " " + new URL(c.url).pathname).join(", "));

  // ---------------------------------------------------------------------------
  // 3. Enable Select mode and hover-preview a match
  // ---------------------------------------------------------------------------
  step("Enabling Select mode");
  const enabled = await sendToTab({ type: "avm:inspect", enabled: true });
  assert.equal(enabled.inspectEnabled, true);

  const mode = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    return {
      banner: sr.querySelector(".banner-text").textContent,
      rect: getComputedStyle(sr.querySelector(".hoverbox")).display,
      drawerHidden: sr.querySelector(".drawer").hidden,
      autoMarks: sr.querySelector(".banner-marks").getAttribute("aria-pressed"),
      marks: sr.querySelectorAll(".mark").length
    };
  })()`);
  assert.match(mode.banner, /Select mode · hover a match/);
  assert.equal(mode.rect, "none", "preview rectangle should wait until the pointer hovers a match");
  assert.equal(mode.drawerHidden, true);
  assert.equal(mode.autoMarks, "false", "page-wide auto marks should start off");
  assert.equal(mode.marks, 0);

  step("Turning page-wide auto marks on");
  const markTogglePoint = await page.evaluate(`(() => {
    const button = document.querySelector("#avm-host").shadowRoot.querySelector(".banner-marks");
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await clickAt(page, markTogglePoint.x, markTogglePoint.y);
  const autoMarked = await waitFor("page-wide marks", async () => {
    const state = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      return { count: sr.querySelectorAll(".mark").length, pressed: sr.querySelector(".banner-marks").getAttribute("aria-pressed") };
    })()`);
    return state.count > 10 && state.pressed === "true" ? state : null;
  }, 6000);
  assert.ok(autoMarked.count > 10);
  const autoMarksShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "auto-marks.png"), Buffer.from(autoMarksShot.data, "base64"));

  step("Rescanning form values and visibility changes");
  await page.evaluate(`(() => {
    const root = document.createElement("div");
    root.id = "avm-auto-mark-fields";
    root.style.position = "fixed";
    root.style.left = "16px";
    root.style.top = "120px";
    root.style.display = "grid";
    root.style.gap = "4px";
    const input = document.createElement("input");
    input.value = "Maya Chen";
    const textarea = document.createElement("textarea");
    textarea.value = "Maya Chen";
    const select = document.createElement("select");
    const option = document.createElement("option");
    option.value = "Maya Chen";
    option.textContent = "Maya Chen";
    select.append(option);
    root.append(input, textarea, select);
    document.body.append(root);
  })()`);
  const fieldMarkState = await waitFor("all form controls auto-marked", async () => {
    const state = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const fields = Array.from(document.querySelectorAll("#avm-auto-mark-fields > *"));
      const marks = Array.from(sr.querySelectorAll(".mark"));
      return fields.map((field) => {
        const rect = field.getBoundingClientRect();
        const transform = "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px)";
        return marks.some((mark) => mark.style.display === "block" && mark.style.transform === transform && mark.style.width === Math.round(rect.width) + "px");
      });
    })()`);
    return state.length === 3 && state.every(Boolean) ? state : null;
  }, 6000);
  assert.equal(fieldMarkState.length, 3, "input, textarea and select values should be scanned");

  await page.evaluate(`(() => {
    const textarea = document.querySelector("#avm-auto-mark-fields textarea");
    textarea.value = "unmatched textarea value";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor("textarea value rescanned", async () => {
    const state = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const fields = Array.from(document.querySelectorAll("#avm-auto-mark-fields > *"));
      const marks = Array.from(sr.querySelectorAll(".mark"));
      return fields.map((field) => {
        const rect = field.getBoundingClientRect();
        const transform = "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px)";
        return marks.some((mark) => mark.style.display === "block" && mark.style.transform === transform && mark.style.width === Math.round(rect.width) + "px");
      });
    })()`);
    return state[0] && !state[1] && state[2] ? state : null;
  }, 4000);

  await page.evaluate(`(() => {
    const input = document.querySelector("#avm-auto-mark-fields input");
    input.style.visibility = "hidden";
  })()`);
  await waitFor("hidden field mark removed", async () => {
    const state = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const field = document.querySelector("#avm-auto-mark-fields input");
      const rect = field.getBoundingClientRect();
      const transform = "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px)";
      return Array.from(sr.querySelectorAll(".mark")).some((mark) => mark.style.display === "block" && mark.style.transform === transform && mark.style.width === Math.round(rect.width) + "px");
    })()`);
    return state === false ? { removed: true } : null;
  }, 4000);
  await page.evaluate(`(() => { document.querySelector("#avm-auto-mark-fields input").style.visibility = ""; })()`);
  await waitFor("restored field mark reappears", async () => {
    const state = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const field = document.querySelector("#avm-auto-mark-fields input");
      const rect = field.getBoundingClientRect();
      const transform = "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px)";
      return Array.from(sr.querySelectorAll(".mark")).some((mark) => mark.style.display === "block" && mark.style.transform === transform && mark.style.width === Math.round(rect.width) + "px");
    })()`);
    return state ? state : null;
  }, 4000);
  await page.evaluate(`(() => {
    window.__avmFieldMarkKeys = Array.from(document.querySelectorAll("#avm-auto-mark-fields > *")).map((field) => {
      const rect = field.getBoundingClientRect();
      return "translate(" + Math.round(rect.left) + "px, " + Math.round(rect.top) + "px)|" + Math.round(rect.width) + "px";
    });
    document.getElementById("avm-auto-mark-fields").remove();
  })()`);
  await waitFor("temporary form marks cleared", async () => {
    const cleared = await page.evaluate(`(() => {
      const keys = window.__avmFieldMarkKeys || [];
      const current = Array.from(document.querySelector("#avm-host").shadowRoot.querySelectorAll(".mark"))
        .map((mark) => mark.style.transform + "|" + mark.style.width);
      return keys.length && keys.every((key) => !current.includes(key));
    })()`);
    return cleared ? true : null;
  }, 4000);

  step("Turning page-wide auto marks off");
  const markOffPoint = await page.evaluate(`(() => {
    const button = document.querySelector("#avm-host").shadowRoot.querySelector(".banner-marks");
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await clickAt(page, markOffPoint.x, markOffPoint.y);
  const marksOff = await waitFor("page-wide marks cleared", async () => {
    const state = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      return { count: sr.querySelectorAll(".mark").length, pressed: sr.querySelector(".banner-marks").getAttribute("aria-pressed") };
    })()`);
    return state.count === 0 && state.pressed === "false" ? state : null;
  }, 4000);
  assert.equal(marksOff.count, 0);

  step("Hovering the first order total previews its match");
  const totalPoint = await centerOf(page, `document.querySelector('[data-testid="order-total"]')`);
  await hoverAt(page, totalPoint.x, totalPoint.y);
  const preview = await waitFor("hover match preview", async () => {
    const info = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const box = sr.querySelector(".hoverbox");
      const tooltip = sr.querySelector(".tooltip");
      const target = document.elementFromPoint(${totalPoint.x}, ${totalPoint.y});
      return {
        rect: box.style.display,
        marked: box.classList.contains("marked"),
        width: box.style.width,
        expectedWidth: Math.round(target.getBoundingClientRect().width) + "px",
        tooltip: tooltip.style.display,
        text: tooltip.textContent,
        matchedText: sr.querySelector(".tt-matched-text").textContent,
        path: sr.querySelector(".tt-path").textContent
      };
    })()`);
    return info.rect === "block" && info.tooltip === "block" ? info : null;
  }, 4000);
  assert.equal(preview.marked, true);
  assert.equal(preview.width, preview.expectedWidth);
  assert.equal(preview.path, "data.orders[0].total");
  assert.match(preview.matchedText, /1,249\.50/);
  assert.match(preview.text, /GET/);
  assert.match(preview.text, /\/api\/orders\?status=all/);
  assert.match(preview.text, /1249\.5/);
  assert.match(preview.text, /formatted number match/);
  assert.match(preview.text, new RegExp("Heuristic score [0-9]+/100"));
  assert.match(preview.text, /not a probability/);
  const hoverShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "hover-preview.png"), Buffer.from(hoverShot.data, "base64"));

  step("Hovering a currency token inside slash-delimited text");
  const originalProductPrice = await page.evaluate(`document.querySelector("#product-price").textContent`);
  await page.evaluate('document.querySelector("#product-price").textContent = "$129.99/month for 10 pages/month"');
  const pricePoint = await centerOfText(page, `document.querySelector("#product-price")`, "$129.99");
  await hoverAt(page, pricePoint.x, pricePoint.y);
  const pricePreview = await waitFor("partial currency preview", async () => {
    const info = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const box = sr.querySelector(".hoverbox");
      const target = document.querySelector("#product-price");
      return {
        rect: box.style.display,
        width: parseFloat(box.style.width),
        targetWidth: target.getBoundingClientRect().width,
        text: sr.querySelector(".tt-matched-text").textContent,
        matchType: sr.querySelector(".tt-match").textContent,
        path: sr.querySelector(".tt-path").textContent
      };
    })()`);
    return info.rect === "block" ? info : null;
  }, 4000);
  assert.ok(pricePreview.width < pricePreview.targetWidth, "the rectangle should cover the hovered price token, not the whole text node");
  assert.ok(pricePreview.text.includes("$129.99"));
  assert.match(pricePreview.path, /price$/i);
  assert.match(pricePreview.matchType, /formatted number match/);
  const partialPriceShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "partial-price-preview.png"), Buffer.from(partialPriceShot.data, "base64"));
  await clickAt(page, pricePoint.x, pricePoint.y);
  const priceDrawer = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    return { text: sr.querySelector(".drawer").innerText, path: sr.querySelector(".m-path").textContent };
  })()`);
  assert.match(priceDrawer.path, /price$/i);
  assert.ok(priceDrawer.text.includes("129.99"));
  await page.evaluate(`document.querySelector("#product-price").textContent = ${JSON.stringify(originalProductPrice)};`);

  step("Clicking the previewed total opens match details");
  const totalClickPoint = await centerOf(page, `document.querySelector('[data-testid="order-total"]')`);
  await clickAt(page, totalClickPoint.x, totalClickPoint.y);
  await sleep(200);
  const drawer1 = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const drawer = sr.querySelector(".drawer");
    return {
      hidden: drawer.hidden,
      text: drawer.innerText,
      rect: sr.querySelector(".hoverbox").style.display,
      tooltip: sr.querySelector(".tooltip").style.display
    };
  })()`);
  assert.equal(drawer1.hidden, false, "drawer should open after click");
  assert.equal(drawer1.rect, "none", "the hover preview should clear when the drawer opens");
  assert.equal(drawer1.tooltip, "none");
  assert.match(drawer1.text, /\$1,249\.50/);
  assert.match(drawer1.text, /data\.orders\[0\]\.total/);
  assert.match(drawer1.text, /\/api\/orders\?status=all/);
  assert.match(drawer1.text, /=\s*1249\.5/);
  assert.match(drawer1.text, /formatted number match/);
  assert.match(drawer1.text, /Heuristic score · not a probability/);
  assert.match(drawer1.text, new RegExp("[0-9]+/100"));
  // Ranker v2 scales context signals (origin x1.5, path-key x2) instead of v1 raw points.
  assert.ok(drawer1.text.includes("Same page origin (+9)"));
  assert.ok(drawer1.text.includes("Response key aligns with UI context (+16)"));

  const drawerSizeBefore = await page.evaluate(`(() => {
    const rect = document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  })()`);
  const smallerDrawer = await resizeDrawerBy(page, -80, -80);
  assert.ok(smallerDrawer.width < drawerSizeBefore.width);
  assert.ok(smallerDrawer.height < drawerSizeBefore.height);
  assert.ok(smallerDrawer.left >= 0 && smallerDrawer.top >= 0);
  assert.ok(smallerDrawer.right <= smallerDrawer.viewWidth && smallerDrawer.bottom <= smallerDrawer.viewHeight);
  const resizedShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "drawer-resized.png"), Buffer.from(resizedShot.data, "base64"));
  const restoredSize = await resizeDrawerBy(page, drawerSizeBefore.width - smallerDrawer.width, drawerSizeBefore.height - smallerDrawer.height);
  assert.ok(Math.abs(restoredSize.width - drawerSizeBefore.width) <= 2);
  assert.ok(Math.abs(restoredSize.height - drawerSizeBefore.height) <= 2);

  step("Moving the drawer exposes page content underneath");
  const drawerBeforeMove = await page.evaluate(`(() => {
    const rect = document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").getBoundingClientRect();
    return { left: rect.left, top: rect.top };
  })()`);
  const movedDrawer = await dragDrawerBy(page, -600, 24);
  assert.ok(movedDrawer.left < drawerBeforeMove.left - 100);
  assert.ok(movedDrawer.left >= 0 && movedDrawer.top >= 0);
  assert.ok(movedDrawer.right <= movedDrawer.width && movedDrawer.bottom <= movedDrawer.height);
  const exposedPoint = await centerOfText(page, `document.querySelector("#product-price")`, "$129.99");
  await hoverAt(page, exposedPoint.x, exposedPoint.y);
  const exposedPreview = await waitFor("preview on content exposed by moving drawer", async () => {
    const path = await page.evaluate(`document.querySelector("#avm-host").shadowRoot.querySelector(".tt-path").textContent`);
    return path.endsWith(".price") ? path : null;
  }, 4000);
  assert.match(exposedPreview, /price$/i);
  const movedDrawerShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "drawer-moved.png"), Buffer.from(movedDrawerShot.data, "base64"));
  await dragDrawerBy(page, drawerBeforeMove.left - movedDrawer.left, drawerBeforeMove.top - movedDrawer.top);
  const restoredDrawer = await page.evaluate(`(() => {
    const rect = document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").getBoundingClientRect();
    return { left: rect.left, top: rect.top };
  })()`);
  assert.ok(Math.abs(restoredDrawer.left - drawerBeforeMove.left) <= 2);
  assert.ok(Math.abs(restoredDrawer.top - drawerBeforeMove.top) <= 2);

  step("Moving the Select toolbar");
  const bannerBeforeMove = await page.evaluate(`(() => {
    const rect = document.querySelector("#avm-host").shadowRoot.querySelector(".banner").getBoundingClientRect();
    return { left: rect.left, top: rect.top };
  })()`);
  const movedBanner = await dragBannerBy(page, -220, -100);
  assert.ok(movedBanner.left < bannerBeforeMove.left - 100);
  assert.ok(movedBanner.left >= 0 && movedBanner.top >= 0);
  assert.ok(movedBanner.right <= movedBanner.viewWidth && movedBanner.bottom <= movedBanner.viewHeight);
  const restoredBanner = await dragBannerBy(page, bannerBeforeMove.left - movedBanner.left, bannerBeforeMove.top - movedBanner.top);
  assert.ok(Math.abs(restoredBanner.left - bannerBeforeMove.left) <= 2);
  assert.ok(Math.abs(restoredBanner.top - bannerBeforeMove.top) <= 2);

  // ---------------------------------------------------------------------------
  // 5. Exact text match + response preview + copy button
  // ---------------------------------------------------------------------------
  step("Updating a repeated request to its latest response");
  const profileBeforeRepeat = state1.captures.find((capture) => capture.method === "GET" && new URL(capture.url).pathname === "/api/profile");
  assert.ok(profileBeforeRepeat, "initial profile response should be captured");
  await page.evaluate("fetch('/api/profile', { cache: 'no-store' }).then((response) => response.json())");
  const repeatedProfileState = await waitFor("profile response replaces its previous snapshot", async () => {
    const state = await sendToTab({ type: "avm:state" });
    const profiles = state.captures.filter((capture) => capture.method === "GET" && new URL(capture.url).pathname === "/api/profile");
    return profiles.length === 1 && profiles[0].observationCount === 2 ? state : null;
  }, 4000);
  assert.equal(repeatedProfileState.responseCount, state1.responseCount + 1);
  const latestProfile = repeatedProfileState.captures.find((capture) => new URL(capture.url).pathname === "/api/profile");
  assert.equal(latestProfile.id, profileBeforeRepeat.id, "updates should keep the request snapshot identity");
  assert.equal(latestProfile.snapshotObservationCount, 1, "changed response JSON becomes the current snapshot");

  step("Keeping the newest-started response when same-URL calls finish out of order");
  const snapshotValues = await page.evaluate(`(async () => {
    const responses = await Promise.all([
      fetch("/api/snapshot", { cache: "no-store" }).then((response) => response.json()),
      fetch("/api/snapshot", { cache: "no-store" }).then((response) => response.json())
    ]);
    const probe = document.createElement("div");
    probe.id = "avm-snapshot-probe";
    const oldValue = document.createElement("span");
    oldValue.id = "avm-snapshot-old";
    oldValue.textContent = responses[0].value;
    const currentValue = document.createElement("span");
    currentValue.id = "avm-snapshot-current";
    currentValue.textContent = responses[1].value;
    probe.append("Old response: ", oldValue, " · Current response: ", currentValue);
    document.body.append(probe);
    return responses.map((response) => response.value);
  })()`);
  assert.deepEqual(snapshotValues, ["tulip", "garnet"]);
  const outOfOrderState = await waitFor("out-of-order responses coalesce into one current snapshot", async () => {
    const state = await sendToTab({ type: "avm:state" });
    const snapshots = state.captures.filter((capture) => new URL(capture.url).pathname === "/api/snapshot");
    return snapshots.length === 1 && snapshots[0].observationCount === 2 ? state : null;
  }, 5000);
  assert.equal(outOfOrderState.responseCount, repeatedProfileState.responseCount + 2);
  assert.equal(outOfOrderState.captures.find((capture) => new URL(capture.url).pathname === "/api/snapshot").snapshotObservationCount, 1);

  const repeatedSnapshot = await page.evaluate(`fetch("/api/snapshot", { cache: "no-store" }).then((response) => response.json())`);
  assert.equal(repeatedSnapshot.value, "garnet");
  const stableSnapshotState = await waitFor("identical response updates observation count without another snapshot", async () => {
    const state = await sendToTab({ type: "avm:state" });
    const snapshots = state.captures.filter((capture) => new URL(capture.url).pathname === "/api/snapshot");
    return snapshots.length === 1 && snapshots[0].observationCount === 3 ? state : null;
  }, 5000);
  assert.equal(stableSnapshotState.responseCount, repeatedProfileState.responseCount + 3);
  assert.equal(stableSnapshotState.captures.find((capture) => new URL(capture.url).pathname === "/api/snapshot").snapshotObservationCount, 2);

  await page.evaluate(`new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/api/snapshot");
    xhr.onload = () => resolve(JSON.parse(xhr.responseText));
    xhr.onerror = reject;
    xhr.send();
  })`);
  const xhrSnapshotState = await waitFor("XHR updates the same request snapshot", async () => {
    const state = await sendToTab({ type: "avm:state" });
    const snapshots = state.captures.filter((capture) => new URL(capture.url).pathname === "/api/snapshot");
    return snapshots.length === 1 && snapshots[0].observationCount === 4 ? state : null;
  }, 5000);
  assert.equal(xhrSnapshotState.responseCount, repeatedProfileState.responseCount + 4);
  assert.equal(xhrSnapshotState.captures.find((capture) => new URL(capture.url).pathname === "/api/snapshot").snapshotObservationCount, 3);

  const openDrawer = await page.evaluate(`!document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").hidden`);
  if (openDrawer) {
    const closePoint = await page.evaluate(`(() => {
      const button = document.querySelector("#avm-host").shadowRoot.querySelector(".d-close");
      const rect = button.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await clickAt(page, closePoint.x, closePoint.y);
  }

  const oldSnapshotPoint = await centerOfText(page, `document.getElementById("avm-snapshot-old")`, "tulip");
  await hoverAt(page, oldSnapshotPoint.x, oldSnapshotPoint.y);
  await sleep(120);
  const oldSnapshotPreview = await page.evaluate(`(() => {
    const root = document.querySelector("#avm-host").shadowRoot;
    return { rect: root.querySelector(".hoverbox").style.display, tooltip: root.querySelector(".tooltip").style.display };
  })()`);
  assert.equal(oldSnapshotPreview.rect, "none", "a value from the replaced response must no longer match");
  assert.equal(oldSnapshotPreview.tooltip, "none");

  const currentSnapshotPoint = await centerOfText(page, `document.getElementById("avm-snapshot-current")`, "garnet");
  await hoverAt(page, currentSnapshotPoint.x, currentSnapshotPoint.y);
  const currentSnapshotPreview = await waitFor("latest response value matches", async () => {
    const info = await page.evaluate(`(() => {
      const root = document.querySelector("#avm-host").shadowRoot;
      return { rect: root.querySelector(".hoverbox").style.display, path: root.querySelector(".tt-path").textContent };
    })()`);
    return info.rect === "block" ? info : null;
  }, 4000);
  assert.equal(currentSnapshotPreview.path, "value");

  step("Hovering and clicking a partial customer name");
  const namePoint = await centerOfText(page, `document.querySelector('tr[data-order-id="ORD-1042"] .customer-name')`, "Maya");
  await hoverAt(page, 2, 2);
  await hoverAt(page, namePoint.x, namePoint.y);
  const namePreview = await waitFor("partial name hover preview", async () => {
    const info = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const box = sr.querySelector(".hoverbox");
      const target = document.querySelector('tr[data-order-id="ORD-1042"] .customer-name');
      return {
        rect: box.style.display,
        width: parseFloat(box.style.width),
        targetWidth: target.getBoundingClientRect().width,
        text: sr.querySelector(".tt-matched-text").textContent,
        matchType: sr.querySelector(".tt-match").textContent,
        path: sr.querySelector(".tt-path").textContent
      };
    })()`);
    return info.rect === "block" ? info : null;
  }, 4000);
  assert.ok(namePreview.width < namePreview.targetWidth, "the rectangle should cover only the hovered word");
  assert.match(namePreview.text, /Maya/);
  assert.equal(namePreview.path, "data.orders[0].customer.name");
  assert.match(namePreview.matchType, /partial text match/);
  await clickAt(page, namePoint.x, namePoint.y);
  await sleep(200);
  const drawer2 = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const d = sr.querySelector(".drawer");
    return { hidden: d.hidden, text: d.innerText };
  })()`);
  assert.equal(drawer2.hidden, false);
  assert.match(drawer2.text, /data\.orders\[0\]\.customer\.name/);
  assert.match(drawer2.text, /"Maya Chen"/);
  assert.match(drawer2.text, /partial text match/);
  const candidateDetails = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const cards = Array.from(sr.querySelectorAll(".m-card"));
    return {
      candidates: cards.map((card) => ({
        rank: card.querySelector(".m-candidate").textContent,
        path: card.querySelector(".m-path").textContent,
        url: card.querySelector(".m-url").textContent,
        reason: card.querySelector(".m-reason").textContent,
        explanation: card.querySelector(".m-explanation").textContent,
        pageText: card.querySelectorAll(".m-evidence-text")[0].textContent,
        apiValue: card.querySelectorAll(".m-evidence-text")[1].textContent,
        score: Number(card.querySelector(".m-score-value").textContent.replace("/100", "")),
        scoreSignals: card.querySelector(".m-score-signals").textContent,
        sourceSummary: card.querySelector(".m-source-variants summary")?.textContent || ""
      })),
      rankHint: sr.querySelector(".d-rank-hint") ? sr.querySelector(".d-rank-hint").textContent : ""
    };
  })()`);
  assert.ok(candidateDetails.candidates.length >= 2, "the partial name should show its ranked source candidates");
  assert.ok(candidateDetails.candidates[0].rank.startsWith("Candidate 1 of "));
  assert.ok(candidateDetails.candidates[0].rank.endsWith("· highest-ranked"));
  assert.ok(candidateDetails.candidates[1].rank.startsWith("Candidate 2 of "));
  assert.equal(candidateDetails.candidates[0].path, "data.orders[0].customer.name");
  assert.ok(
    candidateDetails.candidates[0].score > candidateDetails.candidates[1].score,
    "the order response should outrank the profile response for a customer name"
  );
  assert.match(candidateDetails.candidates[0].scoreSignals, /Same page origin/);
  assert.match(candidateDetails.candidates[0].scoreSignals, /Response key aligns/);
  assert.deepEqual(
    Array.from(new Set(candidateDetails.candidates.map((candidate) => candidate.url))).sort(),
    ["/api/orders?status=all", "/api/profile"]
  );
  const profileCandidates = candidateDetails.candidates.filter((candidate) => candidate.url === "/api/profile");
  assert.ok(profileCandidates.length > 0);
  assert.equal(
    new Set(profileCandidates.map((candidate) => candidate.path)).size,
    profileCandidates.length,
    "each repeated profile URL/path should render once"
  );
  assert.ok(profileCandidates.every((candidate) => /2 responses observed/.test(candidate.sourceSummary)));
  assert.ok(profileCandidates.some((candidate) => /Maya Chen/.test(candidate.sourceSummary)));
  assert.equal(candidateDetails.candidates[0].reason, "partial text match");
  assert.match(candidateDetails.candidates[0].explanation, /part of the API value/);
  assert.equal(candidateDetails.candidates[0].pageText, "“Maya”");
  assert.equal(candidateDetails.candidates[0].apiValue, '= "Maya Chen"');
  assert.match(candidateDetails.rankHint, /Match type sets the score band|Ambiguous value|Scores combine match type/);
  assert.match(candidateDetails.rankHint, /not a probability/i);

  step("Expanding response JSON preview");
  const responsePreview = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const details = sr.querySelector(".drawer details");
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    return { open: details.open, text: details.querySelector("pre").textContent.slice(0, 200) };
  })()`);
  assert.equal(responsePreview.open, true);
  assert.match(responsePreview.text, /"orders"/);
  assert.match(responsePreview.text, /"Maya Chen"/);

  // ---------------------------------------------------------------------------
  // 6. Close drawer via real click inside shadow DOM, then verify click blocking
  // ---------------------------------------------------------------------------
  step("Closing drawer with a real click on the close button");
  const closePoint = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const b = sr.querySelector(".d-close");
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(page, closePoint.x, closePoint.y);
  await sleep(150);
  let drawerHidden = await page.evaluate(`document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").hidden`);
  assert.equal(drawerHidden, true, "drawer should hide after close click");

  step("Using the optional Select text fallback");
  const textSelectButton = await page.evaluate(`(() => {
    const button = document.querySelector("#avm-host").shadowRoot.querySelector(".banner-text-select");
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await clickAt(page, textSelectButton.x, textSelectButton.y);
  assert.equal(
    await page.evaluate(`document.querySelector("#avm-host").shadowRoot.querySelector(".banner-text-select").getAttribute("aria-pressed")`),
    "true"
  );
  await dragSelectText(page, `document.querySelector('tr[data-order-id="ORD-1042"] .customer-name')`, "Maya Chen");
  const selectedTextDrawer = await waitFor("manual text selection details", async () => {
    const info = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const drawer = sr.querySelector(".drawer");
      return {
        label: drawer.querySelector(".d-label").textContent,
        text: drawer.innerText,
        mode: sr.querySelector(".banner-text-select").getAttribute("aria-pressed"),
        selected: window.getSelection().toString()
      };
    })()`);
    return info.label === "Selected text" ? info : null;
  }, 4000);
  assert.match(selectedTextDrawer.text, /Maya Chen/);
  assert.ok(selectedTextDrawer.text.includes("data.orders[0].customer.name"));
  assert.equal(selectedTextDrawer.selected, "Maya Chen");
  assert.equal(selectedTextDrawer.mode, "false", "manual text selection should return to hover Select mode");
  const manualSelectionShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "manual-selection.png"), Buffer.from(manualSelectionShot.data, "base64"));

  step("Hovering a nonmatching button shows no preview");
  const refreshBefore = await page.evaluate(`document.getElementById("refresh-count").textContent`);
  const refreshPoint = await centerOf(page, `document.getElementById("refresh-btn")`);
  await hoverAt(page, refreshPoint.x, refreshPoint.y);
  await sleep(120);
  const unmatchedHover = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    return {
      rect: sr.querySelector(".hoverbox").style.display,
      tooltip: sr.querySelector(".tooltip").style.display
    };
  })()`);
  assert.equal(unmatchedHover.rect, "none");
  assert.equal(unmatchedHover.tooltip, "none");
  step("Clicking Refresh while inspecting is blocked and inspected instead");
  await clickAt(page, refreshPoint.x, refreshPoint.y);
  await sleep(300);
  const refreshAfter = await page.evaluate(`document.getElementById("refresh-count").textContent`);
  assert.equal(refreshAfter, refreshBefore, "Refresh button must not fire while inspecting");
  const drawer3 = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const d = sr.querySelector(".drawer");
    return { hidden: d.hidden, text: d.innerText };
  })()`);
  assert.equal(drawer3.hidden, false, "drawer should open for the clicked button");
  assert.match(drawer3.text, /Refresh/);
  assert.match(drawer3.text, /No API value matches this element/);

  step("Clicking a filter while inspecting is blocked");
  const filterPoint = await centerOf(page, `document.querySelector('.filter[data-status="shipped"]')`);
  await clickAt(page, filterPoint.x, filterPoint.y);
  await sleep(400);
  const afterBlockedFilter = await page.evaluate(`({
    rows: document.querySelectorAll("#orders-body tr[data-order-id]").length,
    active: document.querySelector(".filter.is-active").dataset.status
  })`);
  assert.equal(afterBlockedFilter.rows, 6, "filter click must not change rows while inspecting");
  assert.equal(afterBlockedFilter.active, "all", "filter click must not change active filter");

  // ---------------------------------------------------------------------------
  // 7. Screenshot: selected candidate details
  // ---------------------------------------------------------------------------
  step("Capturing candidate drawer screenshot");
  await clickAt(page, namePoint.x, namePoint.y);
  await sleep(200);
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  const shotPath = path.join(artifactsDir, "candidate-details.png");
  fs.writeFileSync(shotPath, Buffer.from(shot.data, "base64"));
  console.log("  screenshot:", shotPath);

  // ---------------------------------------------------------------------------
  // 8. Disable inspect with Escape, verify cleanup + normal page interaction + new capture
  // ---------------------------------------------------------------------------
  step("Pressing Escape to leave inspect mode");
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27
  });
  await waitFor("inspect mode disabled by Escape", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.inspectEnabled === false;
  }, 4000);
  const hostGone = await page.evaluate(`document.querySelector("#avm-host") === null`);
  assert.equal(hostGone, true, "overlay host should be removed when inspect mode ends");

  step("Clicking Shipped filter after disabling inspect");
  const filterPoint2 = await centerOf(page, `document.querySelector('.filter[data-status="shipped"]')`);
  await clickAt(page, filterPoint2.x, filterPoint2.y);
  await waitFor("filtered orders to render", async () => {
    const rows = await page.evaluate(`document.querySelectorAll("#orders-body tr[data-order-id]").length`);
    return rows === 3;
  }, 5000);
  const state2 = await waitFor("shipped orders capture", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.some((c) => c.url.includes("/api/orders?status=shipped")) ? state : null;
  }, 5000);
  assert.equal(state2.captures.length, 7);
  assert.equal(state2.responseCount, xhrSnapshotState.responseCount + 1);
  console.log("  latest snapshots after filter:", state2.captures.length, "from", state2.responseCount, "responses");
  step("Verifying a rejected fetch is forwarded unchanged");
  const rejection = await page.evaluate(`(async () => {
    const controller = new AbortController();
    const promise = fetch("/api/orders?status=all", { signal: controller.signal });
    controller.abort();
    try {
      await promise;
      return "resolved";
    } catch (error) {
      return error && error.name;
    }
  })()`);
  assert.equal(rejection, "AbortError", "the fetch wrapper must forward rejections unchanged");
  const stateAfterAbort = await sendToTab({ type: "avm:state" });
  assert.equal(stateAfterAbort.captures.length, 7, "a rejected fetch should not produce a snapshot");
  assert.equal(stateAfterAbort.responseCount, state2.responseCount, "a rejected fetch should not increase response observations");

  const badgeBefore = await waitFor("badge to show capture count", async () => {
    const text = await sw.evaluate(`chrome.action.getBadgeText({ tabId: ${demoTabId} })`);
    return text === String(state2.responseCount) ? text : null;
  }, 4000);
  assert.equal(badgeBefore, String(state2.responseCount));

  // ---------------------------------------------------------------------------
  // 9. Popup: list captures, toggle inspect, clear captures
  // ---------------------------------------------------------------------------
  step("Opening popup page in an unfocused window");
  const popupUrl = "chrome-extension://" + extensionId + "/src/popup.html";
  await sw.evaluate(`chrome.windows.create({ url: ${JSON.stringify(popupUrl)}, type: "popup", width: 420, height: 680, focused: false, left: 40, top: 40 }).then((w) => w.id)`);
  const popupTarget = await waitFor("popup target", async () => {
    const list = await listTargets(cdpPort);
    return list.find((target) => target.type === "page" && String(target.url).startsWith(popupUrl));
  }, 8000);
  popup = await new CDP(popupTarget.webSocketDebuggerUrl, "popup").connect();
  await popup.send("Page.enable");
  await popup.send("Runtime.enable");

  const popupConnected = await waitFor("popup to show captures", async () => {
    const info = await popup.evaluate(`({
      captures: document.getElementById("stat-captures").textContent,
      status: document.getElementById("status").hidden ? "" : document.getElementById("status").textContent,
      items: document.querySelectorAll("#list .cap").length
    })`);
    return info.items > 0 ? info : null;
  }, 5000).catch(() => null);

  if (!popupConnected) {
    // Headless window focus is unreliable; pin the popup's active-tab lookup to the demo tab for this test only.
    step("Pinning popup tab lookup via CDP (headless lastFocusedWindow fallback)");
    const before = await popup.evaluate(`({ status: document.getElementById("status").hidden ? "" : document.getElementById("status").textContent })`);
    console.log("  popup state before fallback:", JSON.stringify(before));
    await popup.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        if (!globalThis.chrome || !chrome.tabs) return;
        const tabId = ${demoTabId};
        const realSend = chrome.tabs.sendMessage.bind(chrome.tabs);
        chrome.tabs.query = async () => [{ id: tabId }];
        chrome.tabs.sendMessage = (id, msg) => realSend(tabId, msg);
      })();`
    });
    await popup.send("Page.reload");
    await waitFor("popup reload", async () => (await popup.evaluate(`document.readyState === "complete" && !!document.getElementById("inspect-toggle")`)));
  }

  const popupInfo = await waitFor("popup to show 7 latest snapshots", async () => {
    const info = await popup.evaluate(`({
      captures: document.getElementById("stat-captures").textContent,
      values: document.getElementById("stat-values").textContent,
      items: document.querySelectorAll("#list .cap").length,
      profileSummary: Array.from(document.querySelectorAll("#list .cap")).find((item) => item.querySelector(".cap-url")?.textContent === "/api/profile")?.innerText || "",
      status: document.getElementById("status").hidden ? "" : document.getElementById("status").textContent,
      empty: document.getElementById("empty").hidden ? "" : document.getElementById("empty").textContent,
      toggleDisabled: document.getElementById("inspect-toggle").disabled,
      title: document.querySelector(".inspect-title").textContent,
      description: document.querySelector(".inspect-desc").textContent,
      domain: document.querySelector("#domain-list input")?.dataset.domain || "",
      domainChecked: document.querySelector("#domain-list input")?.checked || false
    })`);
    return info.items === 7 ? info : null;
  }, 8000);
  assert.equal(popupInfo.captures, String(state2.responseCount));
  assert.equal(popupInfo.status, "");
  assert.equal(popupInfo.toggleDisabled, false);
  assert.equal(popupInfo.title, "Select mode");
  assert.match(popupInfo.description, /Turn on Select mode.*trace its API source/);
  assert.ok(Number(popupInfo.values) > 50, "expected indexed values > 50, got " + popupInfo.values);
  const popupShot = await popup.send("Page.captureScreenshot", { format: "png" });
  const popupShotPath = path.join(artifactsDir, "popup.png");
  fs.writeFileSync(popupShotPath, Buffer.from(popupShot.data, "base64"));
  console.log("  screenshot:", popupShotPath);
  console.log("  popup:", popupInfo.captures, "responses,", popupInfo.values, "values");
  assert.ok(popupInfo.domain, "popup should list the observed API response domain");
  assert.equal(popupInfo.domainChecked, true, "all API domains should be selected initially");
  assert.match(popupInfo.profileSummary, /2 responses observed/);

  step("Expanding and collapsing domain URL lists");
  const domainToggle = `document.querySelector('.domain-toggle[data-domain="${popupInfo.domain}"]')`;
  assert.equal(await popup.evaluate(`${domainToggle}?.getAttribute("aria-expanded")`), "false", "domain URL list should start collapsed");
  const domainTogglePoint = await centerOf(popup, domainToggle);
  await clickAt(popup, domainTogglePoint.x, domainTogglePoint.y);
  await waitFor("domain URL list expanded", async () => {
    return popup.evaluate(`${domainToggle}?.getAttribute("aria-expanded") === "true" && !${domainToggle}?.closest(".domain-group").querySelector(".url-list")?.hidden`);
  }, 4000);
  const collapsePoint = await centerOf(popup, domainToggle);
  await clickAt(popup, collapsePoint.x, collapsePoint.y);
  await waitFor("domain URL list collapsed", async () => {
    return popup.evaluate(`${domainToggle}?.getAttribute("aria-expanded") === "false" && !!${domainToggle}?.closest(".domain-group").querySelector(".url-list")?.hidden`);
  }, 4000);

  step("Filtering captured responses by API domain");
  const domainCheckbox = `document.querySelector('#domain-list input[data-domain="${popupInfo.domain}"]')`;
  const domainPoint = await centerOf(popup, domainCheckbox);
  await clickAt(popup, domainPoint.x, domainPoint.y);
  const filteredState = await waitFor("deselected domain captures removed", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureDomains && state.captureDomains.length === 0 && state.captures.length === 0 ? state : null;
  }, 5000);
  assert.equal(filteredState.captures.length, 0);
  assert.deepEqual(await popup.evaluate(`chrome.storage.local.get("avm:captureDomains").then((items) => items["avm:captureDomains"])`), []);
  await page.evaluate(`fetch("/api/profile").then((response) => response.json())`);
  await sleep(350);
  assert.equal((await sendToTab({ type: "avm:state" })).captures.length, 0, "unchecked API domains should not be captured");

  await waitFor("domain checkbox to update", async () => {
    return (await popup.evaluate(`document.querySelector('#domain-list input[data-domain="${popupInfo.domain}"]')?.checked === false`));
  }, 4000);
  const reenablePoint = await centerOf(popup, domainCheckbox);
  await clickAt(popup, reenablePoint.x, reenablePoint.y);
  await waitFor("domain re-enabled", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureDomains && state.captureDomains.includes(popupInfo.domain) ? state : null;
  }, 5000);
  await page.evaluate(`fetch("/api/profile").then((response) => response.json())`);
  await waitFor("selected domain capture resumes", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.length === 1 ? state : null;
  }, 5000);
  assert.deepEqual(
    await popup.evaluate(`chrome.storage.local.get("avm:captureDomains").then((items) => items["avm:captureDomains"])`),
    [popupInfo.domain]
  );
  const allDomainsPoint = await centerOf(popup, `document.getElementById("domains-all")`);
  await clickAt(popup, allDomainsPoint.x, allDomainsPoint.y);
  await waitFor("all-domain capture restored", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureDomains === null && state.captures.length === 1 ? state : null;
  }, 5000);

  step("Filtering captured responses by API URL path");
  const profileDomainToggle = `document.querySelector('.domain-toggle[data-domain="${popupInfo.domain}"]')`;
  const profileDomainPoint = await centerOf(popup, profileDomainToggle);
  await clickAt(popup, profileDomainPoint.x, profileDomainPoint.y);
  await waitFor("profile URL list expanded", async () => {
    return popup.evaluate(`${profileDomainToggle}?.getAttribute("aria-expanded") === "true" && !${profileDomainToggle}?.closest(".domain-group").querySelector(".url-list")?.hidden`);
  }, 4000);
  const profileUrlCheckbox = `document.querySelector('#domain-list input[data-domain="${popupInfo.domain}"][data-pathname="/api/profile"]')`;
  await waitFor("profile URL checkbox shown", async () => popup.evaluate(`${profileUrlCheckbox}?.checked === true`), 4000);
  const profileUrlPoint = await centerOf(popup, profileUrlCheckbox);
  await clickAt(popup, profileUrlPoint.x, profileUrlPoint.y);
  const profileExcluded = await waitFor("profile URL excluded", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureUrlExclusions.includes(JSON.stringify([popupInfo.domain, "/api/profile"])) ? state : null;
  }, 5000);
  assert.equal(profileExcluded.captures.length, 0, "excluding a URL path should remove its current capture");
  await waitFor("domain checkbox shows a mixed state", async () => {
    return popup.evaluate(`document.querySelector('#domain-list input[data-domain="${popupInfo.domain}"]')?.indeterminate === true`);
  }, 4000);
  await page.evaluate(`fetch("/api/profile?from=url-filter").then((response) => response.json())`);
  await sleep(350);
  assert.equal((await sendToTab({ type: "avm:state" })).captures.length, 0, "query variants of an excluded path should remain excluded");
  await page.evaluate(`fetch("/api/orders?status=all").then((response) => response.json())`);
  await waitFor("other URL path remains enabled", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.some((capture) => new URL(capture.url).pathname === "/api/orders") ? state : null;
  }, 5000);
  const profileReenablePoint = await centerOf(popup, profileUrlCheckbox);
  await clickAt(popup, profileReenablePoint.x, profileReenablePoint.y);
  await waitFor("profile URL re-enabled", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return !state.captureUrlExclusions.includes(JSON.stringify([popupInfo.domain, "/api/profile"])) ? state : null;
  }, 5000);
  await page.evaluate(`fetch("/api/profile?from=url-filter-enabled").then((response) => response.json())`);
  await waitFor("query variant captured after URL re-enable", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.some((capture) => new URL(capture.url).pathname === "/api/profile") ? state : null;
  }, 5000);
  const resetFiltersPoint = await centerOf(popup, `document.getElementById("domains-all")`);
  await clickAt(popup, resetFiltersPoint.x, resetFiltersPoint.y);
  await waitFor("domain and URL filters reset", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureDomains === null && state.captureUrlExclusions.length === 0 ? state : null;
  }, 5000);

  step("Toggling inspect ON from the popup");
  const togglePoint = await centerOf(popup, `document.getElementById("inspect-toggle")`);
  await clickAt(popup, togglePoint.x, togglePoint.y);
  await waitFor("inspect enabled via popup", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.inspectEnabled === true;
  }, 5000);
  const popupToggled = await waitFor("popup toggle reflected", async () => {
    const info = await popup.evaluate(`({
      checked: document.getElementById("inspect-toggle").getAttribute("aria-checked"),
      description: document.getElementById("inspect-desc").textContent
    })`);
    return info.checked === "true" && info.description.includes("Select mode is on.");
  }, 4000);
  assert.equal(popupToggled, true);
  assert.match(await popup.evaluate(`document.getElementById("inspect-desc").textContent`), /Page clicks are paused; press Esc or Stop to resume/);
  const hostAfterPopup = await page.evaluate(`!!document.querySelector("#avm-host")`);
  assert.equal(hostAfterPopup, true, "overlay should appear after popup toggle");

  step("Toggling inspect OFF from the popup");
  await clickAt(popup, togglePoint.x, togglePoint.y);
  await waitFor("inspect disabled via popup", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.inspectEnabled === false;
  }, 5000);
  await waitFor("popup instructions return to inactive state", async () => {
    return (await popup.evaluate(`document.getElementById("inspect-desc").textContent.includes("Turn on Select mode")`));
  }, 4000);
  const hostAfterOff = await page.evaluate(`document.querySelector("#avm-host") === null`);
  assert.equal(hostAfterOff, true, "overlay should be removed after popup toggle off");

  step("Clearing captures from the popup");
  const clearPoint = await centerOf(popup, `document.getElementById("clear-btn")`);
  await clickAt(popup, clearPoint.x, clearPoint.y);
  await waitFor("captures cleared", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.length === 0;
  }, 5000);
  const popupAfterClear = await waitFor("popup empty state", async () => {
    const info = await popup.evaluate(`({
      captures: document.getElementById("stat-captures").textContent,
      emptyHidden: document.getElementById("empty").hidden,
      emptyText: document.getElementById("empty").textContent
    })`);
    return info.captures === "0" && info.emptyHidden === false ? info : null;
  }, 5000);
  assert.match(popupAfterClear.emptyText, /No JSON API responses captured yet/);
  assert.match(popupAfterClear.emptyText, /Reload the page or trigger an API action/);

  step("Badge count check via service worker");
  const badge = await sw.evaluate(`chrome.action.getBadgeText({ tabId: ${demoTabId} })`);
  assert.equal(badge, "", "badge should be empty after clearing captures");

  step("Keeping identical POSTs together and distinct request bodies separate");
  await page.evaluate(`(async () => {
    const productBody = JSON.stringify({ operationName: "ProductDetails", query: "query ProductDetails { product { id } }" });
    const otherBody = JSON.stringify({ operationName: "OtherDetails", query: "query OtherDetails { other }" });
    const options = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body });
    await Promise.all([
      fetch("/api/graphql", options(productBody)),
      fetch("/api/graphql", options(productBody)),
      fetch("/api/graphql", options(otherBody))
    ]);
  })()`);
  const knownBodyState = await waitFor("known request bodies use distinct latest snapshots", async () => {
    const state = await sendToTab({ type: "avm:state" });
    const graphql = state.captures.filter((capture) => new URL(capture.url).pathname === "/api/graphql");
    return state.responseCount === 3 && graphql.length === 2 ? { state, graphql } : null;
  }, 5000);
  const productSnapshot = knownBodyState.graphql.find((capture) => capture.operationName === "ProductDetails");
  const otherSnapshot = knownBodyState.graphql.find((capture) => capture.operationName === "OtherDetails");
  assert.equal(productSnapshot.observationCount, 2);
  assert.equal(otherSnapshot.observationCount, 1);

  step("Keeping requests with unreadable bodies separate");
  await page.evaluate(`(async () => {
    const body = JSON.stringify({ operationName: "OpaqueDetails", query: "query OpaqueDetails { other }" });
    const makeRequest = () => new Request("/api/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body
    });
    await Promise.all([fetch(makeRequest()), fetch(makeRequest())]);
  })()`);
  const opaqueBodyState = await waitFor("unreadable request bodies remain separate", async () => {
    const state = await sendToTab({ type: "avm:state" });
    const graphql = state.captures.filter((capture) => new URL(capture.url).pathname === "/api/graphql");
    return state.responseCount === 5 && graphql.length === 4 ? { state, graphql } : null;
  }, 5000);
  const opaqueSnapshots = opaqueBodyState.graphql.filter((capture) => capture.operationName === null);
  assert.equal(opaqueSnapshots.length, 2);
  assert.ok(opaqueSnapshots.every((capture) => capture.observationCount === 1));

  step("Pinning an ambiguous source gives 1 of 1 without changing page data");
  await sendToTab({ type: "avm:inspect", enabled: false });
  const refPoint = await centerOf(page, `document.getElementById("refresh-btn")`);
  await clickAt(page, refPoint.x, refPoint.y);
  await waitFor("fresh captures", async () => {
    const state = await sendToTab({ type: "avm:state" });
    if (!state) return null;
    const urls = state.captures.map((capture) => capture.url);
    const has = (part) => urls.some((url) => url.includes(part));
    return has("/api/profile") && has("/api/team") && has("/api/orders") ? state : null;
  }, 5000);
  await sendToTab({ type: "avm:inspect", enabled: true });
  const nameBefore = await page.evaluate(`document.getElementById("user-name").textContent`);
  assert.equal(nameBefore, "Maya Chen");
  const profileNamePoint = await centerOfText(page, `document.getElementById("user-name")`, "Maya");
  await clickAt(page, profileNamePoint.x, profileNamePoint.y);
  // Refresh responses land asynchronously; wait until the drawer offers Pin.
  const pinBtnPoint = await waitFor("pin button for ambiguous Maya Chen", async () => {
    const point = await page.evaluate(`(() => {
      const btn = document.querySelector("#avm-host").shadowRoot.querySelector(".m-card .pin-btn") || Array.from(document.querySelector("#avm-host").shadowRoot.querySelectorAll(".m-card .copy-btn")).find((b) => b.textContent === "Pin this source");
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (point) return point;
    // Hide any stale drawer (it may cover the click point), then re-click to reopen it.
    await page.evaluate(`document.querySelector("#avm-host").shadowRoot.querySelector(".drawer").hidden = true`);
    await clickAt(page, profileNamePoint.x, profileNamePoint.y);
    return null;
  }, 8000);
  assert.ok(pinBtnPoint, "Pin this source action should be offered for ambiguous values");
  await clickAt(page, pinBtnPoint.x, pinBtnPoint.y);
  const pinnedDrawer = await waitFor("pinned drawer", async () => {
    const info = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      return {
        title: sr.querySelector(".d-section-title") ? sr.querySelector(".d-section-title").textContent : "",
        cards: sr.querySelectorAll(".m-card").length
      };
    })()`);
    return /Pinned source · 1 of 1/.test(info.title) ? info : null;
  }, 4000);
  assert.equal(pinnedDrawer.cards, 1);
  assert.equal(await page.evaluate(`document.getElementById("user-name").textContent`), "Maya Chen");

  step("Keeping allowed pins when filtering away their capture");
  await sendToTab({ type: "avm:inspect", enabled: false });
  const clearedForPinFallback = await sendToTab({ type: "avm:clear" });
  assert.equal(clearedForPinFallback.captures.length, 0);
  assert.equal(clearedForPinFallback.pins.length, 1);
  await page.evaluate(`window.postMessage({
    source: "api-value-mapper",
    kind: "capture",
    capture: {
      method: "GET",
      url: "https://filtered.example.test/api/ignored",
      status: 200,
      responseText: JSON.stringify({ data: { ignored: "value" } }),
      time: Date.now()
    }
  }, "*")`);
  await waitFor("foreign-host capture observed", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.some((capture) => capture.url.includes("filtered.example.test")) ? state : null;
  }, 4000);
  const allowedDomainConfig = JSON.stringify([popupInfo.domain]);
  await popup.evaluate(`chrome.storage.local.set({ "avm:captureDomains": ${allowedDomainConfig} })`);
  const pinAfterFiltering = await waitFor("allowed pin survives capture filtering", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureDomains.includes(popupInfo.domain) && state.captures.length === 0 && state.pins.length === 1 ? state : null;
  }, 5000);
  assert.equal(pinAfterFiltering.pins.length, 1);

  const fallbackRefreshPoint = await centerOf(page, `document.getElementById("refresh-btn")`);
  await clickAt(page, fallbackRefreshPoint.x, fallbackRefreshPoint.y);
  await waitFor("fresh captures for retained pin", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.length >= 5 && state.pins.length === 1 ? state : null;
  }, 5000);
  await sendToTab({ type: "avm:inspect", enabled: true });
  const fallbackNamePoint = await centerOfText(page, `document.getElementById("user-name")`, "Maya");
  await clickAt(page, fallbackNamePoint.x, fallbackNamePoint.y);
  const fallbackPinnedDrawer = await waitFor("retained pin resolves against a fresh capture", async () => {
    const info = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      return { title: sr.querySelector(".d-section-title")?.textContent || "", cards: sr.querySelectorAll(".m-card").length };
    })()`);
    return /Pinned source · 1 of 1/.test(info.title) ? info : null;
  }, 4000);
  assert.equal(fallbackPinnedDrawer.cards, 1);

  step("Dropping a filtered pin after its capture list is empty");
  await sendToTab({ type: "avm:inspect", enabled: false });
  const clearedForPinFilter = await sendToTab({ type: "avm:clear" });
  assert.equal(clearedForPinFilter.captures.length, 0);
  assert.equal(clearedForPinFilter.pins.length, 1);
  await waitFor("popup reflects selected domain allowlist", async () => {
    return popup.evaluate(`document.getElementById("domains-desc").textContent.startsWith("Only checked")`);
  }, 4000);
  await waitFor("selected domain checkbox", async () => {
    return popup.evaluate(`document.querySelector('#domain-list input[data-domain="${popupInfo.domain}"]')?.checked === true`);
  }, 4000);
  const filteredPinPoint = await centerOf(popup, domainCheckbox);
  await clickAt(popup, filteredPinPoint.x, filteredPinPoint.y);
  const removedFilteredPin = await waitFor("pin removed for deselected domain", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureDomains.length === 0 && state.captures.length === 0 && state.pins.length === 0 ? state : null;
  }, 5000);
  assert.equal(removedFilteredPin.pins.length, 0);
  const resetDomainsPoint = await centerOf(popup, `document.getElementById("domains-all")`);
  await clickAt(popup, resetDomainsPoint.x, resetDomainsPoint.y);
  await waitFor("all domains restored after pin filtering", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captureDomains === null && state.pins.length === 0 ? state : null;
  }, 5000);

  const restorePinTestPoint = await centerOf(page, `document.getElementById("refresh-btn")`);
  await clickAt(page, restorePinTestPoint.x, restorePinTestPoint.y);
  await waitFor("captures restored after pin filtering", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.captures.length >= 5 ? state : null;
  }, 5000);
  await sendToTab({ type: "avm:inspect", enabled: true });
  const repinNamePoint = await centerOfText(page, `document.getElementById("user-name")`, "Maya");
  await clickAt(page, repinNamePoint.x, repinNamePoint.y);
  const repinButtonPoint = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const btn = sr.querySelector(".m-card .pin-btn") || Array.from(sr.querySelectorAll(".m-card .copy-btn")).find((button) => button.textContent === "Pin this source");
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(repinButtonPoint, "pinning should be available again after removing the filtered pin");
  await clickAt(page, repinButtonPoint.x, repinButtonPoint.y);
  await waitFor("pin restored for bulk test", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state.pins.length === 1 ? state : null;
  }, 4000);

  step("Bulk mock all listed candidates and offer a deliberate reload");
  const unpinPoint = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const button = Array.from(sr.querySelectorAll("button")).find((item) => item.textContent === "Unpin · show all candidates");
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(unpinPoint, "Unpin should restore the full candidate list");
  await clickAt(page, unpinPoint.x, unpinPoint.y);
  const bulkButtonInfo = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    return { candidates: sr.querySelectorAll(".m-card").length, button: sr.querySelector(".bulk-mock-btn")?.textContent || "" };
  })()`);
  assert.ok(bulkButtonInfo.candidates > 1);
  assert.match(bulkButtonInfo.button, /^Mock all listed candidates/);
  const bulkButtonPoint = await page.evaluate(`(() => {
    const button = document.querySelector("#avm-host").shadowRoot.querySelector(".bulk-mock-btn");
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await clickAt(page, bulkButtonPoint.x, bulkButtonPoint.y);
  const bulkResult = await waitFor("bulk mock rules", async () => {
    const ui = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      return { result: sr.querySelector(".bulk-mock-result")?.textContent || "", reload: !!sr.querySelector(".bulk-mock-reload") };
    })()`);
    const state = await sendToTab({ type: "avm:state" });
    return ui.reload && state.mockRules.length > 1 && /Added [1-9]\d* rules?/.test(ui.result) ? { ui, state } : null;
  }, 10000);
  assert.match(bulkResult.ui.result, /skipped/);
  const bulkControlLayout = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }; };
    return { drawer: box(sr.querySelector(".drawer")), action: box(sr.querySelector(".bulk-mock-btn")), result: box(sr.querySelector(".bulk-mock-result")), reload: box(sr.querySelector(".bulk-mock-reload")) };
  })()`);
  assert.ok(bulkControlLayout.result.top >= bulkControlLayout.action.bottom, "bulk result must not overlap its action");
  assert.ok(bulkControlLayout.reload.top >= bulkControlLayout.result.bottom, "reload action must not overlap its result");
  const bulkResultShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "bulk-mock-result.png"), Buffer.from(bulkResultShot.data, "base64"));
  const originalViewport = await page.evaluate(`({ width: innerWidth, height: innerHeight })`);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 300, height: 720, deviceScaleFactor: 1, mobile: false });
  const narrowLayout = await page.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; };
    const banner = sr.querySelector(".banner");
    banner.removeAttribute("style");
    const bannerRect = banner.getBoundingClientRect();
    const drawer = sr.querySelector(".drawer").getBoundingClientRect();
    const action = sr.querySelector(".bulk-mock-btn");
    return {
      viewWidth: innerWidth, drawerLeft: drawer.left, drawerRight: drawer.right,
      banner: { left: bannerRect.left, right: bannerRect.right, flexWrap: getComputedStyle(banner).flexWrap },
      action: { ...rect(action), scrollWidth: action.scrollWidth, clientWidth: action.clientWidth },
      result: rect(sr.querySelector(".bulk-mock-result")),
      reload: rect(sr.querySelector(".bulk-mock-reload"))
    };
  })()`);
  assert.ok(narrowLayout.drawerLeft >= 0 && narrowLayout.drawerRight <= narrowLayout.viewWidth, "drawer must remain within a narrow viewport");
  assert.ok(narrowLayout.banner.left >= 0 && narrowLayout.banner.right <= narrowLayout.viewWidth, "Select toolbar must remain within a narrow viewport");
  assert.equal(narrowLayout.banner.flexWrap, "wrap", "Select toolbar controls should wrap on narrow viewports");
  assert.ok(narrowLayout.action.scrollWidth <= narrowLayout.action.clientWidth, "bulk action text must wrap instead of overflow");
  assert.ok(narrowLayout.result.top >= narrowLayout.action.bottom, "narrow bulk result must not overlap the action");
  assert.ok(narrowLayout.reload.top >= narrowLayout.result.bottom, "narrow reload action must not overlap the result");
  const narrowShot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(artifactsDir, "bulk-mock-narrow.png"), Buffer.from(narrowShot.data, "base64"));
  await page.send("Emulation.setDeviceMetricsOverride", { width: originalViewport.width, height: originalViewport.height, deviceScaleFactor: 1, mobile: false });
  assert.equal(await page.evaluate(`document.getElementById("user-name").textContent`), "Maya Chen", "bulk setup must not reload the page automatically");
  const bulkReloadPoint = await page.evaluate(`(() => {
    const button = document.querySelector("#avm-host").shadowRoot.querySelector(".bulk-mock-reload");
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await clickAt(page, bulkReloadPoint.x, bulkReloadPoint.y);
  const bulkReloadedName = await waitFor("profile value after bulk reload", async () => {
    const value = await page.evaluate(`document.getElementById("user-name").textContent`);
    return value !== "Loading…" ? value : null;
  }, 10000);
  assert.match(bulkReloadedName, /^U\d{3}-Maya Chen$/);
  const clearedBulk = await sendToTab({ type: "avm:mockClear" });
  assert.equal(clearedBulk.mockRules.length, 0);
  const clearedCaptures = await sendToTab({ type: "avm:clear" });
  assert.equal(clearedCaptures.captures.length, 0);
  await sendToTab({ type: "avm:inspect", enabled: false });
  const restorePoint = await centerOf(page, `document.getElementById("refresh-btn")`);
  await clickAt(page, restorePoint.x, restorePoint.y);
  await waitFor("original profile after bulk cleanup", async () => {
    const value = await page.evaluate(`document.getElementById("user-name").textContent`);
    return value === "Maya Chen" ? value : null;
  }, 5000);

  step("Surgical mock rule tags only one leaf and survives a reload");
  const ruleResult = await sendToTab({
    type: "avm:mockRule",
    url: demoUrl + "api/profile",
    path: "data.user.name",
    value: "Maya Chen"
  });
  assert.equal(ruleResult.ok, true);
  const guardResult = await sendToTab({
    type: "avm:mockRule",
    url: demoUrl + "api/orders",
    path: "data.orders[0].id",
    value: "ORD-1042"
  });
  assert.equal(guardResult.ok, false);
  assert.match(guardResult.reason, /Identifier-like/);
  await sendToTab({ type: "avm:inspect", enabled: true });
  const bannerMockText = await page.evaluate(`document.querySelector("#avm-host").shadowRoot.querySelector(".banner-mock").textContent`);
  assert.equal(bannerMockText, "Rules: 1 · Pins: 0");
  await sendToTab({ type: "avm:inspect", enabled: false });
  const refreshForMock = await centerOf(page, `document.getElementById("refresh-btn")`);
  await clickAt(page, refreshForMock.x, refreshForMock.y);
  await waitFor("mocked user name to render", async () => {
    const text = await page.evaluate(`document.getElementById("user-name").textContent`);
    return /^U\d{3}-Maya Chen$/.test(text);
  }, 5000);
  const otherOwner = await page.evaluate(`document.getElementById("orders-body").textContent`);
  assert.match(otherOwner, /Maya Chen/);
  assert.doesNotMatch(otherOwner, /U\d{3}-Maya Chen/);
  await sendToTab({ type: "avm:inspect", enabled: true });
  const mockedNamePoint = await centerOfText(page, `document.getElementById("user-name")`, "U");
  await clickAt(page, mockedNamePoint.x, mockedNamePoint.y);
  const mockDrawer = await waitFor("mocked drawer", async () => {
    const info = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      const cards = Array.from(sr.querySelectorAll(".m-card"));
      return {
        hidden: sr.querySelector(".drawer").hidden,
        candidates: cards.length,
        apiValue: cards[0] ? cards[0].querySelectorAll(".m-evidence-text")[1].textContent : ""
      };
    })()`);
    return !info.hidden && info.candidates > 0 && /original/.test(info.apiValue) ? info : null;
  }, 5000);
  assert.equal(mockDrawer.candidates, 1);
  assert.match(mockDrawer.apiValue, /^= "U\d{3}-Maya Chen" · original "Maya Chen"$/);
  const clearedScoped = await sendToTab({ type: "avm:mockClear" });
  assert.equal(clearedScoped.mockRules.length, 0);
  assert.equal(clearedScoped.pins.length, 0);

  console.log("\nE2E PASSED");
} catch (error) {
  console.error("\nE2E FAILED:", error && error.stack ? error.stack : error);
  if (chromeStderr.trim()) {
    console.error("\n--- chrome stderr (tail) ---\n" + chromeStderr.trim().split("\n").slice(-25).join("\n"));
  }
  process.exitCode = 1;
} finally {
  cleanup();
}
