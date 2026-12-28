/*
 * Optional unique-value mocking for duplicate-heavy testing sessions.
 * Pure data transform: usable in the MAIN world, isolated world, and Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.AVM_MOCK = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MAX_LEAVES = 6000;
  const MAX_DEPTH = 12;
  const MAX_STRING_LENGTH = 300;
  const NOISE_VALUES = new Set(["true", "false", "null", "undefined", "nan", "n/a", "na", "none"]);

  function isIdentifier(key) {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);
  }

  function joinPath(base, key) {
    const segment = isIdentifier(key) ? key : "[" + JSON.stringify(key) + "]";
    if (!base) return segment;
    return segment.charAt(0) === "[" ? base + segment : base + "." + segment;
  }

  function normalizeText(value) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  }

  function createMockState() {
    return {
      prefixSeq: 0,
      numberSeq: 0,
      usedNumbers: new Set(),
      usedPrefixes: new Set()
    };
  }

  function collectNumbers(node, state, depth) {
    if (node == null || depth > MAX_DEPTH) return;
    if (typeof node === "number" && Number.isFinite(node)) {
      state.usedNumbers.add(node);
      return;
    }
    if (typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) collectNumbers(node[i], state, depth + 1);
      return;
    }
    for (const key of Object.keys(node)) collectNumbers(node[key], state, depth + 1);
  }

  function mockUniqueValues(json, options) {
    const opts = options || {};
    const maxLeaves = opts.maxLeaves == null ? MAX_LEAVES : opts.maxLeaves;
    const maxDepth = opts.maxDepth == null ? MAX_DEPTH : opts.maxDepth;
    const state = opts.state || createMockState();
    const map = {};
    const stats = { leaves: 0, changed: 0, strings: 0, numbers: 0, ununiquifiable: 0 };

    function nextPrefix() {
      let prefix;
      do {
        prefix = "U" + String(++state.prefixSeq).padStart(3, "0");
      } while (state.usedPrefixes.has(prefix));
      state.usedPrefixes.add(prefix);
      return prefix;
    }

    function nextNumber(value) {
      const decimals = String(value).split(".")[1];
      const precision = Math.max(decimals ? decimals.length : 0, 2);
      const step = Math.pow(10, -precision);
      let candidate;
      do {
        candidate = Number((value + ++state.numberSeq * step).toFixed(precision));
      } while (state.usedNumbers.has(candidate));
      state.usedNumbers.add(candidate);
      return candidate;
    }

    function walk(node, path, depth) {
      if (depth > maxDepth || stats.leaves >= maxLeaves || node == null) return node;
      if (Array.isArray(node)) {
        return node.map((item, i) => walk(item, path + "[" + i + "]", depth + 1));
      }
      if (typeof node !== "object") {
        stats.leaves++;
        if (typeof node === "number" && Number.isFinite(node)) {
          const mocked = nextNumber(node);
          map[path] = node;
          stats.changed++;
          stats.numbers++;
          return mocked;
        }
        if (typeof node === "string") {
          const normalized = normalizeText(node);
          if (normalized.length > 0 && normalized.length <= MAX_STRING_LENGTH && !NOISE_VALUES.has(normalized.toLowerCase())) {
            const mocked = nextPrefix() + "-" + node;
            map[path] = node;
            stats.changed++;
            stats.strings++;
            return mocked;
          }
        }
        stats.ununiquifiable++;
        return node;
      }
      const out = {};
      for (const key of Object.keys(node)) {
        out[key] = walk(node[key], joinPath(path, key), depth + 1);
      }
      return out;
    }

    const mocked = walk(json, "", 0);
    return { json: mocked, map, stats, state };
  }

  return { createMockState, mockUniqueValues };
});
