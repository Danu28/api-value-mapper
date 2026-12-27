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

  function contextTokens(value) {
    const prepared = String(value == null ? "" : value)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase();
    const tokens = prepared.match(/[a-z0-9]+/g) || [];
    return tokens.filter(
      (token) => !/^[0-9]+$/.test(token) && !/^v[0-9]+$/.test(token) && !NON_CONTEXT_WORDS.has(token)
    );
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
      return { origin: parsed.origin, pathTokens, queryKeyTokens, urlValues };
    } catch {
      return { origin: "", pathTokens: [], queryKeyTokens: [], urlValues: [] };
    }
  }

  function comparableValue(value) {
    return normalizeText(value).toLowerCase();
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

    const requestCache = new Map();
    const requestFor = (url) => {
      const key = String(url || "");
      if (!requestCache.has(key)) requestCache.set(key, requestFeatures(key));
      return requestCache.get(key);
    };

    const ranked = (matches || []).map((match) => {
      let score = MATCH_SCORE_BASE[match.matchType] || 1;
      const scoreSignals = [];
      const addSignal = (label, points) => {
        score += points;
        scoreSignals.push({ label, points });
      };
      const request = requestFor(match.url);

      if (pageOrigin && pageOrigin !== "null" && request.origin === pageOrigin) {
        addSignal("Same page origin", 6);
      }

      const pathTokens = contextTokens(match.path);
      const leaf = pathTokens.length ? pathTokens[pathTokens.length - 1] : "";
      if (leaf && overlapsContext([leaf], context)) addSignal("Response key aligns with UI context", 8);

      const otherPathTokens = Array.from(new Set(pathTokens)).filter((token) => token !== leaf);
      const pathOverlapCount = otherPathTokens.filter((token) => overlapsContext([token], context)).length;
      const pathPoints = Math.min(4, pathOverlapCount * 2);
      if (pathPoints) addSignal("Other response path keys align with UI context", pathPoints);

      if (overlapsContext(request.pathTokens, context)) addSignal("Request route aligns with UI context", 2);
      if (overlapsContext(request.queryKeyTokens, context)) addSignal("Query parameter name aligns with UI context", 2);

      const comparedValues = [opts.visibleText, match.matchedText, match.value]
        .filter((value) => value != null && value !== "")
        .map(comparableValue);
      if (request.urlValues.some((value) => comparedValues.includes(comparableValue(value)))) {
        addSignal("Request URL contains the matched value", 2);
      }

      return Object.assign({}, match, { score: Math.min(100, score), scoreSignals });
    });

    ranked.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.tier !== b.tier) return a.tier - b.tier;
      const aLength = String(a.value).length;
      const bLength = String(b.value).length;
      if (aLength !== bLength) return bLength - aLength;
      if (a.matchedText.length !== b.matchedText.length) return b.matchedText.length - a.matchedText.length;
      if (a.time !== b.time) return (b.time || 0) - (a.time || 0);
      return String(a.path || "").length - String(b.path || "").length;
    });
    return ranked;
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

  function createSearchIndex(captures) {
    const exact = new Map();
    const lower = new Map();
    const numeric = new Map();
    const words = new Map();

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

    let capture;
    for (capture of captures) {
      const index = capture.index || (capture.index = buildIndex(capture.json));
      addHits(exact, index.exact);
      addHits(lower, index.lower);
      addHits(numeric, index.numeric);
      addHits(words, index.words);
    }

    return { exact, lower, numeric, words };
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

    const found = new Map();

    const record = (hit, matchType, matchedText) => {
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
        operationName: hit.capture.operationName || null,
        path: hit.path,
        value: hit.value,
        valueType: hit.type,
        matchType,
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
      const exactHits = searchIndex.exact.get(candidate);
      if (exactHits) {
        for (const hit of exactHits) {
          if (record(hit, exactType, candidate)) recorded++;
        }
      }
      if (recorded === 0 && allowCase && searchIndex.lower) {
        const lowerCandidate = candidate.toLowerCase();
        if (lowerCandidate !== candidate) {
          const lowerHits = searchIndex.lower.get(lowerCandidate);
          if (lowerHits) {
            for (const hit of lowerHits) {
              if (record(hit, caseType, candidate)) recorded++;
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
    const partialCandidate = stripEdgePunctuation(text);
    if (partialCandidate.length >= 3 && partialCandidate.indexOf(" ") === -1 && searchIndex.words) {
      const wordHits = searchIndex.words.get(partialCandidate.toLowerCase());
      if (wordHits) {
        for (const hit of wordHits) record(hit, "substring", partialCandidate);
      }
    }

    // 5) Formatted numbers (currency, thousands separators): "$1,249.50" -> 1249.5.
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
      const hits = searchIndex.numeric.get(canonical);
      if (hits) {
        for (const hit of hits) record(hit, "numeric", raw);
      }
    }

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

  return {
    normalizeText,
    stripEdgePunctuation,
    flattenJson,
    buildIndex,
    createSearchIndex,
    findMatches,
    rankMatches,
    canonicalNumber
  };
});
