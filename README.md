# API Value Mapper

A Chrome/Edge (Manifest V3) extension for testers: activate **Select mode**, hover a page value to preview its API match, then click to see **which response and JSON path produced it**.

Select mode checks the word or number under the pointer and draws a tight preview around a match. Click to open its candidates. For phrases that need manual selection, use **Select text** in the inspect banner and drag over the text; the page still cannot activate. The in-page drawer can be moved and resized, and the Select toolbar can be moved. The hover tooltip and target rectangle stay anchored to the hovered value. Chrome/Edge controls the toolbar popup, so extension code cannot move or resize it.

## Features

- Captures JSON responses from `fetch` and `XMLHttpRequest` (including GraphQL `operationName` from the request body).
- Matches page text and input values against every leaf value of every captured response:
  - exact strings and numbers (`Maya Chen`, `ORD-1042`)
  - case-insensitive fallback (`active` → `Active`)
  - multi-word fragments inside labels (`Hello Maya Chen!` → `Maya Chen`)
  - formatted numbers (`$1,249.50` → `1249.5` / `"129.99"`)
- Hover preview in an isolated Shadow DOM: a rectangle appears around the hovered word or number token only when it has a match; the tooltip shows the matched page text, API value, request, JSON path, match type, and score.
- Optional **Auto marks** draws all detected matches across the page and tracks later DOM changes. It is off by default; the banner toggle turns the page-wide scan on or off.
- Match details explain exact, case-insensitive, partial-text, and formatted-number matches, and show matched page text beside the API value. Each candidate shows same-record sibling fields (like `id`/`name`/`status`) when available. The 1–100 heuristic score is explainable; by default (ranker v2) match type, context signals, and value rarity across captures combine into one clamped score, so a strongly contextual formatted number can outrank a common exact duplicate, while same-record and response-field evidence still outweigh weaker origin/route signals. Set `sessionStorage.avm:ranker = "1"` (or call `window.__avmDebug.setRankerVersion(1)` in the content script) to fall back to the legacy non-overlapping score bands. This score ranks candidates; it is not a probability.
- When several responses or paths match, candidates are ranked strongest-first with score signals, same-record context, and evidence side by side. Repeated observations of one request identity update its latest response snapshot and observation count instead of indexing the same request repeatedly. The drawer groups current snapshots with the same method, full URL, and JSON path; it shows observed-response counts and current value variants. Ambiguous same-value matches across sources are called out. Sensitive and tracking query parameters are ignored for scoring; cross-origin responses are not automatically treated as unrelated. Concurrent calls use the response from the most recently started request as the current snapshot, even if an older request finishes later.
- **Select mode** is the default: hover to preview a match and click to open details. Use **Select text** for drag-selected phrases and **Auto marks** for page-wide highlights. The full-page scan runs only while Auto marks is on; page click actions remain blocked. `Esc` or **Stop** exits inspect mode.
- Popup lists the latest snapshot per request identity with status/time/value counts and repeat counts, toggles inspect mode, and clears captures. Nested **Capture domains & URLs** checkboxes filter API hostnames and URL paths before responses are stored or indexed. URL checkboxes group query-string variants by pathname; new paths are included by default. Domain rows expand/collapse their URL lists; the adjacent checkbox toggles capture for all URLs beneath a host and shows a mixed state when paths are excluded. Filter selections persist locally, and deselected snapshots are removed across open tabs. **All domains & URLs** restores unrestricted capture. Toolbar badge shows the number of retained response observations in the tab.
- **Scoped 1-of-1 disambiguation** (off by default, never modifies the whole app):
  - **Pin this source** on any candidate forces that UI value to resolve only to the chosen response/path (`Pinned source · 1 of 1`), immediately, with no response or DOM changes. **Unpin** restores all heuristic candidates.
  - **Mock this value** creates a surgical rule for one response URL + JSON path + original value; only matching leaves in future responses get a unique, type-preserving token (`U001-Maya Chen`, `10921` or `10921.01`); numeric tokens skip known captured values. Optionally type your own replacement in the candidate's **Custom mock value** box before clicking **Mock this value** (pressing Enter also works): a non-empty value is used verbatim as the token instead of the auto-generated one, while leaving the box empty keeps the default token. Custom values must match the original field's type (whole numbers stay whole), differ from the original, and — for numbers — not already exist in captured responses, so the match stays 1-of-1. **Mock all listed candidates** adds rules for eligible candidates shown for the selected value, skips unsupported, protected, or already-mocked candidates, then offers a reload button. Reload or refresh data to apply rules to already-rendered values. Identifier-like keys (`id`, `requestId`, `token`, `sku`, `url`, …) are protected by default to avoid breaking follow-up requests.
  - Pins and rules persist per tab in `sessionStorage` across reloads and can be cleared from the popup or the inspect banner.
- Demo **Stress test** button fires 120 overlapping `/api/stress` calls with shared owners, statuses and amounts to reproduce duplicate-value ambiguity.
- Everything stays local to the page; no data leaves the browser.

## Quick start

1. Load the extension: open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and pick the `extension/` folder.
2. Start the demo app:

   ```bash
   npm run demo
   # → http://127.0.0.1:4173
   ```

3. Open the demo, click the extension icon, and turn on **Inspect this page**.
4. Hover `$1,249.50` in the Orders table. The rectangle and tooltip preview the matched token and its API source.

   ![Select mode previewing the total and its API path](docs/images/select-mode-hover.png)

5. Click the hovered value to open the ranked candidate drawer.

   ![Ranked API candidates with paths, scores, and matched text](docs/images/candidate-details.png)

   Drag the **Drag to move** title bar to reposition the drawer. Use its bottom-right corner grip or focus that grip and press arrow keys to resize; the drawer stays within the viewport. Drag the `⋮` grip on the Select toolbar to move those controls.

   The drawer shows:

   ```
   GET /api/orders?status=all   200
   data.orders[0].total
   = 1249.5
   matched "1,249.50" · formatted number match
   ```

**Optional workflows:** click **Select text** in the inspect banner and drag over a phrase when you need more control, or turn on **Auto marks** to highlight matches across the page.

![Select text fallback showing a manually selected phrase](docs/images/select-text-fallback.png)

![Auto marks highlighting all matching values](docs/images/auto-marks.png)

The demo exercises five data sources: `fetch` JSON, filtered `fetch` via query string, GraphQL `POST` (`ProductDetails`), `XMLHttpRequest` with `responseType = "json"`, and `XMLHttpRequest` with a text response.

## How matching works

1. `extension/src/injected.js` runs in the page's main world at `document_start` and wraps `fetch` / `XMLHttpRequest` (responses are cloned/observed; page behavior is unchanged unless a scoped mock rule matches that response URL and leaf). JSON bodies up to 600 KB are posted to the isolated content script via `window.postMessage`.
   With a scoped mock rule, `extension/src/mock.js` transforms only the matching leaf in the MAIN world before the page reads it, using a rule-specific token; original values are sent alongside the capture as `mockMap` for provenance. Rule creation stays in the MAIN world (via `postMessage`); `extension/src/content-capture.js` persists the rule list; the content-script UI parts show pin/mock controls.
2. `extension/src/content-capture.js` stores up to 150 latest snapshots per document. Repeated calls with a complete matching method, full URL, and request-body identity replace the snapshot and increment its response count; each current snapshot is indexed once with `extension/src/matcher.js` (`data.orders[2].customer.name` style paths). Request bodies that cannot be identified safely remain separate. The popup's persisted domain allowlist and URL-path exclusions are applied before capture storage and indexing; unchecked domains and paths' current snapshots are removed. URL filters use the hostname plus pathname, so query-string variants share a filter.
3. Select mode extracts the word or currency/number token under the pointer; **Select text** searches a manually dragged phrase. **Auto marks** optionally scans visible text and input values (up to 12,000 text nodes, 900 candidates, and 250 marks), tracks text/visibility changes, and rescans fields on input/change while enabled. All modes use the same local matcher and 1–100 heuristic score. By default match ordering combines match type (exact → case-insensitive → fragment → formatted number as a base weight, not a hard wall) with page-origin, UI-label/JSON-path, route, non-sensitive query context, same-record fields in nearby UI context, and a rarity penalty for values repeated across many captures. Legacy ordering (match type first, then the same context signals inside non-overlapping bands) is available via the ranker fallback above. Lookups run over per-capture index segments with a bounded number of hits examined per query phase, so replacing or evicting one response never rebuilds the whole index; Auto marks rescans only mutated subtrees in time slices, and repeated responses are deduplicated by a response-text hash. Local counters (ingests, parse/index time, queries, hits examined, scans) are exposed as `window.__avmDebug.metrics` in the content script. The score is a ranking aid, not a probability.
4. `extension/src/background.js` only maintains the toolbar badge; the popup talks to the active tab's content script directly.

## Limitations

- JSON only. HTML, plain text, XML, binary, NDJSON and SSE responses are ignored, as are JSON bodies larger than 600 KB.
- Privacy/trust model: captures and full URLs (with sensitive/tracking query values blanked at capture time) are held in memory in the content script, but pin/mock rules persist in per-tab `sessionStorage`, which page scripts on that origin can read. The MAIN-world/isolated-world bridge uses `postMessage`; page scripts can forge those messages, so rule/capture payloads are strictly validated and capped, but a hostile page can still poison its own index. Treat results on untrusted pages as hints, and avoid pinning/mock values that are secrets.
- Top frame only (`all_frames: false`): responses and values inside iframes are not captured or mapped, and clicks inside an iframe reach the page normally while inspecting. Request bodies are only read when passed as strings, so `fetch(new Request(..., { body }))` won't expose a GraphQL operation name.
- Values must appear literally (or as a formatted number) in the JSON. Derived strings (`3 days ago`, converted currencies, masked card numbers) won't match and therefore get no hover preview.
- Identical values from different request identities or JSON paths produce multiple candidates. Repeated responses with the same complete request identity replace the searchable snapshot, so older values from that identity no longer match. The drawer orders current candidates by heuristic score and shows same-record sibling fields; **Pin this source** gives an immediate 1-of-1 match with no data changes, or **Mock this value** tags one leaf in future responses (requires reload). Ambiguous same-value matches are labeled in the drawer.
- Latest snapshots live in the page's content script, so a full reload resets them. Repeated requests with the same captured method, full URL, and complete request body replace older JSON values; request headers are not part of that identity. A value still visible in stale page content may no longer match. Request bodies that are unavailable or exceed the capture limit are not coalesced. Tabs opened before installing/reloading the extension need a reload before the popup can attach.
- Select mode blocks page mouse actions and `Esc` so clicks cannot activate the page underneath. It evaluates only the hovered element, so large pages do not need a full-page scan. Disable Select mode to interact normally.
- The fetch/XHR wrappers pass requests through unchanged and never bypass a page's Content Security Policy. If a page's own request violates its `connect-src`, the browser's blocked-request error can show `apiValueMapperFetch` in the stack because the pass-through wrapper is on the call path; the same request fails with the extension disabled.
- Scoped mock rules change the live response data for the selected leaf only (strings get `U001-` style prefixes; numbers use distinctive sentinels starting at 10921 (or 10921.01 for fractional values), skip known captured values, and preserve integer/number type). Booleans, `null` and capped/large leaves cannot be tagged, and identifier-like keys are refused by default. Enable only in test environments where altered values and derived totals/calculations are acceptable; rules affect responses fetched after creation (reload or refresh to re-tag existing values).

## Tests

No npm dependencies; Node 22+ (uses global `fetch` and `WebSocket`).

```bash
npm run check      # syntax-check every extension/demo/test script
npm test           # matcher + scoped-rule unit tests (paths, matching tiers, disambiguation, mocking)
npm run test:e2e   # demo server + real browser with the extension loaded, driven over CDP
node test/stress.mjs  # 120 calls: baseline 0/6 1-of-1, pin 1/1, one rule 1/1 with 1 tagged leaf
npm run bench        # synthetic matcher benchmark: index build + bounded queries at scale
```

test:e2e verifies fetch/XHR/GraphQL capture, partial word and slash-delimited price hover, tight token rectangles, auto-mark on/off, text/visibility rescans, input/textarea/select values, drag-selected text, moving and resizing the details drawer, moving the Select toolbar, click-through to ranked candidates, unmatched-hover behavior, click blocking, popup guidance, `Esc` exit, post-inspect page interaction + new capture, badge count, popup capture controls and domain/URL-path filtering (including query variants), rejected-fetch forwarding, candidate pinning (1 of 1, no data changes), and one surgical mock rule with original provenance + identifier guard. Screenshots are written to `test/artifacts/`.

Branded Chrome 137+ ignores the `--load-extension` command-line flag used by the E2E harness. The script prefers Edge/Chromium, or point it at Chrome for Testing / Chromium:

```bash
CHROME_PATH="/path/to/chrome-for-testing" npm run test:e2e
```

## Project layout

```
extension/
  manifest.json      MV3 manifest (MAIN-world interceptor + isolated content script, popup, badge worker)
  src/
    injected.js      MAIN-world fetch/XHR wrappers + opt-in response mocking (page context)
    mock.js          pure type-preserving unique-value transform (shared across worlds and Node)
    matcher.js       JSON flattening, value index, matching/ranking (shared with unit tests)
    content.js       lifecycle bootstrap, popup messaging (final content-script part)
    content-capture.js  capture storage/indexing, capture filters, mock/pin session state
    content-helpers.js  shared UI state references and small formatting/element helpers
    content-style.js    Shadow-DOM stylesheet for the in-page UI
    content-scan.js     Shadow-DOM UI construction, Auto marks scanning, mutation observer
    content-inspect.js  hover/click inspection and match computation
    content-drawer.js   details drawer rendering and drag/resize
    background.js    toolbar badge
    popup.html/.css/.js  capture list, inspect toggle, clear
  icons/             generated PNG icons
demo/
  server.mjs         zero-dependency mock API + static server (includes /api/stress)
  index.html/.css/.js  dashboard demo exercising fetch, XHR, GraphQL
test/
  matcher.test.mjs   node:test unit tests (includes mock transform)
  redesign.test.mjs  node:test unit tests for segmented index, bounds, ranker v2
  check.mjs          syntax check for all extension/demo/test scripts (npm run check)
  bench.mjs          synthetic matcher benchmark (npm run bench)
  stress.mjs         optional 120-call duplicate-value diagnostic (AVM_MOCK=1 for mock run)
  e2e.mjs            CDP end-to-end test
```
