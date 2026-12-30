/*
 * Value <-> JSON-path matcher.
 * Shared by the content script (browser) and the Node unit tests (CommonJS).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.AVM = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const NOISE_VALUES = new Set(["true", "false", "null", "undefined", "nan", "n/a", "na", "none"]);
  const PARTIAL_WORD_NOISE = new Set([
    "and", "are", "for", "from", "has", "have", "into", "its", "not", "of", "per", "the", "this", "was", "with", "you", "your"
  ]);
  const MAX_PARTIAL_WORDS_PER_VALUE = 64;

  const MAX_LEAVES = 6000;
  const MAX_DEPTH = 12;
  const MAX_STRING_LENGTH = 300;
  const MAX_TEXT_LENGTH = 600;
  const MAX_NGRAM_TOKENS = 4;
  const MAX_NGRAM_LOOKUPS = 48;
  const MAX_TOKEN_ROWS = 18;

  const TIER_RANK = { exact: 0, case: 1, substring: 2, numeric: 3 };
  const MATCH_SCORE_BASE = { exact: 76, case: 51, substring: 26, numeric: 1 };
  const MATCH_SCORE_MAX = { exact: 100, case: 75, substring: 50, numeric: 25 };
  const NON_CONTEXT_WORDS = new Set([
    "api", "data", "edge", "edges", "item", "items", "list", "node", "nodes", "payload",
    "record", "records", "response", "result", "results"
  ]);
  const SENSITIVE_QUERY_KEY_RE = /(?:auth|token|secret|password|credential|signature)|(?:^|[_-])key(?:$|[_-])/i;
  const TRACKING_QUERY_KEY_RE = /^(?:utm_.+|gclid|fbclid|dclid|msclkid)$/i;
  const NUM_RE = /(?<![\w/.:])(-?[0-9][0-9,]*(?:\.[0-9]+)?)(?![\w.:]|\/[0-9])/g;
  const EDGE_PUNCT_RE = /^[\s"'`.,;:!?()[\]{}<>–—·•|/\\]+|[\s"'`.,;:!?()[\]{}<>–—·•|/\\]+$/g;

  function normalizeText(value) {
    return String(value == null ? "" : value)
      .replace(/\s+/g, " ")
      .trim();
  }

  function stripEdgePunctuation(text) {
    return text.replace(EDGE_PUNCT_RE, "");
  }

  function isIdentifier(key) {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);
  }

  function joinPath(base, key) {
    const segment = isIdentifier(key) ? key : "[" + JSON.stringify(key) + "]";
    if (!base) return segment;
    return segment.charAt(0) === "[" ? base + segment : base + "." + segment;
  }

  function flattenJson(json, options) {
    const opts = options || {};
    const maxLeaves = opts.maxLeaves == null ? MAX_LEAVES : opts.maxLeaves;
    const maxDepth = opts.maxDepth == null ? MAX_DEPTH : opts.maxDepth;
    const out = [];
    const ancestors = new Set();

    const walk = (node, path, depth) => {
      if (out.length >= maxLeaves || depth > maxDepth || node == null) return;
      const kind = typeof node;
      if (kind === "string") {
        if (node.length > 0 && node.length <= MAX_STRING_LENGTH) {
          out.push({ path, value: node, type: "string" });
        }
        return;
      }
      if (kind === "number") {
        if (Number.isFinite(node)) out.push({ path, value: String(node), type: "number" });
        return;
      }
      if (kind === "boolean") {
        out.push({ path, value: node ? "true" : "false", type: "boolean" });
        return;
      }
      if (kind !== "object") return;
      if (ancestors.has(node)) return;
      ancestors.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], path + "[" + i + "]", depth + 1);
          if (out.length >= maxLeaves) break;
        }
      } else {
        const keys = Object.keys(node);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          walk(node[key], joinPath(path, key), depth + 1);
          if (out.length >= maxLeaves) break;
        }
      }
      ancestors.delete(node);
    };

    walk(json, "", 0);
    return out;
  }

  function canonicalNumber(raw) {
    const cleaned = String(raw).replace(/,/g, "");
    const num = Number(cleaned);
    return Number.isFinite(num) ? String(num) : cleaned;
  }

  const tokenCache = new Map();
  const comparableCache = new Map();
  const requestFeaturesCache = new Map();

  function contextTokens(value) {
    const cacheKey = String(value == null ? "" : value);
    const cached = tokenCache.get(cacheKey);
    if (cached) return cached.slice();
    const prepared = String(value == null ? "" : value)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase();
    const tokens = prepared.match(/[a-z0-9]+/g) || [];
    const result = tokens.filter(
      (token) => !/^[0-9]+$/.test(token) && !/^v[0-9]+$/.test(token) && !NON_CONTEXT_WORDS.has(token)
    );
    if (tokenCache.size >= 2048) tokenCache.clear();
    tokenCache.set(cacheKey, result);
    return result.slice();
  }

  function tokensMatch(left, right) {
    return (
      left === right ||
      (left.length > 3 && left.endsWith("s") && left.slice(0, -1) === right) ||
      (right.length > 3 && right.endsWith("s") && right.slice(0, -1) === left)
    );
  }

  function overlapsContext(tokens, context) {
    for (const token of tokens) {
      for (const word of context) {
        if (tokensMatch(token, word)) return true;
      }
    }
    return false;
  }

  function decodeUrlPart(value) {
    try {
      return decodeURIComponent(String(value));
    } catch {
      return String(value);
    }
  }

  function requestFeatures(rawUrl) {
    const cacheKey = String(rawUrl || "");
    const cachedFeatures = requestFeaturesCache.get(cacheKey);
    if (cachedFeatures) return cachedFeatures;
    try {
      const parsed = new URL(String(rawUrl || ""));
      const pathValues = parsed.pathname.split("/").filter(Boolean).map(decodeUrlPart);
      const pathTokens = pathValues.flatMap(contextTokens);
      const queryKeyTokens = [];
      const urlValues = pathValues.slice();
      for (const [key, value] of parsed.searchParams) {
        if (SENSITIVE_QUERY_KEY_RE.test(key) || TRACKING_QUERY_KEY_RE.test(key)) continue;
        queryKeyTokens.push(...contextTokens(key));
        urlValues.push(value);
      }
      const features = { origin: parsed.origin, pathTokens, queryKeyTokens, urlValues };
      if (requestFeaturesCache.size >= 512) requestFeaturesCache.clear();
      requestFeaturesCache.set(cacheKey, features);
      return features;
    } catch {
      return { origin: "", pathTokens: [], queryKeyTokens: [], urlValues: [] };
    }
  }

  function comparableValue(value) {
    const cacheKey = String(value == null ? "" : value);
    const cached = comparableCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const result = normalizeText(value).toLowerCase();
    if (comparableCache.size >= 2048) comparableCache.clear();
    comparableCache.set(cacheKey, result);
    return result;
  }

  const IDENTITY_KEY_RE =
    /(^|[_-])(id|key|uuid|guid|name|title|label|email|slug|sku|code|type|status|state|username|handle)([_-]|$)|(^|[_-])(order|user|product|customer|item|account|invoice|ticket|plan)([_-]?)(id|name|number|no|code)$/i;

  function splitPath(path) {
    const out = [];
    const src = String(path || "");
    let i = 0;
    let token = "";
    const flush = () => {
      if (token) {
        out.push(token);
        token = "";
      }
    };
    while (i < src.length) {
      const ch = src[i];
      if (ch === ".") {
        flush();
        i++;
        continue;
      }
      if (ch === "[") {
        flush();
        let close = -1;
        if (src[i + 1] === '"' || src[i + 1] === "'") {
          const quote = src[i + 1];
          for (let j = i + 2; j < src.length; j++) {
            if (src[j] === "\\") { j++; continue; }
            if (src[j] === quote && src[j + 1] === "]") { close = j + 1; break; }
          }
        } else {
          close = src.indexOf("]", i + 1);
        }
        if (close === -1) {
          out.push(src.slice(i + 1));
          break;
        }
        const raw = src.slice(i + 1, close);
        if (/^-?\d+$/.test(raw)) out.push(Number(raw));
        else {
          try {
            out.push(JSON.parse(raw));
          } catch {
            out.push(raw.replace(/^"|"$/g, ""));
          }
        }
        i = close + 1;
        continue;
      }
      token += ch;
      i++;
    }
    flush();
    return out;
  }

  function getByPath(root, path) {
    const segments = Array.isArray(path) ? path : splitPath(path);
    let current = root;
    for (const segment of segments) {
      if (current == null) return undefined;
      if (typeof segment === "number") {
        if (!Array.isArray(current)) return undefined;
        current = current[segment];
      } else {
        if (typeof current !== "object" || current === null) return undefined;
        current = current[segment];
      }
    }
    return current;
  }

  function parentPath(path) {
    const segments = splitPath(path);
    if (segments.length <= 1) return null;
    let out = "";
    for (const seg of segments.slice(0, -1)) out = joinPath(out, seg);
    return out;
  }

  function recordContext(json, path, options) {
    const opts = options || {};
    const maxItems = opts.maxItems == null ? 4 : opts.maxItems;
    const segments = splitPath(path);
    if (!segments.length || json == null || typeof json !== "object") return [];
    const parentSegs = segments.slice(0, -1);
    const leafKey = segments[segments.length - 1];
    const parent = parentSegs.length ? getByPath(json, parentSegs) : json;
    if (!parent || typeof parent !== "object" || Array.isArray(parent)) return [];

    const leafPath = String(path || "");
    const candidates = [];
    const push = (key, value) => {
      if (candidates.length >= 24) return;
      const type = typeof value;
      if (type === "string") {
        const normalized = normalizeText(value);
        if (!normalized || normalized.length > 80) return;
        if (NOISE_VALUES.has(normalized.toLowerCase())) return;
        candidates.push({ key: String(key), value: normalized, type: "string" });
        return;
      }
      if (type === "number" && Number.isFinite(value)) {
        candidates.push({ key: String(key), value: String(value), type: "number" });
        return;
      }
      if (type === "boolean") {
        candidates.push({ key: String(key), value: value ? "true" : "false", type: "boolean" });
      }
    };

    for (const key of Object.keys(parent)) {
      if (String(key) === String(leafKey)) continue;
      const value = parent[key];
      if (value == null || typeof value === "object") continue;
      push(key, value);
    }

    const scored = candidates.map((entry) => {
      const key = entry.key;
      let score = 0;
      if (IDENTITY_KEY_RE.test(key)) score += 6;
      if (/^(id|_id|uuid|guid|key)$/i.test(key)) score += 4;
      if (/name|title|label|email|slug|sku|code/i.test(key)) score += 3;
      if (/status|type|state|kind|role/i.test(key)) score += 2;
      if (entry.type === "boolean") score -= 2;
      if (entry.type === "number" && entry.value.replace(/^-/, "").length < 2) score -= 1;
      if (contextTokens(entry.value).length > 0) score += 1;
      return { entry, score };
    });

    scored.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.entry.key.length - b.entry.key.length;
    });

    const base = parentSegs.length ? parentSegs.reduce((acc, seg) => joinPath(acc, seg), "") : "";
    const out = [];
    for (const item of scored) {
      if (out.length >= maxItems) break;
      if (item.score < 0 && out.length >= 2) continue;
      const pathForEntry = joinPath(base, item.entry.key);
      if (pathForEntry === leafPath) continue;
      out.push({
        path: pathForEntry,
        label: item.entry.key,
        value: item.entry.value,
        type: item.entry.type
      });
    }
    return out;
  }

  function rankMatches(matches, options) {
    const opts = options || {};
    const context = new Set(contextTokens(opts.contextText));
    let pageOrigin = "";
    try {
      pageOrigin = new URL(String(opts.pageUrl || "")).origin;
    } catch {
      /* page URL may be unavailable in matcher-only callers */
    }

    const rankerV2 = opts.rankerVersion === 2 || opts.scoreMode === "v2";
    const visibleComparable = comparableValue(opts.visibleText || "");
    const contextComparable = comparableValue(opts.contextText || "");
    const valueFrequency = new Map();
    if (rankerV2) {
      for (const match of matches || []) {
        const key = comparableValue(match && match.value);
        if (key) valueFrequency.set(key, (valueFrequency.get(key) || 0) + 1);
      }
    }
    const requestCache = new Map();
    const requestFor = (url) => {
      const key = String(url || "");
      if (!requestCache.has(key)) requestCache.set(key, requestFeatures(key));
      return requestCache.get(key);
    };

    const ranked = (matches || []).map((match) => {
      const scoreSignals = [];
      const addSignal = (label, points, priority) => {
        if (points > 0) scoreSignals.push({ label, points, priority });
      };
      const request = requestFor(match.url);

      if (pageOrigin && pageOrigin !== "null" && request.origin === pageOrigin) {
        addSignal("Same page origin", 6, 7);
      }

      const pathTokens = contextTokens(match.path);
      const leaf = pathTokens.length ? pathTokens[pathTokens.length - 1] : "";
      if (leaf && overlapsContext([leaf], context)) addSignal("Response key aligns with UI context", 8, 2);

      const otherPathTokens = Array.from(new Set(pathTokens)).filter((token) => token !== leaf);
      const pathOverlapCount = otherPathTokens.filter((token) => overlapsContext([token], context)).length;
      const pathPoints = Math.min(4, pathOverlapCount * 2);
      if (pathPoints) addSignal("Other response path keys align with UI context", pathPoints, 3);

      if (overlapsContext(request.pathTokens, context)) addSignal("Request route aligns with UI context", 2, 5);
      if (overlapsContext(request.queryKeyTokens, context)) addSignal("Query parameter name aligns with UI context", 2, 6);

      const comparedValues = [opts.visibleText, match.matchedText, match.value]
        .filter((value) => value != null && value !== "")
        .map(comparableValue);
      if (request.urlValues.some((value) => comparedValues.includes(comparableValue(value)))) {
        addSignal("Request URL contains the matched value", 2, 4);
      }

      const record = Array.isArray(match.recordContext) ? match.recordContext : [];
      if (record.length && context.size) {
        let matchedFields = 0;
        let points = 0;
        for (const entry of record) {
          const value = normalizeText(entry && entry.value);
          if (!value) continue;
          const valueTokens = contextTokens(value);
          const valueComparable = comparableValue(value);
          const exactInVisible = visibleComparable && valueComparable.length >= 2 && visibleComparable.indexOf(valueComparable) !== -1;
          const exactInContext = !exactInVisible && contextComparable && valueComparable.length >= 2 && contextComparable.indexOf(valueComparable) !== -1;
          const tokenOverlap = !exactInVisible && !exactInContext && valueTokens.length > 0 && overlapsContext(valueTokens, context);
          if (exactInVisible || exactInContext || tokenOverlap) {
            matchedFields++;
            points += exactInVisible ? 4 : 3;
            if (matchedFields >= 2) break;
          }
        }
        if (points) addSignal("Same-record field matches UI context", Math.min(8, points), 1);
      }

      const tier = TIER_RANK[match.matchType] == null ? TIER_RANK.numeric : TIER_RANK[match.matchType];
      const baseScore = MATCH_SCORE_BASE[match.matchType] == null ? MATCH_SCORE_BASE.numeric : MATCH_SCORE_BASE[match.matchType];
      const maxScore = MATCH_SCORE_MAX[match.matchType] == null ? MATCH_SCORE_MAX.numeric : MATCH_SCORE_MAX[match.matchType];
      scoreSignals.sort((a, b) => a.priority - b.priority);

      let score = baseScore;
      let availablePoints = maxScore - baseScore;
      const creditedSignals = [];
      if (rankerV2) {
        const bases = { exact: 55, case: 42, substring: 28, numeric: 20 };
        score = bases[match.matchType] == null ? 20 : bases[match.matchType];
        for (const signal of scoreSignals) {
          const scaled = Math.round(signal.points * (signal.priority <= 2 ? 2 : 1.5));
          if (scaled <= 0) continue;
          score += scaled;
          creditedSignals.push({ label: signal.label, points: scaled });
        }
        const frequency = valueFrequency.get(comparableValue(match.value)) || 1;
        if (frequency >= 8) score -= 14;
        else if (frequency >= 4) score -= 8;
        else if (frequency === 1 && match.matchType === "exact") {
          score += 8;
          creditedSignals.push({ label: "Rare value across captures", points: 8 });
        }
        const valueLength = String(match.value || "").length;
        if (valueLength >= 12) {
          score += 4;
          creditedSignals.push({ label: "Specific long value", points: 4 });
        }
        score = Math.max(1, Math.min(100, score));
        return Object.assign({}, match, { tier, score, scoreSignals: creditedSignals, rankerVersion: 2 });
      }
      for (const signal of scoreSignals) {
        const points = Math.min(signal.points, availablePoints);
        if (points <= 0) continue;
        score += points;
        availablePoints -= points;
        creditedSignals.push({ label: signal.label, points });
      }

      return Object.assign({}, match, { tier, score, scoreSignals: creditedSignals });
    });

    ranked.sort((a, b) => {
      if (rankerV2 && a.score !== b.score) return b.score - a.score;
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.score !== b.score) return b.score - a.score;
      const aLength = String(a.value).length;
      const bLength = String(b.value).length;
      if (aLength !== bLength) return bLength - aLength;
      if (a.matchedText.length !== b.matchedText.length) return b.matchedText.length - a.matchedText.length;
      if (a.time !== b.time) return (b.time || 0) - (a.time || 0);
      return String(a.path || "").length - String(b.path || "").length;
    });
    return ranked;
  }

  // Input is ranked; the first capture becomes the representative for each source.
  function groupMatchesBySource(matches) {
    const groups = new Map();
    for (const match of matches || []) {
      if (!match) continue;
      const key = JSON.stringify([match.method || "", match.url || "", match.path || ""]);
      let group = groups.get(key);
      if (!group) {
        group = Object.assign({}, match, { sourceCaptureCount: 0, sourceValueVariants: [] });
        groups.set(key, group);
      }
      group.sourceCaptureCount += Number.isSafeInteger(match.observationCount) && match.observationCount > 0
        ? match.observationCount
        : 1;
      const valueType = match.valueType || typeof match.value;
      let variant = group.sourceValueVariants.find((entry) => entry.valueType === valueType && entry.value === match.value);
      if (!variant) {
        variant = { value: match.value, valueType, count: 0 };
        group.sourceValueVariants.push(variant);
      }
      variant.count++;
    }
    return Array.from(groups.values());
  }

  function pushToMap(map, key, value) {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(value);
  }

  function buildIndex(json) {
    const leaves = flattenJson(json);
    const exact = new Map();
    const lower = new Map();
    const numeric = new Map();
    const words = new Map();
    let valueCount = 0;

    for (const leaf of leaves) {
      if (leaf.type === "boolean") continue;
      const normalized = normalizeText(leaf.value);
      if (!normalized || NOISE_VALUES.has(normalized.toLowerCase())) continue;
      const entry = { path: leaf.path, value: leaf.value, type: leaf.type };
      valueCount++;
      pushToMap(exact, normalized, entry);
      pushToMap(lower, normalized.toLowerCase(), entry);

      const numericLeaf = leaf.type === "number" || (leaf.type === "string" && Number.isFinite(Number(normalized)));
      if (numericLeaf) {
        pushToMap(numeric, canonicalNumber(normalized), entry);
      } else if (leaf.type === "string") {
        const seenNumbers = new Set();
        NUM_RE.lastIndex = 0;
        let numericMatch;
        let numberCount = 0;
        while ((numericMatch = NUM_RE.exec(normalized)) !== null && numberCount < 24) {
          const canonical = canonicalNumber(numericMatch[1]);
          if (!seenNumbers.has(canonical)) {
            seenNumbers.add(canonical);
            pushToMap(numeric, canonical, entry);
          }
          numberCount++;
        }

        const parts = normalized.match(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g) || [];
        if (parts.length > 1) {
          const seenWords = new Set();
          let wordCount = 0;
          for (const part of parts) {
            const word = part.toLowerCase();
            if (word.length < 3 || PARTIAL_WORD_NOISE.has(word) || seenWords.has(word)) continue;
            seenWords.add(word);
            pushToMap(words, word, entry);
            if (++wordCount >= MAX_PARTIAL_WORDS_PER_VALUE) break;
          }
        }
      }
    }

    return { exact, lower, numeric, words, valueCount, leafCount: leaves.length };
  }

  function appendToSearchIndex(searchIndex, capture) {
    const index = capture.index || (capture.index = buildIndex(capture.json));
    const addHits = (target, source) => {
      for (const [key, entries] of source) {
        for (const entry of entries) {
          pushToMap(target, key, {
            capture,
            path: entry.path,
            value: entry.value,
            type: entry.type
          });
        }
      }
    };
    addHits(searchIndex.exact, index.exact);
    addHits(searchIndex.lower, index.lower);
    addHits(searchIndex.numeric, index.numeric);
    addHits(searchIndex.words, index.words);
    return searchIndex;
  }

  function createSearchIndex(captures) {
    const searchIndex = { exact: new Map(), lower: new Map(), numeric: new Map(), words: new Map() };
    for (const capture of captures) appendToSearchIndex(searchIndex, capture);
    return searchIndex;
  }

  // Per-capture segment: one shared entry object per leaf, pushed into each map.
  // Replacing/evicting one capture touches only its segment (see upsert/remove below).
  function buildSegmentIndex(capture) {
    const segment = {
      captureId: capture && capture.id != null ? capture.id : null, capture,
      exact: new Map(), lower: new Map(), numeric: new Map(), words: new Map(),
      valueCount: 0, leafCount: 0, truncated: false, _json: capture ? capture.json : undefined
    };
    if (!capture || capture.json == null) return segment;
    const leaves = flattenJson(capture.json);
    segment.leafCount = leaves.length;
    segment.truncated = leaves.length >= MAX_LEAVES;
    for (const leaf of leaves) {
      if (leaf.type === "boolean") continue;
      const normalized = normalizeText(leaf.value);
      if (!normalized || NOISE_VALUES.has(normalized.toLowerCase())) continue;
      const entry = { capture, path: leaf.path, value: leaf.value, type: leaf.type };
      segment.valueCount++;
      pushToMap(segment.exact, normalized, entry);
      pushToMap(segment.lower, normalized.toLowerCase(), entry);
      const numericLeaf = leaf.type === "number" || (leaf.type === "string" && Number.isFinite(Number(normalized)));
      if (numericLeaf) {
        pushToMap(segment.numeric, canonicalNumber(normalized), entry);
      } else if (leaf.type === "string") {
        const seenNumbers = new Set();
        NUM_RE.lastIndex = 0;
        let numericMatch;
        let numberCount = 0;
        while ((numericMatch = NUM_RE.exec(normalized)) !== null && numberCount < 24) {
          const canonical = canonicalNumber(numericMatch[1]);
          if (!seenNumbers.has(canonical)) {
            seenNumbers.add(canonical);
            pushToMap(segment.numeric, canonical, entry);
          }
          numberCount++;
        }
        const parts = normalized.match(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g) || [];
        if (parts.length > 1) {
          const seenWords = new Set();
          let wordCount = 0;
          for (const part of parts) {
            const word = part.toLowerCase();
            if (word.length < 3 || PARTIAL_WORD_NOISE.has(word) || seenWords.has(word)) continue;
            seenWords.add(word);
            pushToMap(segment.words, word, entry);
            if (++wordCount >= MAX_PARTIAL_WORDS_PER_VALUE) break;
          }
        }
      }
    }
    return segment;
  }

  function createSegmentedIndex(captures) {
    const index = { segments: new Map(), version: 0 };
    for (const capture of captures || []) upsertSegmentIndex(index, capture);
    return index;
  }

  function upsertSegmentIndex(index, capture) {
    if (!index || !capture) return index;
    const existing = capture.segment;
    const segment = existing && existing._json === capture.json && existing.capture === capture
      ? existing
      : buildSegmentIndex(capture);
    segment.capture = capture;
    segment._json = capture.json;
    capture.segment = segment;
    const key = capture.id != null ? capture.id : capture;
    index.segments.delete(key);
    index.segments.set(key, segment);
    index.version = (index.version || 0) + 1;
    return index;
  }

  function removeSegmentIndex(index, captureId) {
    if (!index || !index.segments) return index;
    if (index.segments.delete(captureId)) index.version = (index.version || 0) + 1;
    return index;
  }

  function isAllowedValue(value, type, mode) {
    const normalized = normalizeText(value);
    if (!normalized || NOISE_VALUES.has(normalized.toLowerCase())) return false;
    if (type === "number") {
      if (mode === "annotate" && canonicalNumber(normalized).replace(/^-/, "").length < 2) return false;
      return true;
    }
    if (type === "string") {
      return normalized.length >= (mode === "annotate" ? 3 : 1);
    }
    return false;
  }

  function findMatches(rawText, searchIndex, options) {
    const opts = options || {};
    const mode = opts.mode === "annotate" ? "annotate" : "inspect";
    const maxResults = opts.maxResults || 16;
    const maxTextLength = opts.maxTextLength || MAX_TEXT_LENGTH;
    const text = normalizeText(rawText);
    if (!text || text.length > maxTextLength || !searchIndex) return [];
    // Accept a legacy merged index, a segmented index, or a single segment.
    const sources = searchIndex.segments
      ? Array.from(searchIndex.segments.values()).reverse()
      : searchIndex.exact
        ? [searchIndex]
        : [];
    if (!sources.length) return [];
    const stats = opts.stats && typeof opts.stats === "object" ? opts.stats : null;
    const maxHitsPerPhase = opts.maxHitsExamined != null ? opts.maxHitsExamined : 4096;
    let hitsExamined = 0;
    let phaseHits = 0;
    if (stats) { stats.hitsExamined = 0; stats.sources = sources.length; stats.hitBudgetExhausted = false; }

    const found = new Map();

    const record = (hit, matchType, matchedText, caseInsensitive) => {
      if (phaseHits >= maxHitsPerPhase) { if (stats) stats.hitBudgetExhausted = true; return false; }
      phaseHits++; hitsExamined++;
      if (!hit || !isAllowedValue(hit.value, hit.type, mode)) return false;
      if (mode === "annotate") {
        if (matchType === "substring" && matchedText.length < 4) return false;
        if (
          matchType === "numeric" &&
          canonicalNumber(matchedText).replace(/^-/, "").length < 2
        ) {
          return false;
        }
      }

      const tier = TIER_RANK[matchType];
      const captureId = hit.capture.id;
      const key = captureId + "\u0000" + hit.path;
      const previous = found.get(key);
      const valueLength = String(hit.value).length;
      const item = {
        captureId,
        method: hit.capture.method,
        url: hit.capture.url,
        status: hit.capture.status,
        time: hit.capture.time,
        observationCount: hit.capture.observationCount || 1,
        operationName: hit.capture.operationName || null,
        path: hit.path,
        value: hit.value,
        valueType: hit.type,
        matchType,
        caseInsensitive: !!caseInsensitive || !!hit.caseInsensitive,
        matchedText,
        tier,
        _valueLength: valueLength
      };

      if (
        !previous ||
        tier < previous.tier ||
        (tier === previous.tier &&
          (valueLength > previous._valueLength ||
            (valueLength === previous._valueLength && matchedText.length > previous.matchedText.length)))
      ) {
        found.set(key, item);
      }
      return true;
    };

    const lookupCandidate = (candidate, exactType, caseType, allowCase) => {
      if (!candidate) return 0;
      let recorded = 0;
      for (const source of sources) {
        if (phaseHits >= maxHitsPerPhase) break;
        const exactHits = source.exact.get(candidate);
        if (exactHits) {
          for (const hit of exactHits) {
            if (phaseHits >= maxHitsPerPhase) break;
            if (record(hit, exactType, candidate)) recorded++;
          }
        }
      }
      if (recorded === 0 && allowCase) {
        const lowerCandidate = candidate.toLowerCase();
        if (lowerCandidate !== candidate) {
          for (const source of sources) {
            if (phaseHits >= maxHitsPerPhase) break;
            const lowerHits = source.lower.get(lowerCandidate);
            if (lowerHits) {
              for (const hit of lowerHits) {
                if (phaseHits >= maxHitsPerPhase) break;
                if (record(hit, caseType, candidate, true)) recorded++;
              }
            }
          }
        }
      }
      return recorded;
    };

    // 1) Whole text, exact then case-insensitive.
    lookupCandidate(text, "exact", "case", true);

    // 2) Whole text without surrounding punctuation (e.g. quoted or parenthesized labels).
    const strippedWhole = stripEdgePunctuation(text);
    if (strippedWhole && strippedWhole !== text && strippedWhole.length >= 1) {
      lookupCandidate(strippedWhole, "exact", "case", true);
    }

    // 3) Multi-word fragments (n-grams) for labels like "Status: Active" or "John Doe · Admin".
    phaseHits = 0;
    const tokens = text.split(" ");
    if (tokens.length > 1) {
      const rowLimit = tokens.length > MAX_TOKEN_ROWS ? 2 : Math.min(MAX_NGRAM_TOKENS, tokens.length);
      let lookups = 0;
      for (let n = rowLimit; n >= 1 && lookups < MAX_NGRAM_LOOKUPS; n--) {
        for (let i = 0; i + n <= tokens.length && lookups < MAX_NGRAM_LOOKUPS; i++) {
          const candidate = stripEdgePunctuation(tokens.slice(i, i + n).join(" "));
          if (!candidate || candidate === text) continue;
          if (n === 1 && candidate.length < 3) continue;
          lookups++;
          lookupCandidate(candidate, "substring", "substring", candidate.length >= 4);
        }
      }
    }

    // 4) A hovered word can be a fragment of a composite response string.
    phaseHits = 0;
    const partialCandidate = stripEdgePunctuation(text);
    if (partialCandidate.length >= 3 && partialCandidate.indexOf(" ") === -1) {
      for (const source of sources) {
        if (phaseHits >= maxHitsPerPhase) break;
        const wordHits = source.words.get(partialCandidate.toLowerCase());
        if (wordHits) for (const hit of wordHits) record(hit, "substring", partialCandidate);
      }
    }

    // 5) Formatted numbers (currency, thousands separators): "$1,249.50" -> 1249.5.
    phaseHits = 0;
    NUM_RE.lastIndex = 0;
    let numericLookups = 0;
    let match;
    while ((match = NUM_RE.exec(text)) !== null && numericLookups < 24) {
      const raw = match[1];
      const canonical = canonicalNumber(raw);
      if (canonical === text) continue;
      const digits = canonical.replace(/^-/, "");
      if (digits.length < (mode === "annotate" ? 2 : 1)) continue;
      numericLookups++;
      for (const source of sources) {
        if (phaseHits >= maxHitsPerPhase) break;
        const hits = source.numeric.get(canonical);
        if (hits) for (const hit of hits) record(hit, "numeric", raw);
      }
    }

    if (stats) stats.hitsExamined = hitsExamined;
    const results = Array.from(found.values());
    results.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a._valueLength !== b._valueLength) return b._valueLength - a._valueLength;
      if (a.matchedText.length !== b.matchedText.length) {
        return b.matchedText.length - a.matchedText.length;
      }
      if (a.time !== b.time) return (b.time || 0) - (a.time || 0);
      return a.path.length - b.path.length;
    });

    return results.slice(0, maxResults).map((item) => {
      const cleaned = Object.assign({}, item);
      delete cleaned._valueLength;
      return cleaned;
    });
  }

  function originalValueForMatch(match, json, mockMap) {
    if (!match || typeof match.path !== "string") return undefined;
    if (mockMap && Object.prototype.hasOwnProperty.call(mockMap, match.path)) return mockMap[match.path];
    return getByPath(json, match.path);
  }

  return {
    normalizeText,
    originalValueForMatch,
    stripEdgePunctuation,
    flattenJson,
    buildIndex,
    createSearchIndex,
    appendToSearchIndex,
    buildSegmentIndex,
    createSegmentedIndex,
    upsertSegmentIndex,
    removeSegmentIndex,
    findMatches,
    rankMatches,
    groupMatchesBySource,
    canonicalNumber,
    splitPath,
    getByPath,
    parentPath,
    recordContext
  };
});
