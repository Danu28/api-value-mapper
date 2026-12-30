/* Synthetic matcher benchmark (not part of npm test).
 * Usage: node test/bench.mjs   (env: AVM_BENCH_CAPTURES, AVM_BENCH_RECORDS, AVM_BENCH_RUNS)
 * Reports segmented vs legacy index build, bounded common-value queries, heap use.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AVM = require("../extension/src/matcher.js");

const CAPTURES = Number(process.env.AVM_BENCH_CAPTURES || 150);
const RECORDS = Number(process.env.AVM_BENCH_RECORDS || 1000);
const RUNS = Number(process.env.AVM_BENCH_RUNS || 50);

function makeCapture(id) {
  const data = Array.from({ length: RECORDS }, (_, i) => ({
    id: i,
    name: "Person " + i,
    status: i % 5 ? "Active" : "Pending",
    total: 1000 + i,
    code: "ORD-" + i
  }));
  return {
    id: "c" + id, method: "GET", url: "https://example.test/api/" + id,
    status: 200, time: Date.now() - id, observationCount: 1, operationName: null, json: { data }
  };
}

const caps = Array.from({ length: CAPTURES }, (_, i) => makeCapture(i));
let started = Date.now();
const segmented = AVM.createSegmentedIndex(caps);
const segmentedMs = Date.now() - started;

started = Date.now();
const legacy = AVM.createSearchIndex(caps);
const legacyMs = Date.now() - started;

function bench(label, index, text) {
  const stats = {};
  started = Date.now();
  let results = [];
  for (let k = 0; k < RUNS; k++) {
    results = AVM.findMatches(text, index, { maxResults: 24, stats });
    AVM.rankMatches(results, {
      pageUrl: "https://example.test/page", contextText: "status orders total",
      visibleText: text, rankerVersion: 2
    });
  }
  console.log(JSON.stringify({
    label, text, runs: RUNS, totalMs: Date.now() - started,
    perQueryMs: Number(((Date.now() - started) / RUNS).toFixed(2)),
    results: results.length, hitsExamined: stats.hitsExamined, sources: stats.sources
  }));
}

console.log(JSON.stringify({ captures: CAPTURES, recordsPerCapture: RECORDS, segmentedBuildMs: segmentedMs, legacyBuildMs: legacyMs }));
bench("segmented-common", segmented, "Active");
bench("segmented-rare", segmented, "ORD-42");
bench("segmented-missing", segmented, "NotPresentXYZ");
bench("legacy-common", legacy, "Active");
console.log(JSON.stringify({ heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1048576) }));
