# Newtype Web MV3 adapter (Refs #374)

A generic Chrome Manifest V3 extension skeleton for the first Newtype macro
adapter: Web capture, DOM structure extraction, LivingNode bridging and
generation-guarded text injection. It is not a scenario-specific feature; it
feeds the existing four-primitive control plane (`observe` / `paint` / `act` /
`recall`) with ordinary `substrate: 'dom'` nodes.

## Files

| file | purpose |
| --- | --- |
| `manifest.json` | MV3 manifest, http(s)-only matches, least-privilege permissions |
| `content-loader.js` | classic content script; dynamically imports the ES module |
| `content.js` | DOM walk / structure capture, MutationObserver + IntersectionObserver, delta stream, applyText, synchronous stale-overlay cleanup listeners |
| `stale-cleanup.js` | compiled browser mirror of `runtime/src/web-mv3/stale-cleanup.ts`: instant scroll/blur/visibility/resize/context-switch overlay cleanup |
| `service-worker.js` | MV3 module service worker: hello, per-tab epoch validation, optional loopback WebSocket bridge, command routing |
| `package.json` | `type: module` marker so Node tests can import the extensions modules |

TypeScript runtime-side contract: `runtime/src/web-mv3/` (exported as
`@newtype/runtime/web-mv3`).

## Build the unpacked package

From the repo root (pure Node; no Cargo):

```powershell
npm run build
npm run web-mv3:build
```

`runtime/scripts/build-web-mv3-extension.mjs` validates `manifest.json` with
`runtime/src/web-mv3/manifest.ts`, copies the extension assets and writes the
validated manifest to `runtime/dist/web-mv3-extension/`. Load that output
directory (not the source directory) as the unpacked extension. The build
fails if any manifest-referenced file is missing.

## Load unpacked (manual smoke)

1. `chrome://extensions` (or `edge://extensions`) -> enable Developer mode ->
   "Load unpacked" -> select `runtime/dist/web-mv3-extension`.
2. Open any http(s) page. The content script extracts visible text blocks and
   sends a `snapshot` to the service worker; mutation, scroll and resize
   produce `delta` epochs.
3. Optional: set `newtypeWebMv3BridgeUrl` in `chrome.storage.local` to a
   loopback WebSocket endpoint (the worker refuses non-loopback URLs). Frames
   carry the same `WebPageSnapshot` / `WebSnapshotDelta` payloads the runtime
   `WebMv3Bridge.ingest()` validates.

The runtime-side loopback listener is a seam, not part of this adapter PR: feed
its JSON frames into `WebMv3Bridge`. The worker never needs a real Win32 HWND;
the host supplies `WebNodeProjectionLayout` (hwnd + Client Area geometry).

## Automated real-browser E2E

```powershell
# after npm run build && npm run web-mv3:build
node runtime/scripts/web-mv3-e2e-smoke.mjs
```

This starts a local fixture HTTP page and a loopback WebSocket bridge, launches
**headless Edge** (`--headless=new`) with a fresh temporary `--user-data-dir`,
loads the built unpacked extension, configures `newtypeWebMv3BridgeUrl` via the
service worker's `chrome.storage.local`, then verifies: content hello -> real
DOM block extraction -> snapshot -> `WebMv3Bridge.ingest()` projection ->
generation-guarded `applyText` -> commandResult -> delta -> actual page DOM
value. It also asserts the password block text is empty at capture. The browser
process tree and temporary profile are torn down by the script.

`npm run web-mv3:circle-e2e` also verifies instant stale-overlay cleanup on
the built extension: three marked overlays are removed synchronously during
a real window scroll (event-to-removal under 16 ms) and by `blur`,
`visibilitychange`, `resize`, `popstate` and URL context switches, leaving
zero residual overlay nodes. Marked overlays use `data-newtype-web-mv3-overlay`;
`extensions/web-mv3/stale-cleanup.js` is a compiled mirror of
`runtime/src/web-mv3/stale-cleanup.ts` and a unit test compares both copies.

In this Windows environment Edge 159 loaded the extension via
`--load-extension`; branded Chrome 159 did not expose our service worker target
with the same CLI flag in a probe (use Edge or Chrome for Testing). The script
also supports `--browser <path>`, `--extension <dir>`, `--timeout-ms <n>` and
`--keep-temp` for diagnosis.

`content-loader.js` marks `__newtypeWebMv3LoaderStarted` before importing the
content module; `content.js` must not auto-start a second runtime when that flag
is set (the loader calls `bootWebMv3ContentScript()` itself). Without the guard
two runtimes with different `documentKey`s capture the same page and delta
messages are rejected as `WEB_MV3_DOCUMENT_MISMATCH`.

## Wire contract (runtime/src/web-mv3/protocol.ts)

- `WebPageSnapshot`: `kind:'snapshot'`, protocol `newtype.web-mv3`, version 1,
  `tabId`, `documentKey`, `url`, `title`, `epoch`, `viewport`, `scrollX`,
  `scrollY`, optional `focusedRef`, `blocks[]`.
- `WebBlock`: `ref`, CSS `selector`, `tagName`, `role?`, `text`, viewport-CSS
  `rect`, `visible`, `editable?`, `password?`, `code?`, `heading?`, `href?`,
  `lang?`, `fontPx?`.
- `WebSnapshotDelta`: strictly newer `epoch`, same `tabId`/`documentKey`;
  `added` / `updated` / `removed` / `replaceAll`, plus optional scroll,
  viewport, title, focusedRef (null clears). A URL change without replaceAll is
  rejected (`WEB_MV3_DOCUMENT_CHANGED`); stale epochs throw
  `WEB_MV3_STALE_EPOCH` and never mutate the previous snapshot.
- `applyText` command: target `nodeId` + `epoch` (same optimistic guard as
  `NodeTargetRef`), `ref`, `selector`, `expectedText`, `text`; the content
  script re-validates documentKey, epoch, ref, editability and expected text
  before writing `textContent` / `.value`, then emits a fresh delta.
- `applyTextResult`: requestId + ok + optional structured error code.

## LivingNode projection

`webSnapshotToLivingNodeWires(snapshot, layout)` emits validated
`LivingNodeWire` records with all seven fields:

- `nodeId` = `dom:<documentKey>:<ref>` (stable across epochs within a document);
- `epoch` = snapshot content generation;
- `substrate` = `'dom'`;
- `normRect` = clipped capsule projected into the browser Client Area [0,1];
- `anchor` = { hwnd, client viewport rect, coordinateSpace:'clientPixels', documentKey };
- `writable` = `native` only for editable, non-password blocks; otherwise
  `overlay`; passwords are `readonly`;
- `pinnedSpans` = W3C TextQuoteSelector + TextPositionSelector (+ normFallback),
  compatible with existing `reanchorPinnedSpans()`;
- `tier` = focused 0, visible 1, retained off-screen 2.

Units: DOMRect and the layout fields are CSS pixels in the same space; normRect
is a ratio so it is DPR-independent. The runtime's `paint` layer converts to
physical pixels with the existing `normRectToPhysicalRect` round-at-edges rule.
`SceneCandidate.box` is the clipped viewport CSS box (a host can offset it by
`viewportOffsetX/Y`).

## Security / boundary

- Content script runs in the isolated world; page text is untrusted and is
  only written via `textContent` / form `.value` (never innerHTML/eval).
- Password block text is cleared at capture time; password targets are refused
  by both the projection (`writable:'readonly'`) and content script.
- Manifest validator rejects MV2 fields, remote paths, `<all_urls>`, file://
  or chrome:// matches, and non-allowlisted permissions.
- No new MCP primitives: the top-level tool surface remains exactly four.
- `all_frames: false` for the skeleton; a future cross-frame variant must put
  frameId into documentKey to keep nodeIds unique.
