/*
 * Shadow-DOM stylesheet for the in-page UI (the STYLE constant). Part 3 of the isolated-world content script.
 * Loaded in manifest order with the other content parts; they share one
 * top-level scope. Do not load this file standalone.
 */
"use strict";
// ---------------------------------------------------------------------------
// Shadow DOM UI
// ---------------------------------------------------------------------------

const STYLE = `
:host {
--bg: #ffffff;
--fg: #0f172a;
--muted: #64748b;
--border: #e2e8f0;
--surface: #f8fafc;
--accent: #2563eb;
--ok: #059669;
--err: #dc2626;
--shadow: 0 16px 40px rgba(15, 23, 42, 0.2), 0 2px 6px rgba(15, 23, 42, 0.08);
--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
--sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}
@media (prefers-color-scheme: dark) {
:host {
  --bg: #0b1220;
  --fg: #e2e8f0;
  --muted: #94a3b8;
  --border: #1e293b;
  --surface: #111b2e;
  --accent: #60a5fa;
  --ok: #34d399;
  --err: #f87171;
  --shadow: 0 20px 50px rgba(0, 0, 0, 0.55), 0 2px 8px rgba(0, 0, 0, 0.35);
}
}
[hidden] { display: none !important; }
.layer, .banner, .drawer, .tooltip {
font-family: var(--sans);
font-size: 13px;
line-height: 1.45;
color: var(--fg);
text-align: left;
-webkit-font-smoothing: antialiased;
}
button { font: inherit; color: inherit; cursor: pointer; }
code, pre { font-family: var(--mono); }
.layer { position: fixed; inset: 0; pointer-events: none; z-index: 0; }
.mark {
position: fixed; top: 0; left: 0; display: none;
border: 1.5px solid var(--c); border-radius: 4px;
background: color-mix(in srgb, var(--c) 8%, transparent);
pointer-events: none;
}
.badge {
position: fixed; top: 0; left: 0; display: none;
transform: translateX(-100%); max-width: 150px; padding: 1px 6px;
border-radius: 999px; background: var(--c); color: #fff;
font: 600 10px/1.5 var(--sans); white-space: nowrap; overflow: hidden;
text-overflow: ellipsis; pointer-events: none;
box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28);
}
.hoverbox {
position: fixed; top: 0; left: 0; display: none;
border: 2px solid var(--c, var(--accent)); border-radius: 4px;
background: transparent; pointer-events: none;
}
.hoverbox.marked { background: color-mix(in srgb, var(--c) 10%, transparent); }
.tooltip {
position: fixed; top: 0; left: 0; display: none;
max-width: 340px; min-width: 210px; padding: 8px 10px;
background: var(--bg); border: 1px solid var(--border); border-radius: 10px;
box-shadow: var(--shadow); pointer-events: none;
}
.tt-head { display: flex; align-items: center; gap: 6px; }
.dot { width: 8px; height: 8px; border-radius: 999px; background: var(--c); flex: none; }
.tt-method, .method {
font: 700 10px/1.5 var(--mono); padding: 0 5px; border-radius: 4px;
background: var(--surface); border: 1px solid var(--border);
color: var(--muted); letter-spacing: .02em; flex: none;
}
.method-get { color: var(--accent); }
.method-post { color: var(--ok); }
.method-put, .method-patch { color: #b45309; }
.method-delete { color: var(--err); }
@media (prefers-color-scheme: dark) {
.method-put, .method-patch { color: #fbbf24; }
}
.tt-url {
flex: 1; min-width: 0; font: 12px/1.4 var(--mono); color: var(--fg);
white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.tt-status { font: 700 11px/1.5 var(--mono); flex: none; }
.tt-status.ok, .m-status.ok { color: var(--ok); }
.tt-status.err, .m-status.err { color: var(--err); }
.tt-path {
display: block; margin-top: 6px; font: 11px/1.45 var(--mono);
color: var(--accent); word-break: break-all;
}
.tt-value {
margin-top: 2px; font: 12px/1.45 var(--mono); color: var(--fg);
word-break: break-all;
}
.tt-matched-text { margin-top: 4px; color: var(--fg); font-size: 11px; word-break: break-word; }
.tt-match { margin-top: 5px; color: var(--accent); font-size: 11px; word-break: break-word; }
.tt-score { margin-top: 4px; color: var(--muted); font: 600 10px/1.4 var(--mono); }
.tt-hint { margin-top: 5px; font-size: 11px; color: var(--muted); }
.banner {
position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
display: flex; align-items: center; gap: 8px;
padding: 5px 6px 5px 12px; background: var(--bg);
border: 1px solid var(--border); border-radius: 999px;
box-shadow: var(--shadow); pointer-events: auto; white-space: nowrap; z-index: 4;
}
.banner-dot {
width: 8px; height: 8px; border-radius: 999px; background: var(--ok);
box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 22%, transparent);
animation: avm-pulse 1.6s ease-in-out infinite; flex: none;
}
.banner-grip {
flex: none; color: var(--muted); font-size: 15px; line-height: 1;
cursor: grab; user-select: none; touch-action: none;
}
.banner.dragging .banner-grip { cursor: grabbing; }
@keyframes avm-pulse { 50% { opacity: 0.4; } }
.banner-text { font-size: 12px; color: var(--fg); }
.banner-text-select {
border: 1px solid var(--border); background: var(--surface); padding: 3px 9px;
border-radius: 999px; font-size: 11px; font-weight: 600;
}
.banner-text-select[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.banner-text-select:hover, .banner-marks:hover { background: var(--border); }
.banner button:disabled { opacity: 0.55; cursor: default; }
.banner button { min-height: 26px; }
.banner-marks {
border: 1px solid var(--border); background: var(--surface); padding: 3px 9px;
border-radius: 999px; font-size: 11px; font-weight: 600;
}
.banner-marks[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.banner-stop {
border: 0; background: var(--surface); padding: 3px 9px; border-radius: 999px;
font-size: 11px; font-weight: 600; display: inline-flex; align-items: center; gap: 5px;
}
.banner-stop:hover { background: var(--border); }
.banner-stop kbd {
font: 600 10px/1 var(--mono); padding: 2px 4px; border-radius: 3px;
border: 1px solid var(--border); background: var(--bg); color: var(--muted);
}
.banner button:focus-visible, .d-close:focus-visible, .d-stop:focus-visible, .copy-btn:focus-visible {
outline: 2px solid var(--accent); outline-offset: 2px;
}
@media (max-width: 640px) {
.banner {
  left: 8px; right: 8px; bottom: 8px; transform: none;
  max-width: none; flex-wrap: wrap; justify-content: center;
  padding: 8px; border-radius: 14px; white-space: normal;
}
.banner-text { flex: 1 1 calc(100% - 32px); }
}
@media (prefers-reduced-motion: reduce) {
.banner-dot { animation: none; }
.drawer, .tooltip, .banner { animation: none; transition: none; }
}
.drawer {
position: fixed; top: 12px; right: 12px; width: 390px;
height: min(760px, calc(100vh - 24px));
min-width: min(280px, calc(100vw - 24px));
min-height: min(220px, calc(100vh - 16px));
max-width: calc(100vw - 24px); max-height: calc(100vh - 16px);
display: flex; flex-direction: column;
background: var(--bg); border: 1px solid var(--border); border-radius: 14px;
box-shadow: var(--shadow); pointer-events: auto; z-index: 3; overflow: hidden;
}
.d-header {
display: flex; align-items: center; justify-content: space-between;
padding: 11px 10px 11px 16px; border-bottom: 1px solid var(--border); flex: none;
}
.d-drag-handle {
display: flex; align-items: center; gap: 9px; flex: 1; min-width: 0;
cursor: grab; user-select: none; touch-action: none;
}
.drawer.dragging .d-drag-handle { cursor: grabbing; }
.d-drag-hint { color: var(--muted); font-size: 10px; white-space: nowrap; }
.d-logo {
width: 22px; height: 22px; border-radius: 7px; background: #2563eb; color: #fff;
display: inline-flex; align-items: center; justify-content: center;
font-size: 13px; font-weight: 700; flex: none;
}
.d-title { font-size: 13px; font-weight: 700; letter-spacing: .01em; }
.d-close {
width: 32px; height: 32px; border: 0; border-radius: 8px; background: transparent;
color: var(--muted); font-size: 18px; line-height: 1; touch-action: manipulation;
display: inline-flex; align-items: center; justify-content: center;
}
.d-close:hover { background: var(--surface); color: var(--fg); }
.d-resize-handle {
position: absolute; right: 2px; bottom: 2px; width: 18px; height: 18px;
padding: 0; border: 0; border-radius: 4px; background: transparent;
cursor: nwse-resize; touch-action: none; z-index: 4;
}
.d-resize-handle::after {
content: ""; position: absolute; right: 4px; bottom: 4px; width: 8px; height: 8px;
border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted);
}
.d-resize-handle:hover::after, .d-resize-handle:focus-visible::after { border-color: var(--accent); }
.drawer { animation: avm-in 140ms ease-out; }
.tooltip { animation: avm-in 120ms ease-out; }
@keyframes avm-in { from { opacity: 0.6; } to { opacity: 1; } }
.d-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px 16px; scrollbar-width: thin; }
.d-clicked {
padding: 10px 12px; background: var(--surface);
border: 1px solid var(--border); border-radius: 10px;
}
.d-label {
font-size: 10px; font-weight: 700; text-transform: uppercase;
letter-spacing: .08em; color: var(--muted);
}
.d-clicked-text { margin-top: 2px; font-size: 14px; font-weight: 600; word-break: break-word; }
.d-section { margin-top: 14px; }
.d-section-title {
font-size: 11px; font-weight: 700; text-transform: uppercase;
letter-spacing: .07em; color: var(--muted); margin-bottom: 8px;
}
.d-matches { display: flex; flex-direction: column; gap: 8px; }
.m-card {
border: 1px solid var(--border); border-left: 3px solid var(--c);
border-radius: 10px; padding: 10px 12px; background: var(--bg);
}
.m-card.is-top { box-shadow: 0 0 0 1px color-mix(in srgb, var(--c) 45%, transparent); }
.m-score-bar { height: 4px; margin-top: 4px; border-radius: 999px; background: var(--surface); border: 1px solid var(--border); overflow: hidden; }
.m-score-fill { display: block; height: 100%; border-radius: inherit; background: var(--accent); }
.m-head { display: flex; align-items: center; gap: 6px; }
.m-url {
flex: 1; min-width: 0; font: 12px/1.4 var(--mono);
white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.m-status { font: 700 11px/1.5 var(--mono); flex: none; }
.m-op { margin-top: 4px; font-size: 11px; color: var(--muted); }
.m-path-row { margin-top: 8px; }
.m-path {
display: block; font: 11.5px/1.5 var(--mono); color: var(--accent);
background: var(--surface); border: 1px solid var(--border);
border-radius: 6px; padding: 4px 7px; word-break: break-all;
}
.m-value {
margin-top: 6px; display: flex; gap: 6px; align-items: baseline;
font: 12px/1.45 var(--mono);
}
.m-eq { color: var(--muted); flex: none; }
.m-val { word-break: break-all; color: var(--fg); }
.m-meta { margin-top: 6px; font-size: 11px; color: var(--muted); word-break: break-word; }
.m-source-variants {
margin-top: 8px; padding: 7px 8px; background: var(--surface);
border: 1px solid var(--border); border-radius: 7px;
}
.m-source-variants summary { color: var(--muted); font-size: 10px; cursor: pointer; }
.m-source-variant-list { display: grid; gap: 3px; margin-top: 5px; }
.m-source-variant { font: 11px/1.45 var(--mono); color: var(--fg); word-break: break-word; }
.m-score { margin-top: 8px; display: flex; align-items: baseline; gap: 6px; }
.m-score-label { color: var(--muted); font-size: 10px; }
.m-score-value { margin-left: auto; color: var(--accent); font: 700 12px/1.4 var(--mono); }
.m-score-signals { margin-top: 3px; color: var(--muted); font-size: 10px; word-break: break-word; }
.m-candidate {
margin-bottom: 5px; font-size: 10px; font-weight: 700; color: var(--muted);
letter-spacing: .04em; text-transform: uppercase;
}
.m-match { margin-top: 8px; display: flex; align-items: flex-start; gap: 7px; }
.m-reason {
flex: none; padding: 2px 6px; border-radius: 999px;
background: color-mix(in srgb, var(--accent) 10%, transparent);
color: var(--accent); font-size: 10px; font-weight: 700;
}
.m-explanation { padding-top: 2px; color: var(--muted); font-size: 11px; }
.m-evidence {
display: grid; gap: 7px; margin-top: 8px; padding: 8px;
background: var(--surface); border: 1px solid var(--border); border-radius: 7px;
}
.m-evidence-item { display: grid; gap: 2px; min-width: 0; }
.m-field-label {
color: var(--muted); font-size: 9px; font-weight: 700;
letter-spacing: .06em; text-transform: uppercase;
}
.m-evidence-text { font: 11px/1.45 var(--mono); color: var(--fg); word-break: break-word; }
.m-record {
margin-top: 8px; padding: 8px;
background: var(--surface); border: 1px solid var(--border); border-radius: 7px;
}
.m-record-list { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 4px; }
.m-record-item { display: inline-flex; gap: 4px; min-width: 0; font: 11px/1.45 var(--mono); }
.m-record-key { color: var(--muted); }
.m-record-eq { color: var(--muted); }
.m-record-value { color: var(--fg); word-break: break-word; }
.tt-record { margin-top: 4px; color: var(--muted); font-size: 10px; line-height: 1.4; word-break: break-word; }
.d-rank-hint { margin: -4px 0 8px; color: var(--muted); font-size: 11px; }
.bulk-mock-controls {
display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
max-width: 100%; margin: 8px 0 12px;
}
.bulk-mock-controls .copy-btn { max-width: 100%; white-space: normal; text-align: left; }
.bulk-mock-btn, .bulk-mock-reload { border-color: var(--accent); color: var(--accent); }
.bulk-mock-result {
width: 100%; margin: 0; padding: 7px 9px; border: 1px solid var(--border);
border-radius: 6px; background: var(--surface); color: var(--muted);
font-size: 11px; line-height: 1.45; overflow-wrap: anywhere;
}
.copy-btn:disabled { opacity: .55; cursor: default; }
.m-actions { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px; }
.copy-btn {
border: 1px solid var(--border); background: var(--surface); border-radius: 6px;
padding: 5px 10px; min-height: 28px; font-size: 11px; font-weight: 600; color: var(--fg);
}
.copy-btn.copy-failed { color: var(--err); border-color: var(--err); }
.m-resp summary:focus-visible, .m-source-variants summary:focus-visible, .d-resize-handle:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.copy-btn:hover { border-color: var(--accent); color: var(--accent); }
.copy-btn.copied { color: var(--ok); border-color: var(--ok); }
.mock-custom-input {
flex: 1 1 170px; min-width: 0; min-height: 28px; padding: 5px 8px;
border: 1px solid var(--border); border-radius: 6px;
background: var(--bg); color: var(--fg); font: 11px/1.4 var(--mono);
}
.mock-custom-input::placeholder { color: var(--muted); font-family: var(--sans); }
.mock-custom-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.mock-custom-input[aria-invalid="true"] { border-color: var(--err); }
.mock-custom-input:disabled { opacity: .55; }
.mock-custom-error { flex: 1 1 100%; color: var(--err); font-size: 11px; }
.m-resp { margin-top: 8px; }
.m-resp summary {
font-size: 11px; font-weight: 600; color: var(--muted);
cursor: pointer; user-select: none;
}
.m-resp summary:hover { color: var(--accent); }
.m-json {
margin: 6px 0 0; padding: 8px; max-height: 220px; overflow: auto;
background: var(--surface); border: 1px solid var(--border); border-radius: 6px;
font: 10.5px/1.5 var(--mono); white-space: pre; color: var(--fg);
}
.d-empty {
margin-top: 14px; padding: 14px; border: 1px dashed var(--border);
border-radius: 10px; background: var(--surface);
}
.d-empty-title { font-weight: 600; font-size: 13px; }
.d-empty-hint { margin-top: 4px; font-size: 12px; color: var(--muted); }
.d-foot {
display: flex; align-items: center; justify-content: space-between; gap: 8px;
padding: 10px 30px 10px 16px; border-top: 1px solid var(--border); flex: none;
}
.d-stop {
border: 0; border-radius: 8px; padding: 6px 12px;
background: #2563eb; color: #fff; font-size: 12px; font-weight: 600;
}
.d-stop:hover { filter: brightness(1.08); }
.d-foot-hint {
font: 600 10px/1.5 var(--mono); color: var(--muted);
border: 1px solid var(--border); border-radius: 4px; padding: 1px 5px;
}
`;

