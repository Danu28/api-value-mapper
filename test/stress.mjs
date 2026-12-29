/*
 * Repeatable stress diagnostic for API Value Mapper.
 * Fires 120 overlapping API calls with duplicate values, then measures:
 *   1) baseline ambiguity (0/6 1-of-1 on sampled cells)
 *   2) candidate pinning (1/1 immediate, no data changes)
 *   3) a single surgical mock rule across a page reload (1/1 with original provenance,
 *      only 1 leaf tagged across all 120 responses)
 *
 * Usage: node test/stress.mjs
 * Env:   CHROME_PATH=<browser>, AVM_KEEP=1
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
      title: sr.querySelector(".d-section-title") ? sr.querySelector(".d-section-title").textContent : "",
      candidates: cards.length,
      firstPath: cards[0] ? cards[0].querySelector(".m-path").textContent : "",
      firstReason: cards[0] ? cards[0].querySelector(".m-reason").textContent : "",
      firstPageText: cards[0] ? cards[0].querySelectorAll(".m-evidence-text")[0].textContent : "",
      firstValue: cards[0] ? cards[0].querySelectorAll(".m-evidence-text")[1].textContent : ""
    };
  })()`);
}

async function closeDrawer(cdp) {
  const closeBtn = await cdp.evaluate(`(() => {
    const sr = document.querySelector("#avm-host").shadowRoot;
    if (sr.querySelector(".drawer").hidden) return null;
    const r = sr.querySelector(".d-close").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (closeBtn) {
    await clickAt(cdp, closeBtn.x, closeBtn.y);
    await waitFor("drawer closed", async () => (await readDrawer(cdp)).hidden, 3000);
  }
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
  await waitFor("demo server", async () => (await fetch(demoUrl + "api/profile")).ok, 8000);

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
      "--disable-extensions-except=" + extensionDir,
      "--load-extension=" + extensionDir,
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


  async function fireStress() {
    const button = await page.evaluate(`(() => {
      const r = document.querySelector("#stress-btn").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await clickAt(page, button.x, button.y);
    await waitFor("120 stress captures", async () => {
      const state = await sendToTab({ type: "avm:state" });
      return state && state.captures.length >= 125;
    }, 12000);
    await waitFor("stress rows rendered", async () => (await page.evaluate(`document.querySelectorAll("#stress-body tr").length`)) === 24, 8000);
  }

  async function clickCell(row, column, selectText) {
    const point = await cellPoint(page, row, column);
    const pressed = await page.evaluate(`document.querySelector("#avm-host").shadowRoot.querySelector(".banner-text-select").getAttribute("aria-pressed")`);
    if ((selectText && pressed !== "true") || (!selectText && pressed === "true")) {
      const selectBtn = await page.evaluate(`(() => {
        const r = document.querySelector("#avm-host").shadowRoot.querySelector(".banner-text-select").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await clickAt(page, selectBtn.x, selectBtn.y);
    }
    if (selectText) {
      await dragAcross(page, point.start, point.end);
      await sleep(180);
    }
    else await clickAt(page, point.x, point.y);
    const expected = String(point.text).replace(/^\$/, "").split(/[\s-]/).filter(Boolean)[0];
    return waitFor("drawer for " + point.text, async () => {
      const info = await readDrawer(page);
      return !info.hidden && info.candidates > 0 && info.firstPageText.includes(expected) ? info : null;
    }, 5000);
  }

  console.log("• Firing 120 overlapping API calls");
  await fireStress();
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

  console.log("\n1) Baseline (no pin, no rule):");
  let oneOfOne = 0;
  for (const sample of samples) {
    await closeDrawer(page);
    const drawer = await clickCell(sample.row, sample.column, sample.selectText);
    if (drawer.candidates === 1) oneOfOne++;
    console.log(
      "  " + sample.label.padEnd(18) + " → " + String(drawer.candidates).padStart(3) +
        " candidate(s)" + (drawer.firstPath ? " · " + drawer.firstPath : "") +
        (drawer.firstValue ? " · " + drawer.firstValue : "")
    );
  }
  console.log("  baseline 1-of-1:", oneOfOne + "/" + samples.length);
  assert.equal(oneOfOne, 0, "baseline should have ambiguous duplicates");

  console.log("\n2) Pinning one ambiguous source (no data changes):");
  await closeDrawer(page);
  await clickCell(0, 1, true);
  const pinBtn = await page.evaluate(`(() => {
    const btn = Array.from(document.querySelector("#avm-host").shadowRoot.querySelectorAll(".m-card .copy-btn")).find((b) => b.textContent === "Pin this source");
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(pinBtn, "Pin this source action should be visible");
  await clickAt(page, pinBtn.x, pinBtn.y);
  const pinned = await waitFor("pinned drawer", async () => {
    const info = await readDrawer(page);
    return /Pinned source · 1 of 1/.test(info.title) ? info : null;
  }, 4000);
  assert.equal(pinned.candidates, 1);
  await closeDrawer(page);
  const pinnedAgain = await clickCell(0, 1, false);
  assert.equal(pinnedAgain.candidates, 1);
  assert.match(pinnedAgain.title, /Pinned source · 1 of 1/);
  console.log("  pinned cell:", pinnedAgain.firstPath, "·", pinnedAgain.firstValue, "· 1 of 1");
  assert.equal(await page.evaluate(`document.querySelectorAll("#stress-body tr")[0].children[1].textContent`), "Maya Chen");

  console.log("\n3) One surgical mock rule across a reload:");
  const rule = await sendToTab({
    type: "avm:mockRule",
    url: demoUrl + "api/stress?b=0&s=0",
    path: "record.owner",
    value: "Maya Chen"
  });
  assert.equal(rule.ok, true, "rule creation should succeed");
  const guard = await sendToTab({
    type: "avm:mockRule",
    url: demoUrl + "api/stress?b=0&s=0",
    path: "meta.requestId",
    value: "req-1"
  });
  assert.equal(guard.ok, false, "identifier-like paths must be protected");
  console.log("  rule:", rule.rule.path, "→", rule.rule.token, "| guard:", guard.reason);

  await sendToTab({ type: "avm:inspect", enabled: false });
  await page.send("Page.reload");
  await waitFor("demo orders after reload", async () => (await page.evaluate(`document.querySelectorAll("#orders-body tr[data-order-id]").length`)) === 6, 12000);
  await waitFor("captures after reload", async () => {
    const state = await sendToTab({ type: "avm:state" });
    return state && state.mockRules.length === 1 && state.captures.length >= 5;
  }, 8000);
  await fireStress();
  const taggedCount = await page.evaluate(`(() => {
    const text = document.getElementById("stress-body").textContent;
    return (text.match(/U\\d{3}-/g) || []).length;
  })()`);
  assert.equal(taggedCount, 1, "only the single targeted leaf should be tagged");
  await sendToTab({ type: "avm:inspect", enabled: true });
  await closeDrawer(page);
  const mocked = await clickCell(0, 1, true);
  assert.equal(mocked.candidates, 1);
  assert.match(mocked.firstValue, /^= "U\d{3}-Maya Chen" · original "Maya Chen"$/);
  console.log("  tagged leaves across 120 responses:", taggedCount);
  console.log("  inspected cell:", await page.evaluate(`document.querySelectorAll("#stress-body tr")[0].children[1].textContent`));
  console.log("  drawer:", mocked.candidates, "candidate ·", mocked.firstPath, "·", mocked.firstValue);
  console.log("\nSTRESS PASSED (baseline 0/6 · pin 1/1 · scoped rule 1/1)");
} catch (error) {
  console.error("\nSTRESS FAILED:", error && error.stack ? error.stack : error);
  process.exitCode = 1;
} finally {
  cleanup();
}
