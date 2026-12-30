import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AVM = require("../extension/src/matcher.js");

function capture(id, json, options = {}) {
  return {
    id,
    method: options.method || "GET",
    url: options.url || "https://example.test/api/" + id,
    status: 200,
    time: options.time == null ? 1000 : options.time,
    operationName: null,
    json
  };
}

function keySet(matches) {
  return matches.map((m) => [m.captureId, m.path, m.matchType].join("|")).sort();
}

test("segmented index matches legacy merged index results", () => {
  const caps = [
    capture("c1", { user: { name: "Maya Chen", status: "Active" }, total: 1249.5 }, { time: 2000 }),
    capture("c2", { product: { name: "Widget", price: "129.99" }, status: "Pending" }, { time: 3000 })
  ];
  const segmented = AVM.createSegmentedIndex(caps);
  for (const text of ["Maya Chen", "Active", "1249.50", "Widget", "129.99", "missing"]) {
    assert.deepEqual(
      keySet(AVM.findMatches(text, segmented, { maxResults: 24 })),
      keySet(AVM.findMatches(text, AVM.createSearchIndex(caps), { maxResults: 24 })),
      text
    );
  }
});

test("segment replace and remove are scoped to one capture", () => {
  const capA = capture("c1", { name: "Alpha" });
  const capB = capture("c2", { name: "Beta" });
  const index = AVM.createSegmentedIndex([capA, capB]);
  const v0 = index.version;
  capA.json = { name: "Gamma" };
  AVM.upsertSegmentIndex(index, capA);
  assert.ok(index.version > v0);
  assert.equal(AVM.findMatches("Alpha", index, { maxResults: 24 }).length, 0);
  assert.equal(AVM.findMatches("Gamma", index, { maxResults: 24 })[0].captureId, "c1");
  assert.equal(AVM.findMatches("Beta", index, { maxResults: 24 })[0].captureId, "c2");

  const v1 = index.version;
  AVM.removeSegmentIndex(index, "c2");
  assert.ok(index.version > v1);
  assert.equal(AVM.findMatches("Beta", index, { maxResults: 24 }).length, 0);
});

test("a single capture segment can be used directly as an index (pinned lookup)", () => {
  const cap = capture("c1", { deep: { value: "PinnedValue" } });
  const segment = AVM.buildSegmentIndex(cap);
  const hits = AVM.findMatches("PinnedValue", segment, { maxResults: 24 });
  assert.equal(hits[0].path, "deep.value");
});

test("findMatches bounds hits examined for very common values", () => {
  const caps = [];
  for (let c = 0; c < 30; c++) {
    const records = Array.from({ length: 200 }, (_, i) => ({ id: i, status: "Active" }));
    caps.push(capture("c" + c, { data: records }, { time: 1000 + c }));
  }
  const segmented = AVM.createSegmentedIndex(caps);
  const stats = {};
  const started = Date.now();
  const results = AVM.findMatches("Active", segmented, { maxResults: 24, stats });
  assert.ok(Date.now() - started < 1000, "bounded query should be fast");
  assert.equal(results.length, 24);
  assert.ok(stats.hitsExamined <= 4096, `hitsExamined=${stats.hitsExamined}`);
  assert.equal(stats.sources, 30);
});

test("ranker v2 lets a strongly contextual numeric match beat common exact duplicates (v1 cannot)", () => {
  const contextText = "total code ORD-1042";
  const visibleText = "ORD-1042 1249.50";
  const numeric = {
    captureId: "cNum", method: "GET", url: "https://example.test/api/orders", status: 200, time: 5000,
    path: "data.total", value: "1249.5", valueType: "number", matchType: "numeric",
    matchedText: "1249.50", tier: 3,
    recordContext: [{ path: "data.code", label: "code", value: "ORD-1042", type: "string" }]
  };
  const commons = Array.from({ length: 8 }, (_, i) => ({
    captureId: "cCommon" + i, method: "GET", url: "https://example.test/api/orders", status: 200, time: 4000 + i,
    path: "data[" + i + "].status", value: "Active", valueType: "string", matchType: "exact",
    matchedText: "Active", tier: 0, recordContext: []
  }));
  const matches = [numeric, ...commons];
  const options = { pageUrl: "https://example.test/page", contextText, visibleText };
  const v1 = AVM.rankMatches(matches, options);
  assert.equal(v1[0].matchType, "exact", "v1 bands keep exact match on top");
  const v2 = AVM.rankMatches(matches, { ...options, rankerVersion: 2 });
  assert.equal(v2[0].matchType, "numeric", "v2 context + rarity penalty reorders");
  assert.ok(v2[0].score > v2[1].score);
});

// Golden set: ground truth is (captureId, path). Metrics are computed, not eyeballed.
function evaluateGolden(cases, rankerVersion) {
  let p1 = 0;
  let recall5 = 0;
  for (const c of cases) {
    const caps = c.captures.map((cap) => capture(cap.id, cap.json, { url: cap.url, time: cap.time }));
    const index = AVM.createSegmentedIndex(caps);
    const raw = AVM.findMatches(c.text, index, { mode: "inspect", maxResults: 24 });
    for (const match of raw) {
      const cap = caps.find((x) => x.id === match.captureId);
      match.recordContext = cap ? AVM.recordContext(cap.json, match.path) : [];
    }
    const ranked = AVM.rankMatches(raw, {
      pageUrl: "https://example.test/page",
      contextText: c.contextText || "",
      visibleText: c.text,
      rankerVersion
    });
    if (ranked[0] && ranked[0].captureId === c.expected.captureId && ranked[0].path === c.expected.path) p1++;
    if (ranked.slice(0, 5).some((m) => m.captureId === c.expected.captureId && m.path === c.expected.path)) recall5++;
  }
  return { precisionAt1: p1 / cases.length, recallAt5: recall5 / cases.length, total: cases.length };
}

test("golden set: v2 ranks the true source first on exact, contextual, numeric and fragment cases", () => {
  const cases = [
    {
      text: "Maya Chen", contextText: "Customer name",
      captures: [{ id: "c1", json: { customer: { name: "Maya Chen" } }, url: "https://example.test/api/profile", time: 2000 }],
      expected: { captureId: "c1", path: "customer.name" }
    },
    {
      text: "Active", contextText: "Maya Chen status",
      captures: [
        { id: "c1", json: { user: { id: 7, name: "Maya Chen", status: "Active" } }, url: "https://example.test/api/users/7", time: 2000 },
        { id: "c2", json: { user: { id: 9, name: "Bob Lee", status: "Active" } }, url: "https://example.test/api/users/9", time: 3000 }
      ],
      expected: { captureId: "c1", path: "user.status" }
    },
    {
      text: "$1,249.50", contextText: "Order total",
      captures: [
        { id: "c1", json: { order: { total: 1249.5, currency: "USD" } }, url: "https://example.test/api/orders/1", time: 2000 },
        { id: "c2", json: { order: { total: 999, currency: "USD" } }, url: "https://example.test/api/orders/2", time: 3000 }
      ],
      expected: { captureId: "c1", path: "order.total" }
    },
    {
      text: "Hello Maya Chen!", contextText: "Greeting",
      captures: [{ id: "c1", json: { greeting: { text: "Maya Chen" } }, url: "https://example.test/api/greeting", time: 2000 }],
      expected: { captureId: "c1", path: "greeting.text" }
    }
  ];
  const metrics = evaluateGolden(cases, 2);
  assert.equal(metrics.precisionAt1, 1, JSON.stringify(metrics));
  assert.equal(metrics.recallAt5, 1, JSON.stringify(metrics));
});
