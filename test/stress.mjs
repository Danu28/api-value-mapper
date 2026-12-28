/*
 * Stress diagnostic for API Value Mapper: fires 120 overlapping API calls on the demo app,
 * then measures whether inspected UI values map to 1 candidate or many.
 *
 * Usage: node test/stress.mjs
 * Env:   AVM_MOCK=1 (enable unique-value mocking once available), AVM_KEEP=1
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome for Testing\\Application\\chrome.exe",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
].filter(Boolean);
const chromePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!chromePath) throw new Error("No Chrome/Edge binary found. Set CHROME_PATH.");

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
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      const err = res.exceptionDetails.exception;
      throw new Error("Evaluate failed (" + this.label + "): " + ((err && err.description) || res.exceptionDetails.text));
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

async function dragAcross(cdp, start, end) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x, y: start.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: start.x, y: start.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: end.x, y: end.y, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1 });
}

async function cellPoint(cdp, rowIndex, columnIndex) {
  return cdp.evaluate(`(() => {
    const cell = document.querySelectorAll("#stress-body tr")[${rowIndex}].children[${columnIndex}];
    cell.scrollIntoView({ block: "center", inline: "center" });
    const node = cell.firstChild;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + 2, y: rect.top + rect.height / 2, start: { x: rect.left + 1, y: rect.top + rect.height / 2 }, end: { x: rect.right - 1, y: rect.top + rect.height / 2 }, text: node.textContent };
  })()`);
}

async function readDrawer(cdp) {
  return cdp.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    const cards = Array.from(sr.querySelectorAll(".m-card"));
    return {
      hidden: sr.querySelector(".drawer").hidden,
      candidates: cards.length,
      candidateLabel: sr.querySelector(".m-candidate") ? sr.querySelector(".m-candidate").textContent : "",
      firstPath: cards[0] ? cards[0].querySelector(".m-path").textContent : "",
      firstUrl: cards[0] ? cards[0].querySelector(".m-url").textContent : "",
      firstReason: cards[0] ? cards[0].querySelector(".m-reason").textContent : "",
      firstPageText: cards[0] ? cards[0].querySelectorAll(".m-evidence-text")[0].textContent : "",
      firstValue: cards[0] ? cards[0].querySelectorAll(".m-evidence-text")[1].textContent : "",
      score: cards[0] ? Number(cards[0].querySelector(".m-score-value").textContent.replace("/100", "")) : 0,
      hint: sr.querySelector(".d-rank-hint") ? sr.querySelector(".d-rank-hint").textContent : ""
    };
  })()`);
}

const demoPort = 4800 + Math.floor(Math.random() * 300);
const cdpPort = 9500 + Math.floor(Math.random() * 300);
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "avm-stress-"));
const demoUrl = "http://127.0.0.1:" + demoPort + "/";
const children = [];
let sw = null;
let page = null;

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
  if (!process.env.AVM_KEEP) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* ignore */
    }
  }
}

try {
  console.log("• Starting demo server on port " + demoPort);
  const server = spawn(process.execPath, [path.join(root, "demo", "server.mjs")], {
    env: { ...process.env, PORT: String(demoPort), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(server);
  await waitFor("demo server", async () => (await fetch("http://127.0.0.1:" + demoPort + "/api/profile")).ok, 8000);

  console.log("• Launching Chrome: " + chromePath);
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
      "--disable-extensions-except=" + root,
      "--load-extension=" + root,
      "--remote-debugging-port=" + cdpPort,
      "--window-size=1280,900",
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  children.push(chrome);
  await waitFor("Chrome CDP endpoint", async () => (await fetch("http://127.0.0.1:" + cdpPort + "/json/version")).ok, 15000);
  const targets = await waitFor("page target", async () => {
    const list = await listTargets(cdpPort);
    return list.some((target) => target.type === "page") ? list : null;
  }, 8000);
  page = await new CDP(targets.find((target) => target.type === "page").webSocketDebuggerUrl, "page").connect();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Page.navigate", { url: demoUrl });
  await waitFor("demo orders to render", async () => (await page.evaluate(`document.querySelectorAll("#orders-body tr[data-order-id]").length`)) === 6, 12000);

  const extTarget = await waitFor("extension service worker", async () => {
    const list = await listTargets(cdpPort);
    return list.find((target) => target.type === "service_worker" && String(target.url).endsWith("/src/background.js"));
  }, 15000);
  const extensionId = new URL(extTarget.url).host;
  sw = await new CDP(extTarget.webSocketDebuggerUrl, "service-worker").connect();
  await sw.send("Runtime.enable");
  const demoTabId = await waitFor("demo tab id", async () => {
    const tabs = await sw.evaluate(`chrome.tabs.query({}).then((list) => list.map((t) => ({ id: t.id, url: t.url || "", active: !!t.active })))`);
    const suffix = ":" + demoPort + "/";
    const tab = tabs.find((t) => t.url.includes(suffix)) || tabs.find((t) => t.active) || tabs[0];
    return tab ? tab.id : null;
  }, 8000);
  const sendToTab = (message) => sw.evaluate(`chrome.tabs.sendMessage(${demoTabId}, ${JSON.stringify(message)})`);
  await waitFor("5 initial captures", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state && state.ok && state.captures.length >= 5;
  }, 8000);

  if (process.env.AVM_MOCK === "1") {
    console.log("• Enabling unique-value mock mode");
    const mockResult = await sendToTab({ type: "avm:mock", enabled: true });
    assert.equal(mockResult.mockEnabled, true, "mock mode should be enabled");
  }


  const stressButton = await page.evaluate(`(() => {
    const r = document.querySelector("#stress-btn").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(page, stressButton.x, stressButton.y);
  await waitFor("120 stress captures", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state && state.captures.length >= 125;
  }, 12000);
  await waitFor("stress rows rendered", async () => (await page.evaluate(`document.querySelectorAll("#stress-body tr").length`)) === 24, 8000);
  console.log("  captured:", (await sendToTab({ type: "avm:state" })).captures.length);


  await sendToTab({ type: "avm:inspect", enabled: true });

  const samples = [
    { label: "unique ticket", row: 0, column: 0, selectText: false },
    { label: "shared owner", row: 0, column: 1, selectText: true },
    { label: "shared status", row: 0, column: 2, selectText: false },
    { label: "shared amount", row: 0, column: 3, selectText: false },
    { label: "unique ticket #2", row: 7, column: 0, selectText: false },
    { label: "shared owner #2", row: 3, column: 1, selectText: true }
  ];

  console.log("\nSampling inspected UI values (candidate count → 1 of N):");
  let oneOfOne = 0;
  for (const sample of samples) {
    const closeBtn = await page.evaluate(`(() => {
      const sr = document.querySelector("#avm-host").shadowRoot;
      if (sr.querySelector(".drawer").hidden) return null;
      const r = sr.querySelector(".d-close").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (closeBtn) {
      await clickAt(page, closeBtn.x, closeBtn.y);
      await waitFor("drawer closed", async () => (await readDrawer(page)).hidden, 3000);
    }
    const point = await cellPoint(page, sample.row, sample.column);
    if (sample.selectText) {
      const selectBtn = await page.evaluate(`(() => {
        const r = document.querySelector("#avm-host").shadowRoot.querySelector(".banner-text-select").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await clickAt(page, selectBtn.x, selectBtn.y);
      await dragAcross(page, point.start, point.end);
    } else {
      await clickAt(page, point.x, point.y);
    }
    const expected = String(point.text).replace(/^\$/, "").split(/[\s-]/).filter(Boolean)[0];
    const drawer = await waitFor("drawer for " + sample.label, async () => {
      const info = await readDrawer(page);
      if (info.hidden || !info.candidates) return null;
      if (!info.firstPageText.includes(expected)) return null;
      return info;
    }, 5000);
    if (drawer.candidates === 1) oneOfOne++;
    console.log(
      "  " +
        sample.label.padEnd(18) +
        " " +
        String(point.text).padEnd(12) +
        " → " +
        String(drawer.candidates).padStart(3) +
        " candidate(s)" +
        (drawer.firstPath ? " · " + drawer.firstPath : "") +
        (drawer.firstValue ? " · " + drawer.firstValue : "") +
        (drawer.firstReason ? " · " + drawer.firstReason : "")
    );
  }
  console.log("\n1-of-1 samples: " + oneOfOne + "/" + samples.length);
  console.log("extensionId:", extensionId);
} finally {
  cleanup();
}
