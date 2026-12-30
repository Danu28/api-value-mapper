/*
 * Optional targeted unique-value mocking for duplicate-heavy testing sessions.
 * Rules are created from an ambiguous match (URL + JSON path + original value) and
 * applied only to matching leaves. Pure data transform: MAIN world, isolated world, Node.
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
  const MOCK_NUMBER_BASE = 10921;
  const NOISE_VALUES = new Set(["true", "false", "null", "undefined", "nan", "n/a", "na", "none"]);
  const IDENTIFIER_WORD = /(?:^|[._\-])(?:id|ids|key|token|secret|url|uri|href|slug|sku|code|hash|guid|uuid|auth|session)(?:$|[._\-])/i;
  const IDENTIFIER_CAMEL = /[a-z](?:Id|Ids|Key|Token|Url|Uri|Href|Slug|Sku|Code|Hash|Guid|Uuid|Secret|Auth|Session)$/;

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

  function lastKey(path) {
    const src = String(path || "");
    if (src.endsWith("]")) {
      const open = src.lastIndexOf("[");
      if (open >= 0) {
        const raw = src.slice(open + 1, -1);
        try {
          return String(JSON.parse(raw));
        } catch {
          return raw.replace(/^"|"$/g, "");
        }
      }
    }
    const dot = src.lastIndexOf(".");
    return dot >= 0 ? src.slice(dot + 1) : src;
  }

  function isIdentifierPath(path) {
    const key = lastKey(path);
    return IDENTIFIER_WORD.test(key) || IDENTIFIER_CAMEL.test(key);
  }

  function createMockState(rules) {
    const state = { prefixSeq: 0, numberSeq: 0, usedNumbers: new Set(), usedPrefixes: new Set(), usedStrings: new Set() };
    for (const rule of rules || []) {
      if (typeof rule.token === "string") state.usedStrings.add(rule.token);
      if (typeof rule.token === "string") {
        const match = /^U(\d{3})-/.exec(rule.token);
        if (match) {
          state.prefixSeq = Math.max(state.prefixSeq, Number(match[1]));
          state.usedPrefixes.add(match[0].slice(0, 4));
        }
      } else if (typeof rule.token === "number") {
        state.usedNumbers.add(rule.token);
      }
      if (typeof rule.value === "number") state.usedNumbers.add(rule.value);
    }
    return state;
  }

  function collectNumbers(node, used, depth) {
    if (node == null || depth > MAX_DEPTH || used.size > MAX_LEAVES) return;
    if (typeof node === "number" && Number.isFinite(node)) {
      used.add(node);
      return;
    }
    if (typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) collectNumbers(node[i], used, depth + 1);
      return;
    }
    for (const key of Object.keys(node)) collectNumbers(node[key], used, depth + 1);
  }

  function createRule(spec, state) {
    const rule = spec || {};
    const url = typeof rule.url === "string" ? rule.url : "";
    const path = typeof rule.path === "string" ? rule.path : "";
    const value = rule.value;
    if (!url || !path) return { ok: false, reason: "A response URL and JSON path are required." };
    if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) {
      return { ok: false, reason: "Only string and finite number values can be tagged." };
    }
    if (!rule.allowIdentifier && isIdentifierPath(path)) {
      return { ok: false, reason: "Identifier-like field (" + lastKey(path) + ") is protected; it can break follow-up requests." };
    }
    const mockState = state || createMockState();
    if (typeof mockState.usedStrings !== "object" || !mockState.usedStrings) mockState.usedStrings = new Set();
    if (typeof value === "number" && rule.existingNumbers) {
      collectNumbers(rule.existingNumbers, mockState.usedNumbers, 0);
    }
    // Optional user-supplied mock value: empty/absent keeps the auto-generated token.
    const custom = rule.customValue;
    const hasCustom = custom !== undefined && custom !== null && !(typeof custom === "string" && custom.trim() === "");
    if (hasCustom) {
      if (typeof custom !== typeof value) {
        return { ok: false, reason: "Custom mock value must be a " + typeof value + " value to match the original field type." };
      }
      if (custom === value) {
        return { ok: false, reason: "Custom mock value must differ from the original value (" + value + ")." };
      }
      if (typeof value === "string") {
        if (custom.length > MAX_STRING_LENGTH) {
          return { ok: false, reason: "Custom mock value is too long (max " + MAX_STRING_LENGTH + " characters)." };
        }
        if (mockState.usedStrings.has(custom)) {
          return { ok: false, reason: "Custom mock value is already used by another mock rule." };
        }
        mockState.usedStrings.add(custom);
        return { ok: true, rule: { url, path, value, token: custom } };
      }
      if (!Number.isFinite(custom)) {
        return { ok: false, reason: "Custom mock value must be a finite number." };
      }
      if (Number.isInteger(value) && !Number.isInteger(custom)) {
        return { ok: false, reason: "Custom mock value must be a whole number because the original value is an integer." };
      }
      if (mockState.usedNumbers.has(custom)) {
        return { ok: false, reason: "Custom mock value " + custom + " already exists in captured responses; pick a value that is not already present so the match stays 1-of-1." };
      }
      mockState.usedNumbers.add(custom);
      return { ok: true, rule: { url, path, value, token: custom } };
    }
    if (typeof value === "string") {
      const normalized = normalizeText(value);
      if (!normalized || normalized.length > MAX_STRING_LENGTH || NOISE_VALUES.has(normalized.toLowerCase())) {
        return { ok: false, reason: "This string is empty, too long, or a constant that must stay unchanged." };
      }
      let prefix;
      do {
        prefix = "U" + String(++mockState.prefixSeq).padStart(3, "0");
      } while (mockState.usedPrefixes.has(prefix));
      mockState.usedPrefixes.add(prefix);
      mockState.usedStrings.add(prefix + "-" + value);
      return { ok: true, rule: { url, path, value, token: prefix + "-" + value } };
    }
    if (rule.existingNumbers) {
      collectNumbers(rule.existingNumbers, mockState.usedNumbers, 0);
    }
    const isInteger = Number.isInteger(value);
    const decimals = String(value).split(".")[1];
    const precision = Math.max(decimals ? decimals.length : 0, 2);
    const step = Math.pow(10, -precision);
    mockState.usedNumbers.add(value);
    let token;
    for (let attempts = 0; attempts < 10000; attempts++) {
      const sequence = ++mockState.numberSeq;
      const candidate = isInteger
        ? MOCK_NUMBER_BASE + sequence - 1
        : Number((MOCK_NUMBER_BASE + sequence * step).toFixed(precision));
      if (!Number.isFinite(candidate) || candidate === value || mockState.usedNumbers.has(candidate)) continue;
      token = candidate;
      break;
    }
    if (token === undefined) {
      return { ok: false, reason: "Could not generate a unique finite numeric mock value." };
    }
    mockState.usedNumbers.add(token);
    return { ok: true, rule: { url, path, value, token } };
  }

  function applyRules(json, options) {
    const opts = options || {};
    const rules = (Array.isArray(opts.rules) ? opts.rules : []).filter((rule) => rule && rule.url === opts.url);
    if (!rules.length || !json || typeof json !== "object") return null;
    const byPath = new Map();
    for (const rule of rules) {
      if (typeof rule.path !== "string") continue;
      let byValue = byPath.get(rule.path);
      if (!byValue) {
        byValue = new Map();
        byPath.set(rule.path, byValue);
      }
      byValue.set(rule.value, rule);
    }
    const map = {};
    const stats = { leaves: 0, changed: 0 };

    function walk(node, path, depth) {
      if (depth > MAX_DEPTH || stats.leaves >= MAX_LEAVES || node == null) return node;
      if (Array.isArray(node)) {
        return node.map((item, i) => walk(item, path + "[" + i + "]", depth + 1));
      }
      if (typeof node !== "object") {
        stats.leaves++;
        const rule = byPath.get(path) && byPath.get(path).get(node);
        const tokenIsValid =
          rule &&
          typeof rule.token === typeof node &&
          rule.token !== node &&
          (typeof node === "string" ||
            (typeof node === "number" && Number.isFinite(rule.token) && (!Number.isInteger(node) || Number.isInteger(rule.token))));
        if (rule && typeof rule.value === typeof node && rule.value === node && tokenIsValid) {
          Object.defineProperty(map, path, { value: node, enumerable: true, configurable: true, writable: true });
          stats.changed++;
          return rule.token;
        }
        return node;
      }
      const out = {};
      for (const key of Object.keys(node)) {
        Object.defineProperty(out, key, {
          value: walk(node[key], joinPath(path, key), depth + 1),
          enumerable: true,
          configurable: true,
          writable: true
        });
      }
      return out;
    }

    const result = walk(json, "", 0);
    return stats.changed ? { json: result, map, stats } : null;
  }

  return { createMockState, createRule, isIdentifierPath, applyRules };
});
