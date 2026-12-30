import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AVM = require("../extension/src/matcher.js");

function capture(id, json, options = {}) {
  const cap = {
    id,
    method: options.method || "GET",
    url: options.url || "/api/" + id,
    status: options.status || 200,
    time: options.time == null ? 1000 : options.time,
    operationName: options.operationName || null,
    json
  };
  cap.index = AVM.buildIndex(json);
  return cap;
}

function search(captures, text, options) {
  return AVM.findMatches(text, AVM.createSearchIndex(captures), options);
}

test("flattenJson builds readable paths for nested objects, arrays and special keys", () => {
  const flat = AVM.flattenJson({
    user: { name: "Maya", "display-name": "M" },
    items: [{ sku: "A-1", qty: 2 }],
    active: true,
    empty: null
  });
  assert.deepEqual(
    flat.map((leaf) => leaf.path),
    ["user.name", 'user["display-name"]', "items[0].sku", "items[0].qty", "active"]
  );
  assert.deepEqual(flat.find((leaf) => leaf.path === "items[0].qty"), {
    path: "items[0].qty",
    value: "2",
    type: "number"
  });
});

test("flattenJson handles root arrays, cycles, leaf limits and long strings", () => {
  assert.equal(AVM.flattenJson([{ id: "ORD-1" }])[0].path, "[0].id");

  const cyclic = { name: "loop" };
  cyclic.self = cyclic;
  assert.deepEqual(
    AVM.flattenJson(cyclic).map((leaf) => leaf.path),
    ["name"]
  );

  assert.equal(AVM.flattenJson({ tags: [1, 2, 3, 4, 5] }, { maxLeaves: 3 }).length, 3);
  assert.equal(AVM.flattenJson({ ok: "x".repeat(300) }).length, 1);
  assert.equal(AVM.flattenJson({ long: "x".repeat(301) }).length, 0);
});

test("buildIndex counts matchable values and skips noise and booleans", () => {
  const index = AVM.buildIndex({
    name: "Maya Chen",
    count: 42,
    flag: true,
    empty: "N/A",
    cancel: "true",
    blank: "",
    items: ["a"]
  });
  assert.equal(index.valueCount, 3); // name, count, items[0] (single-char values are inspect-only)
  assert.equal(index.exact.has("Maya Chen"), true);
  assert.equal(index.exact.has("N/A"), false);
  assert.equal(index.exact.has("true"), false);
  assert.equal(index.numeric.get("42")[0].path, "count");
});

test("exact value match returns URL, path and capture metadata", () => {
  const cap = capture(
    "c1",
    { data: { user: { name: "Maya Chen", email: "maya.chen@example.com" }, count: 3 } },
    { method: "POST", url: "https://api.example.com/api/users", status: 201, operationName: "GetUser" }
  );
  const results = search([cap], "Maya Chen");
  assert.equal(results.length, 1);
  assert.equal(results[0].path, "data.user.name");
  assert.equal(results[0].value, "Maya Chen");
  assert.equal(results[0].matchType, "exact");
  assert.equal(results[0].captureId, "c1");
  assert.equal(results[0].method, "POST");
  assert.equal(results[0].url, "https://api.example.com/api/users");
  assert.equal(results[0].status, 201);
  assert.equal(results[0].operationName, "GetUser");
});

test("case-insensitive fallback runs only when exact lookup misses", () => {
  const cap = capture("c1", { status: "Active" });
  const exact = search([cap], "Active");
  assert.equal(exact[0].matchType, "exact");
  const ci = search([cap], "ACTIVE");
  assert.equal(ci.length, 1);
  assert.equal(ci[0].matchType, "case");
  assert.equal(ci[0].value, "Active");
});

test("multi-word substring matching finds values inside longer labels", () => {
  const cap = capture("c1", { user: { name: "Maya Chen" } });
  const results = search([cap], "Hello Maya Chen!");
  assert.equal(results.length, 1);
  assert.equal(results[0].matchType, "substring");
  assert.equal(results[0].matchedText, "Maya Chen");
  assert.equal(results[0].path, "user.name");
});

test("formatted currency numbers match numeric values and numeric strings", () => {
  const cap = capture("c1", {
    data: { orders: [{ total: 1249.5, count: 12 }], summary: { revenue: 4372.49 }, priceText: "129.99" }
  });
  const total = search([cap], "$1,249.50");
  assert.equal(total[0].path, "data.orders[0].total");
  assert.equal(total[0].matchType, "numeric");
  assert.equal(total[0].value, "1249.5");

  const revenue = search([cap], "$4,372.49");
  assert.equal(revenue[0].path, "data.summary.revenue");

  const priceText = search([cap], "Price: $129.99");
  assert.ok(priceText.some((r) => r.path === "data.priceText" && r.matchType === "numeric"));

  const plainNumber = search([cap], "12");
  assert.equal(plainNumber[0].path, "data.orders[0].count");
  assert.equal(plainNumber[0].matchType, "exact");
});


test("hover tokens match partial words and slash-delimited currency in composite values", () => {
  const cap = capture("c1", { plan: "Price is $1.99/month for 10 pages/month" });

  const price = search([cap], "$1.99");
  assert.ok(price.some((match) => match.path === "plan" && match.matchType === "numeric"));

  const fullPricePhrase = search([cap], "$1.99/month for 10 pages/month");
  assert.ok(
    fullPricePhrase.some((match) => match.path === "plan" && match.matchType === "numeric" && match.matchedText === "1.99")
  );

  const month = search([cap], "month");
  assert.ok(month.some((match) => match.path === "plan" && match.matchType === "substring" && match.matchedText === "month"));
});
test("numeric fallback ignores date and time fragments", () => {
  const cap = capture("c1", { year: 2026, day: 27, month: 12, hour: 30 });
  assert.deepEqual(search([cap], "12/27/2026"), []);
  assert.deepEqual(search([cap], "12:30"), []);
});

test("newest capture wins and duplicates in the same capture are both reported", () => {
  const older = capture("c1", { name: "Maya Chen" }, { time: 100 });
  const newer = capture("c2", { name: "Maya Chen" }, { time: 200 });
  const ordered = search([older, newer], "Maya Chen");
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0].captureId, "c2");

  const dup = capture("c3", { a: { name: "Maya Chen" }, b: { name: "Maya Chen" } });
  const both = search([dup], "Maya Chen");
  assert.deepEqual(
    both.map((r) => r.path).sort(),
    ["a.name", "b.name"]
  );
});

test("same capture and path is deduplicated, keeping the strongest match type", () => {
  const cap = capture("c1", { total: 129.99 });
  const plain = search([cap], "129.99");
  assert.equal(plain.length, 1);
  assert.equal(plain[0].matchType, "exact");
  const formatted = search([cap], "$129.99");
  assert.equal(formatted.length, 1);
  assert.equal(formatted[0].matchType, "numeric");
});

test("groupMatchesBySource collapses repeated captures while preserving distinct values", () => {
  const url = "https://shop.example.test/api/profile";
  const grouped = AVM.groupMatchesBySource([
    { captureId: "newest", method: "GET", url, path: "user.name", value: "Maya Chen", valueType: "string", score: 90, observationCount: 2 },
    { captureId: "older", method: "GET", url, path: "user.name", value: "Maya Chen", valueType: "string", score: 80 },
    { captureId: "variant", method: "GET", url, path: "user.name", value: "Maya Chen Jr", valueType: "string", score: 70 },
    { captureId: "post", method: "POST", url, path: "user.name", value: "Maya Chen", valueType: "string", score: 60 }
  ]);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].captureId, "newest");
  assert.equal(grouped[0].sourceCaptureCount, 4);
  assert.deepEqual(grouped[0].sourceValueVariants, [
    { value: "Maya Chen", valueType: "string", count: 2 },
    { value: "Maya Chen Jr", valueType: "string", count: 1 }
  ]);
  assert.equal(grouped[1].captureId, "post");
  assert.equal(grouped[1].sourceCaptureCount, 1);
});

test("annotate mode skips short/noisy matches that inspect mode reports", () => {
  const cap = capture("c1", { status: "ok", code: "abc", flag: "true", word: "abcd" });
  assert.equal(search([cap], "ok", { mode: "annotate" }).length, 0);
  assert.equal(search([cap], "ok", { mode: "inspect" }).length, 1);
  assert.equal(search([cap], "true", { mode: "inspect" }).length, 0);

  // "abc" is too short to be flagged inside a longer label while annotating.
  assert.equal(search([cap], "xx abc yy", { mode: "annotate" }).length, 0);
  assert.equal(search([cap], "xx abc yy", { mode: "inspect" })[0].path, "code");

  // Four-character fragments are allowed.
  assert.equal(search([cap], "xx abcd yy", { mode: "annotate" })[0].path, "word");
});

test("maxResults, maxTextLength and missing index are respected", () => {
  const cap = capture("c1", { list: ["Maya Chen", "Maya Chen", "Maya Chen"] });
  assert.equal(search([cap], "Maya Chen", { maxResults: 2 }).length, 2);
  assert.deepEqual(search([cap], "x".repeat(601)), []);
  assert.equal(AVM.findMatches("Maya Chen", null).length, 0);
});

test("context scores prefer matching origin, response path and request route", () => {
  const app = capture(
    "app",
    { data: { orders: [{ total: 1249.5 }] } },
    { url: "https://shop.example.test/api/orders/1249.5?status=shipped" }
  );
  const vendor = capture(
    "vendor",
    { analytics: { value: 1249.5 } },
    { url: "https://metrics.example.test/events?payload=1249.5" }
  );
  const matches = search([vendor, app], "$1,249.50", { mode: "inspect" });
  const ranked = AVM.rankMatches(matches, {
    pageUrl: "https://shop.example.test/orders",
    contextText: "order total status",
    visibleText: "$1,249.50"
  });

  assert.equal(ranked[0].captureId, "app");
  assert.ok(ranked[0].score > ranked[1].score);
  assert.ok(ranked[0].score <= 100);
  assert.deepEqual(
    ranked[0].scoreSignals.map((signal) => signal.label),
    [
      "Response key aligns with UI context",
      "Other response path keys align with UI context",
      "Request URL contains the matched value",
      "Request route aligns with UI context",
      "Query parameter name aligns with UI context",
      "Same page origin"
    ]
  );
});

test("match type score bands never overlap under maximum context", () => {
  const contextualUrl = "https://shop.example.test/api/orders/42?orderId=42";
  const recordContext = [
    { label: "customer", value: "Maya Chen" },
    { label: "status", value: "active" }
  ];
  const common = {
    path: "data.orders[0].total",
    value: "42",
    matchedText: "42",
    time: 1,
    recordContext
  };
  const ranked = AVM.rankMatches(
    [
      { ...common, captureId: "numeric", matchType: "numeric", tier: 3, url: contextualUrl },
      { ...common, captureId: "substring", matchType: "substring", tier: 2, url: contextualUrl },
      { ...common, captureId: "case", matchType: "case", tier: 1, url: contextualUrl },
      {
        captureId: "exact",
        matchType: "exact",
        tier: 0,
        path: "other.value",
        value: "42",
        matchedText: "42",
        url: "https://metrics.example.test/events",
        time: 1
      }
    ],
    {
      pageUrl: "https://shop.example.test/orders",
      contextText: "order total Maya Chen active",
      visibleText: "42"
    }
  );

  assert.deepEqual(ranked.map((match) => match.matchType), ["exact", "case", "substring", "numeric"]);
  assert.deepEqual(ranked.map((match) => match.score), [76, 75, 50, 25]);
});

test("sensitive and tracking query parameters do not affect contextual scores", () => {
  const context = { pageUrl: "https://app.example.test/", contextText: "token secret", visibleText: "Maya" };
  const base = {
    matchType: "exact",
    tier: 0,
    path: "payload.value",
    value: "Maya",
    matchedText: "Maya"
  };
  const plain = AVM.rankMatches([{ ...base, url: "https://metrics.example.test/event" }], context)[0];
  const noisy = AVM.rankMatches(
    [{ ...base, url: "https://metrics.example.test/event?access_token=secret&utm_source=secret" }],
    context
  )[0];

  assert.equal(noisy.score, plain.score);
  assert.doesNotMatch(JSON.stringify(noisy.scoreSignals), /secret|token/i);
});

test("splitPath, getByPath and parentPath resolve nested paths", () => {
  const json = { data: { orders: [{ id: "ORD-1", total: 10 }], "display-name": "Maya" } };
  assert.deepEqual(AVM.splitPath("data.orders[0].total"), ["data", "orders", 0, "total"]);
  assert.deepEqual(AVM.splitPath('data["display-name"]'), ["data", "display-name"]);
  assert.deepEqual(AVM.splitPath("[0].id"), [0, "id"]);
  assert.equal(AVM.getByPath(json, "data.orders[0].id"), "ORD-1");
  assert.equal(AVM.getByPath(json, 'data["display-name"]'), "Maya");
  assert.equal(AVM.parentPath("data.orders[0].total"), "data.orders[0]");
  assert.equal(AVM.parentPath("name"), null);
});

test("recordContext returns sibling identity fields and excludes the matched leaf", () => {
  const json = {
    data: {
      orders: [
        { id: "ORD-1042", customer: "Maya Chen", total: 1249.5, status: "processing", active: true },
        { id: "ORD-1043", customer: "Noah Patel", total: 1249.5, status: "pending", active: false }
      ]
    }
  };
  const context = AVM.recordContext(json, "data.orders[0].total");
  const labels = context.map((entry) => entry.label);
  assert.ok(labels.includes("id"));
  assert.ok(labels.includes("customer"));
  assert.ok(!labels.includes("total"));
  assert.ok(context.some((entry) => entry.label === "id" && entry.value === "ORD-1042"));
  assert.equal(AVM.recordContext(json, "data.orders[0]").length, 0);
  assert.deepEqual(AVM.recordContext(json, "missing.path"), []);
});

test("record context disambiguates same-value candidates from different records", () => {
  const json = {
    data: {
      orders: [
        { id: "ORD-1042", customer: "Maya Chen", total: 1249.5, status: "processing" },
        { id: "ORD-1043", customer: "Noah Patel", total: 1249.5, status: "pending" }
      ]
    }
  };
  const cap = capture("orders", json, { url: "https://shop.example.test/api/orders" });
  const matches = search([cap], "$1,249.50");
  assert.equal(matches.length, 2);

  for (const match of matches) {
    match.recordContext = AVM.recordContext(json, match.path);
  }

  const ranked = AVM.rankMatches(matches, {
    pageUrl: "https://shop.example.test/orders",
    contextText: "ORD-1042 Maya Chen processing",
    visibleText: "$1,249.50"
  });

  assert.equal(ranked[0].path, "data.orders[0].total");
  assert.ok(ranked[0].score > ranked[1].score);
  assert.ok(ranked[0].scoreSignals.some((signal) => signal.label === "Same-record field matches UI context"));
});

const AVM_MOCK = require("../extension/src/mock.js");

test("createRule + applyRules tag only targeted leaves and protect identifier keys", () => {
  const url = "http://127.0.0.1/api/orders";
  const json = {
    data: {
      orders: [
        { id: "TKT-1", owner: "Maya Chen", total: 1249.5, active: true },
        { id: "TKT-2", owner: "Maya Chen", total: 1249.5, active: false }
      ]
    }
  };
  const state = AVM_MOCK.createMockState();
  const owner = AVM_MOCK.createRule({ url, path: "data.orders[0].owner", value: "Maya Chen" }, state);
  const total = AVM_MOCK.createRule({ url, path: "data.orders[0].total", value: 1249.5, existingNumbers: json }, state);
  const blocked = AVM_MOCK.createRule({ url, path: "data.orders[0].id", value: "TKT-1" }, state);
  assert.equal(owner.ok, true);
  assert.equal(total.ok, true);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /Identifier-like/);
  assert.equal(AVM_MOCK.isIdentifierPath("meta.requestId"), true);
  assert.equal(AVM_MOCK.isIdentifierPath("data.user.name"), false);

  const result = AVM_MOCK.applyRules(json, { url, rules: [owner.rule, total.rule] });
  assert.equal(result.stats.changed, 2);
  assert.equal(typeof result.json.data.orders[0].owner, "string");
  assert.match(result.json.data.orders[0].owner, /^U\d{3}-Maya Chen$/);
  assert.equal(typeof result.json.data.orders[0].total, "number");
  assert.notEqual(result.json.data.orders[0].total, 1249.5);
  assert.equal(result.map["data.orders[0].owner"], "Maya Chen");
  assert.equal(result.map["data.orders[0].total"], 1249.5);
  assert.equal(result.json.data.orders[1].owner, "Maya Chen");
  assert.equal(result.json.data.orders[1].total, 1249.5);
  assert.equal(result.json.data.orders[0].active, true);
  assert.equal(result.json.data.orders[0].id, "TKT-1");
  assert.equal(AVM_MOCK.applyRules(json, { url: "http://127.0.0.1/api/other", rules: [owner.rule] }), null);
});

test("numeric mock sentinels skip existing values and give a 1-of-1 exact candidate", () => {
  const url = "http://127.0.0.1/api/counts";
  const responses = [
    { record: { value: 3 } },
    { record: { value: 14 } },
    { record: { value: 10921 } }
  ];
  const created = AVM_MOCK.createRule({
    url,
    path: "record.value",
    value: 3,
    existingNumbers: responses
  });
  assert.equal(created.ok, true);
  assert.equal(created.rule.token, 10922);
  assert.equal(Number.isInteger(created.rule.token), true);
  assert.equal(Number.isFinite(created.rule.token), true);

  const mocked = AVM_MOCK.applyRules(responses[0], { url, rules: [created.rule] });
  assert.equal(mocked.json.record.value, 10922);
  const matches = search([
    capture("mocked", mocked.json, { url }),
    capture("other", responses[1], { url }),
    capture("collision", responses[2], { url })
  ], String(created.rule.token));
  assert.equal(matches.length, 1);
  assert.equal(matches[0].captureId, "mocked");
});

test("fractional mock sentinels stay finite and skip existing fractional values", () => {
  const url = "http://127.0.0.1/api/measurements";
  const created = AVM_MOCK.createRule({
    url,
    path: "measurement.value",
    value: 3.5,
    existingNumbers: [{ value: 3.5 }, { value: 10921.01 }]
  });
  assert.equal(created.ok, true);
  assert.equal(created.rule.token, 10921.02);
  assert.equal(typeof created.rule.token, "number");
  assert.equal(Number.isFinite(created.rule.token), true);
});

test("numeric sentinel generation fails safely when its search range is exhausted", () => {
  const state = AVM_MOCK.createMockState();
  for (let value = 10921; value < 20921; value++) state.usedNumbers.add(value);
  const unavailable = AVM_MOCK.createRule({ url: "http://127.0.0.1/api/counts", path: "value", value: 3 }, state);
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.reason, /unique finite numeric mock value/);
});

test("applyRules preserves __proto__ JSON keys and rejects type-invalid tokens", () => {
  const url = "http://127.0.0.1/api/special";
  const json = JSON.parse('{"__proto__":3,"name":"Maya"}');
  const result = AVM_MOCK.applyRules(json, {
    url,
    rules: [{ url, path: "__proto__", value: 3, token: 4 }]
  });
  assert.ok(result);
  const roundTrip = JSON.parse(JSON.stringify(result.json));
  assert.equal(Object.prototype.hasOwnProperty.call(roundTrip, "__proto__"), true);
  assert.equal(roundTrip["__proto__"], 4);
  assert.equal(Object.prototype.hasOwnProperty.call(result.map, "__proto__"), true);
  assert.equal(result.map["__proto__"], 3);

  for (const token of ["4", 3.01, Infinity]) {
    assert.equal(
      AVM_MOCK.applyRules({ value: 3 }, { url, rules: [{ url, path: "value", value: 3, token }] }),
      null
    );
  }
});

test("numeric match mocking preserves the original JSON number type", () => {
  const url = "https://instantink.hpconnected.com/api/landing_page/v1/settings?locale=us%2Fen&page_name=v2";
  const json = { campaigns: { value: 3 } };
  const cap = capture("c1", json, { url });
  const match = search([cap], "3")[0];

  assert.equal(match.path, "campaigns.value");
  assert.equal(match.value, "3");
  assert.equal(match.valueType, "number");

  const original = AVM.originalValueForMatch(match, cap.json, cap.mockMap);
  assert.equal(original, 3);
  const created = AVM_MOCK.createRule({ url, path: match.path, value: original });
  assert.equal(created.ok, true);

  const mocked = AVM_MOCK.applyRules(json, { url, rules: [created.rule] });
  assert.ok(mocked);
  assert.equal(mocked.json.campaigns.value, created.rule.token);
  assert.equal(typeof mocked.json.campaigns.value, "number");
});

test("splitPath handles closing brackets inside quoted keys", () => {
  const json = { "a]b": { "x.y": "Maya Chen" } };
  const flat = AVM.flattenJson(json);
  assert.equal(flat[0].path, '["a]b"]["x.y"]');
  assert.deepEqual(AVM.splitPath(flat[0].path), ["a]b", "x.y"]);
  assert.equal(AVM.getByPath(json, flat[0].path), "Maya Chen");
  assert.equal(AVM.parentPath(flat[0].path), '["a]b"]');
});

test("numeric mock tokens avoid numbers across multiple captured responses", () => {
  const state = AVM_MOCK.createMockState();
  const first = AVM_MOCK.createRule({
    url: "http://127.0.0.1/api/one",
    path: "record.total",
    value: 1249.5,
    existingNumbers: [{ record: { total: 1249.5, other: 1249.51 } }]
  }, state);
  assert.equal(first.ok, true);
  assert.notEqual(first.rule.token, 1249.51);
});

test("appendToSearchIndex matches createSearchIndex incrementally", () => {
  const capA = capture("c1", { record: { owner: "Maya Chen", total: 1249.5 } });
  const capB = capture("c2", { record: { owner: "Liam Okafor", total: 89.99 } });
  const combined = AVM.createSearchIndex([capA, capB]);
  const incremental = AVM.appendToSearchIndex(AVM.createSearchIndex([]), capA);
  AVM.appendToSearchIndex(incremental, capB);
  for (const field of ["exact", "lower", "numeric", "words"]) {
    assert.deepEqual([...incremental[field].keys()].sort(), [...combined[field].keys()].sort());
    assert.equal(incremental[field].size, combined[field].size);
  }
  assert.equal(AVM.findMatches("Maya Chen", incremental).length, 1);
  assert.equal(AVM.findMatches("89.99", incremental)[0].captureId, "c2");
});

test("rules support different original values at the same response path", () => {
  const url = "http://127.0.0.1/api/profile";
  const state = AVM_MOCK.createMockState();
  const maya = AVM_MOCK.createRule({ url, path: "record.owner", value: "Maya Chen" }, state);
  const liam = AVM_MOCK.createRule({ url, path: "record.owner", value: "Liam Okafor" }, state);
  assert.equal(maya.ok, true);
  assert.equal(liam.ok, true);
  const rules = [maya.rule, liam.rule];
  const taggedMaya = AVM_MOCK.applyRules({ record: { owner: "Maya Chen" } }, { url, rules });
  const taggedLiam = AVM_MOCK.applyRules({ record: { owner: "Liam Okafor" } }, { url, rules });
  assert.equal(taggedMaya.json.record.owner, maya.rule.token);
  assert.equal(taggedLiam.json.record.owner, liam.rule.token);
});

test("createRule honours an optional custom mock value and falls back to the default token", () => {
  const url = "http://127.0.0.1/api/profile";
  const state = AVM_MOCK.createMockState();
  const custom = AVM_MOCK.createRule({ url, path: "data.user.name", value: "Maya Chen", customValue: "Test User" }, state);
  assert.equal(custom.ok, true);
  assert.equal(custom.rule.token, "Test User");
  const applied = AVM_MOCK.applyRules({ data: { user: { name: "Maya Chen" } } }, { url, rules: [custom.rule] });
  assert.equal(applied.json.data.user.name, "Test User");
  assert.deepEqual(applied.map, { "data.user.name": "Maya Chen" });
  // Empty / blank custom value keeps the auto-generated token behaviour.
  const fallback = AVM_MOCK.createRule({ url, path: "data.user.name", value: "Liam Okafor", customValue: "  " }, state);
  assert.equal(fallback.ok, true);
  assert.match(fallback.rule.token, /^U\d{3}-Liam Okafor$/);
  // Validation: type, sameness, length, and duplicate custom tokens are rejected.
  assert.equal(AVM_MOCK.createRule({ url, path: "data.user.name", value: "Maya Chen", customValue: 42 }, state).ok, false);
  assert.match(AVM_MOCK.createRule({ url, path: "data.user.name", value: "Maya Chen", customValue: "Maya Chen" }, state).reason, /must differ/);
  assert.match(AVM_MOCK.createRule({ url, path: "data.user.name", value: "Maya Chen", customValue: "x".repeat(301) }, state).reason, /too long/);
  assert.match(AVM_MOCK.createRule({ url, path: "data.user.name", value: "Other", customValue: "Test User" }, state).reason, /already used/);
});

test("createRule custom numeric mock values preserve integer/float type and uniqueness", () => {
  const url = "http://127.0.0.1/api/orders";
  const state = AVM_MOCK.createMockState();
  const json = { data: { total: 1249.5, count: 4 } };
  const floatRule = AVM_MOCK.createRule({ url, path: "data.total", value: 1249.5, existingNumbers: json, customValue: 999.99 }, state);
  assert.equal(floatRule.ok, true);
  assert.equal(floatRule.rule.token, 999.99);
  const intRule = AVM_MOCK.createRule({ url, path: "data.count", value: 4, existingNumbers: json, customValue: 777 }, state);
  assert.equal(intRule.ok, true);
  assert.equal(intRule.rule.token, 777);
  assert.match(AVM_MOCK.createRule({ url, path: "data.count", value: 4, existingNumbers: json, customValue: 1.5 }, state).reason, /whole number/);
  assert.match(AVM_MOCK.createRule({ url, path: "data.total", value: 1249.5, existingNumbers: json, customValue: 4 }, state).reason, /already exists/);
  assert.match(AVM_MOCK.createRule({ url, path: "data.total", value: 1249.5, existingNumbers: json, customValue: "999" }, state).reason, /must be a number/);
});

test("targeted rules produce a 1-of-1 exact match with other duplicates intact", () => {
  const url = "http://127.0.0.1/api/orders";
  const state = AVM_MOCK.createMockState();
  const rule = AVM_MOCK.createRule({ url, path: "record.owner", value: "Maya Chen" }, state).rule;
  const one = AVM_MOCK.applyRules({ record: { owner: "Maya Chen", amount: 432 } }, { url, rules: [rule] });
  const two = { record: { owner: "Maya Chen", amount: 432 } };

  const capA = capture("c1", one.json);
  const capB = capture("c2", two);
  const ownerMatches = search([capA, capB], one.json.record.owner);
  assert.equal(ownerMatches.length, 1);
  assert.equal(ownerMatches[0].captureId, "c1");
  assert.equal(ownerMatches[0].path, "record.owner");
  assert.deepEqual(search([capA, capB], "432").length, 2);
});
