# Newtype L1 WebView2 Host Protocol

Version: 1
Audience: `native/win-layer1` daemon maintainers and agent/runtime authors
Implementation: `native/win-layer1/assets/l1-host/index.html` + `host.js` + `host.css` (static, offline, no build step)

## 1. Transport

The daemon hosts this page through `ICoreWebView2CompositionController` inside the overlay DComp visual tree. Messages travel over `window.chrome.webview`:

- daemon → page (control / small JSON `<= 32 KiB`): `PostWebMessageAsJson`, received through `chrome.webview.addEventListener('message', ...)`;
- daemon → page (large UTF-8 JSON `> 32 KiB`, `L1_SHARED_BUFFER_THRESHOLD = 32768`): `ICoreWebView2Environment12::CreateSharedBuffer` + `ICoreWebView2_17::PostSharedBufferToScript` (`COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY`) with `additionalData: { "newtypeL1SharedBuffer": 1, "byteLength": <n> }`. The page listens on `sharedbufferreceived`, validates `byteLength`, UTF-8 decodes the payload into the normal `handleMessage` pipeline, and calls `chrome.webview.releaseBuffer(buffer)` in a `finally` block (while the daemon promptly calls `ICoreWebView2SharedBuffer::Close()`);
- page → daemon: `chrome.webview.postMessage(object)`.

All JSON keys are camelCase. `protocolVersion` is `1` on page-originated messages. The page never requires network access; KaTeX, Mermaid, DOMPurify, Idiomorph, perfect-freehand, and KaTeX fonts are vendored under `vendor/`.

## 2. Readiness gate (required)

As soon as `host.js` has installed its `message` and `sharedbufferreceived` listeners (and imported the UI catalog + freehand stroke modules), the page posts:

```json
{
  "kind": "host_ready",
  "protocolVersion": 1,
  "capabilities": [
    "quiz_card", "chart", "table", "figure", "math", "mermaid", "html_fragment",
    "live_surface", "calibration_target", "inline_mask_text", "metric_strip",
    "step_walkthrough", "comparison_pair", "key_value_grid", "anchored_note",
    "shared_buffer", "spatial_edit", "spatial_ink_freehand"
  ],
  "coordinateSpace": "physicalScreenPixels",
  "tsMs": 1760000000000
}
```

This message is mandatory. The daemon has a page-ready gate: before receiving `kind:"host_ready"` it must queue render/lifecycle messages; after receiving it the daemon flushes the queue. If the page did not send this message, the first paint batch would be silently lost.

## 3. Daemon → page messages

### 3.1 Render

Canonical envelope:

```json
{
  "kind": "render",
  "component": {
    "op": "upsert",
    "id": "pdf-derivatives-quiz",
    "rect": { "x": 960, "y": 280, "width": 520, "height": 300 },
    "kind": "quiz",
    "content": "",
    "quizDeck": {
      "currentIndex": 0,
      "questions": [
        {
          "question": "Which derivative rule applies to $x^2\\sin x$?",
          "options": [
            { "id": "product", "label": "Product rule" },
            { "id": "chain", "label": "Chain rule" }
          ],
          "multiSelect": false,
          "instantFeedback": false
        }
      ]
    }
  }
}
```

`component` is the whole `layer1.paint` operation object, not a stripped host-specific projection. It may contain any paint fields (`op`, `id`, `streamId`, `rect`, `kind`, `content`, `contentDelta`, `zIndex`, `anchor`, `style`, `diagram`, `quiz`, `quizDeck`, `chart`, `table`, `figure`, `liveSurface`, `surfaceMode`, `opacity`, `leaderTo`, `ttlMs`). The same field set is accepted on `upsert`, `begin`, `delta`, and `ready`; absent optional fields are omitted on the wire. For compatibility the page also accepts flat physical geometry aliases `x/y/w/h`; the canonical paint shape remains `rect:{x,y,width,height}`.

Streaming operations are part of the same contract:

- `begin` creates/replaces the component keyed by `streamId`;
- `delta` merges defined fields into the existing stream component and appends `contentDelta` / `diagram.contentDelta`;
- `ready` merges final fields and marks the stream complete visually (the DOM identity remains stable);
- repeated `upsert` replaces the logical component keyed by `id` while preserving local interaction state where possible.

The host loads vendored **Idiomorph 0.9.0** (`vendor/idiomorph.min.js`, 0BSD, zero dependencies) before `host.js`. All three streaming operations (`begin`, `delta`, `ready`) mark a stream update, and after the initial skeleton → first body frame has settled, every body-to-body token delta morphs the existing section in place instead of replacing the block:

```js
Idiomorph.morph(existingSection, nextSection, {
  morphStyle: 'outerHTML',
  restoreFocus: true,
  ignoreActiveValue: true,
});
```

This reuses the host section, content root and text leaf nodes while only updating changed attributes/text, so cursor/focus and scroll layout do not flicker. The first skeleton → body transition and lifecycle-bound interactive renderers (buttons, inputs, charts, tables, live surfaces, KaTeX/Mermaid/SVG, catalog widgets) retain the existing remount path because their listeners/observers are bound per fresh node; the morph path is guarded with `typeof Idiomorph !== 'undefined'` for legacy partial-host VM harnesses. Skeleton/status CSS and the reduced-motion/forced-colors/APCA fail-open mutations are unchanged.

#### Opt-in auto placement (`placement: "auto"`)

`newtype.paint` upsert/begin may omit `rect` and set `placement:"auto"` with positive `width`/`height` (if present, the old `rect` is only a preference anchor). The runtime uses the same free-margin/whitespace hints as observe (optionally surfaced via `observe {viewMode:"full", includePlacementHints:true}`) to avoid occupied window/content rects and active overlays, with a corner fallback. Explicit `rect` operations are unchanged. All placement happens locally before dispatch.

#### Streaming KaTeX math block (`diagram.format: "katex"`)

A standalone math block starts with `kind:"diagram"` and `diagram:{format:"katex", content:""}`. Send TeX source increments as `delta` / `ready` frames with `diagram:{contentDelta:"…"}`; the producer may omit the repeated `diagram.format` on those frames and the daemon/runtime overlay merges it from `begin`. The host accumulates the source and incrementally re-typesets it with the vendored offline KaTeX 0.16.47 renderer while keeping the component root and math wrapper identity stable; a final `ready` merges any last `contentDelta` and leaves the completed block rendered. Invalid partial TeX fails closed to bounded source text until the next delta makes it valid.

### 3.2 Synthetic key notification (daemon → page, issue #84)

When the user presses Escape while the cursor is over a reported hit region, the
daemon forwards it as JSON (the physical event is never swallowed and daemon
preemption bookkeeping skips it):

```json
{ "kind": "key", "key": "escape" }
```

Intended page behavior: dismiss transient UI inside the hovered component
(hints, popups, expanded panes). No other key kinds are forwarded today.

### 3.3 Layout sync (daemon → page, issue #83)

The daemon re-resolves anchored patch geometry on every repaint (host window
move/resize, document scroll) and pushes diffs:

```json
{
  "kind": "layout_sync",
  "patches": [
    {
      "id": "pdf-derivatives-quiz",
      "x": 960,
      "y": 280,
      "width": 520,
      "height": 300,
      "hostBgRgb": [32, 34, 40],
      "hostPolarity": "dark"
    }
  ]
}
```

- `x/y/width/height` are physical screen pixels in **page space** — virtual-screen
  origin already subtracted by the daemon, so multi-monitor negative origins need
  no correction on the page.
- The message fires only when the rect set actually changed; a scroll generates
  one per paint refresh.
- The page MUST reposition the matching component DOM by `id` — `transform:
  translate3d(...)` on the component root is the intended mechanism (cheap, no
  relayout of the component internals). Ids absent from `patches` mean the
  component's rect resolved to empty (e.g. host scrolled fully out of view);
  treat as position-away/hidden until the next sync, never remove the DOM.
- Initial position comes from the `component.rect` on render; layout_sync
  supersedes it on arrival.
- After a `component_moved` drag drop the daemon writes the shifted anchor/rect first,
  and the same refresh pushes the resulting `layout_sync` rect (section 4.3). The page
  keeps its optimistic DOM position until that sync arrives and must not apply the
  local drag delta a second time.
- `hostBgRgb` / `hostPolarity` are optional per-patch fields (upgrade B): the
  daemon samples the WGC frame under each component and reports the average
  ambient colour plus a `dark`/`light` polarity. Absent when no capture frame
  exists yet — the page must keep working without them and may ignore them until
  its theme adaptation lands.

### 3.4 Lifecycle (required)

The daemon forwards paint lifecycle operations as control envelopes rather than render envelopes:

```json
{ "kind": "lifecycle", "op": "remove", "id": "pdf-derivatives-quiz", "streamId": null }
```

```json
{ "kind": "lifecycle", "op": "clear_all", "id": null, "streamId": null }
```

```json
{ "kind": "lifecycle", "op": "cancel", "id": null, "streamId": "stream-42" }
```

Required page behavior:

- `remove`: remove the component with `id` from the live DOM and component registry;
- `cancel` (and tolerant alias `cancelled`): remove the component with `streamId`;
- `clear_all`: remove every component DOM node and clear component/interaction registries.

Without this behavior removed patches remain as ghost DOM even after the native overlay patch is gone. The MCP paint stream terminal operation is spelled `cancelled` in `runtime/src/mcp-transport.ts`; if the daemon contract emits `cancel`, the daemon bridge must normalize that spelling before posting the lifecycle envelope. The host accepts both spellings and additionally treats lifecycle-shaped operations embedded in a render envelope defensively.

### 3.5 Theme

Host-surface adaptation may be sent either as a global message or embedded in a component:

```json
{
  "kind": "theme",
  "theme": {
    "hostBgRgb": [246, 241, 231],
    "hostPolarity": "light",
    "accentRgb": [20, 110, 180],
    "fontScale": 1
  }
}
```

CSS variable contract:

- `--host-bg-rgb`: comma-separated RGB triplet, for example `246, 241, 231`; because the triplet is comma-separated it must be consumed as `rgba(var(--host-bg-rgb), alpha)`, not the space/slash modern `rgb()` form;
- `--host-polarity`: `light` or `dark`; mirrored to `document.documentElement.dataset.polarity` or the owning component's `data-polarity` for CSS selectors;
- `--l1-accent-rgb`: accent RGB triplet derived from `style.accentRgb` or the theme message;
- `--l1-ink-rgb`: text/ink triplet normally selected from polarity, overridden only when `style.textRgb` is explicitly supplied;
- `--l1-font-scale`: numeric scale clamped to `0.75..1.5`.

`html` and `body` are always transparent. `style.backgroundRgb` from the existing `OverlayStyle` paint contract is treated as host background input, not as an opaque card fill. If polarity is absent it is inferred from background luminance. Component-level `style` values are scoped to that component and never mutate the global theme used by other components. Glass surfaces use a neutral dark/light `--l1-panel-rgb` rather than copying the host hue, so a red/bright host document can influence polarity and optical blending without turning the component into an opaque colored rectangle.

## 4. Component payload alignment

The page infers the renderer in this priority order:

| Renderer | Paint fields used | Notes |
|---|---|---|
| `quiz_card` | `quizDeck` or legacy single-question `quiz` | Multi-question progress deck; supports `multiSelect`, `instantFeedback`, optional extension fields `correctIds`, `hint`, `explanation` |
| `chart` | `chart` | `chartType:"bar"|"line"`, `series:[{label,values}]`, optional `xLabel`, `yLabel`; optional extension `xCategories` |
| `table` | `table` | `columns:string[]`, `rows:string[][]`, optional `sortable` |
| `figure` | `figure` or `diagram.format:"svg"` | `figure.format`, `figure.content`, optional `caption`; SVG text is loaded through an `<img>` data URL so embedded scripts cannot execute. `figure.format:"mermaid"|"katex"|"html_fragment"` is dispatched to those renderers. Bitmap payloads may be data-image URLs or base64 content for `png/jpeg/gif/webp/bmp`; a shared-memory `png-reference` name is not directly readable by the offline page and requires a daemon-side data expansion bridge |
| `math` | `diagram.format:"katex"` or direct `kind:"math"` / `kind:"katex"` | KaTeX offline renderer; direct kinds use top-level `content` or `math` TeX source and require no diagram wrapper. Inline math in question/label/caption text supports `$...$`, `$$...$$`, and `\(...\)` |
| `mermaid` | `diagram.format:"mermaid"` | Mermaid `securityLevel:"strict"`; async render failures fall back to source text plus an error |
| `html_fragment` | `diagram.format:"html_fragment"` | Conservative local sanitizer removes scripts/iframes/objects/embeds/event-handler attributes/`srcdoc`/javascript URLs |
| `live_surface` | `liveSurface` | Issue #91: parametric curve recomputed locally in the page at display refresh. `liveSurface` = `{ expression?, xRange?: [min,max], sliders?: [{id,label?,min?,max?,step?,value?}], nodes?: [{id,x,y,label?}] }`. No new `kind` is needed — presence of `liveSurface` selects this renderer |
| `calibration-target` | `diagram.format:"calibration_target"` (with `kind:"diagram"`) | WebView2-only EyeTrax calibration bullseye. CSS-rendered, pointer-transparent and excluded from hit regions; same-id `upsert` reuses the DOM node so consecutive points move smoothly via the CSS left/top transition. Optional top-level `content` is a short accessibility label. No new Rust paint kind is required |

These payloads intentionally mirror the runtime zod schema in `runtime/src/mcp-transport.ts` and Rust contracts `QuizDeckPayload`, `ChartPayload`, `TablePayload`, `FigurePayload`, and `LiveSurfacePayload` in `native/win-layer1/src/protocol.rs`. `correctIds`, `hint`, `explanation`, `xCategories`, `liveSurface`, `surfaceMode`, and `opacity` are part of the widened contract (issue #109/#124); the runtime schema, the Rust `PaintOperation` enum, and this document must stay in lockstep.

`diagram.format:"calibration_target"` is a host-only rendering format layered on the existing `kind:"diagram"` paint operation (no new Rust paint kind or schema change). The calibration script uses the same target id for every point, so the host reuses the bullseye node on `upsert` and animates its `left`/`top` position; `remove` (on completion or error) removes it through the normal lifecycle envelope. `selector: .l1-type-calibration-target` is excluded from hit-region collection and does not accept pointer input.

### 4.0 Universal UI component catalog transport (issue #342)

The host loads the dependency-free ES module catalog from
`./components/index.mjs` before posting `host_ready`, and links
`./components/components.css` in `index.html`. Catalog payloads are structured JSON
props (never hand-written HTML/CSS/SVG) and travel through the existing
`kind:"diagram"` paint operation; no new Rust paint kind is required:

```json
{
  "op": "upsert",
  "id": "clause-7",
  "kind": "diagram",
  "content": "",
  "rect": { "x": 840, "y": 420, "width": 520, "height": 64 },
  "diagram": {
    "format": "ui_catalog",
    "content": "{\"type\":\"inline_mask_text\",\"props\":{\"text\":\"Replacement sentence\",\"fontSize\":20,\"borderRadius\":0}}"
  }
}
```

- `diagram.format:"ui_catalog"` is the envelope form; `content` is a JSON string
  `{ "type": "<catalog type>", "props": { ... }, "surfaceId"?: "..." }`.
- Alternatively a catalog type may be used directly as
  `diagram.format:"inline_mask_text"` (or `metric_strip`, etc.) with
  `diagram.content` containing that type's JSON props object.
- `defaultCatalog.render(spec, context)` validates the props against the registry
  schema. A valid catalog type replaces `component.type` so later same-type upserts
  go through `patchElement(existing, nextSection)`, keeping the host section and
  the catalog's root/text nodes in place. Unchanged nodes are not remounted.
- `inline_mask_text` autoFit runs through `catalog.afterMount` after the component
  is connected. It is pointer-transparent/print-like and supports only the tiny
  safe inline markup documented in `components/README.md` (no innerHTML).
- Registered starter widgets are `metric_strip`, `step_walkthrough`,
  `comparison_pair`, `key_value_grid` and `anchored_note`. Widgets dispatch a
  bubbling `newtype:ui-action` CustomEvent whose immutable `detail` is
  `{ type:"newtype.ui-action", version:1, surfaceId, componentId, componentType, action, payload }`.
  `host.js` forwards that detail through the normal `sendUiEvent` interaction path:
  the page→daemon message carries `kind:"interaction"`, the same `cardId`/`action`
  and `data: detail`. The daemon returns it as a normal `UiEvent`, preserving the
  unified action envelope.
- Unknown catalog types, invalid props, and malformed catalog JSON fail visibly as
  the host's normal `l1-error` content; the legacy renderers and
  `calibration_target` path are unchanged.

### 4.1 Live Surface (issue #91)

A Live Surface is a `layer1.paint` operation (any of `upsert`/`begin`/`delta`/`ready`) carrying a `liveSurface` object. The host page compiles the `expression` once with its strict whitelist recursive-descent evaluator — never `new Function`/`eval` — and recomputes the curve inside the page on every slider drag or node move (local closed loop at display refresh, zero LLM round trips).

```json
{
  "op": "upsert",
  "id": "wave",
  "kind": "diagram",
  "content": "",
  "rect": { "x": 800, "y": 300, "width": 420, "height": 260 },
  "liveSurface": {
    "expression": "a * sin(b * x)",
    "xRange": [-6.28, 6.28],
    "sliders": [{ "id": "a", "label": "Amplitude", "min": 0.1, "max": 5, "step": 0.1, "value": 1.6 }],
    "nodes": [{ "id": "n0", "x": 1.5, "y": 0.8, "label": "peak" }]
  },
  "surfaceMode": "margin",
  "opacity": 1
}
```

- `expression` is optional; when absent the page renders only the slider/node controls.
- `xRange` is a two-number `[min, max]` tuple; `sliders[].value` and `nodes[]` changes are reported back as `liveSurface.state` interactions (section 6).
- A Live Surface can be dissolved by the user (mouse leaving the surface / Esc); the page reports `liveSurface.dissolved` with `{dissolved: true}` and the runtime may remove or re-anchor the component.

### 4.2 Spatial Ink prompt (issue #96)

While spatial ink is active, the user's typed blocks are anchored to physical screen
points. The daemon activates ink only through `ink_activate_at(x, y)`; it posts one
`ink_activate` message per anchor, and the page acknowledges lifecycle with
`ink_state`:

```json
{
  "kind": "ink_activate",
  "x": 300,
  "y": 420,
  "submitKey": "enter",
  "triggerMode": "space_on_non_editable",
  "hostHwnd": 131082
}
```

- `x`/`y` remain **page-space physical pixels** (virtual-screen origin already
  subtracted, the same space as `layout_sync`); the page must not re-add the origin.
- `submitKey` is `"enter"` (default) or `"ctrl_enter"`, resolved once by the daemon
  from `NEWTYPE_INK_SUBMIT` (accepted spellings include `enter`, `return`,
  `ctrl_enter`, `ctrl+enter`, `control_enter`, `ctrl-return`; anything unknown keeps
  the Enter default). In `enter` mode Enter submits all uncommitted blocks. In
  `ctrl_enter` mode plain Enter inserts a newline inside the current block and
  Ctrl+Enter is the submit chord.
- `triggerMode` is the resolved `NEWTYPE_INK_TRIGGER` policy:
  `"space_on_non_editable"` (default; `space` is an accepted alias),
  `"double_space"`, `"alt_space"`, or `"off"`.
  - `space_on_non_editable`: bare Space over non-editable content opens ink. The
    foreground-editable guard is absolute: a foreground text editor/control that
    owns Space (UIA edit/value/text patterns or a visible system caret) passes Space
    through untouched.
  - `double_space`: the first Space press passes through and is only remembered; a
    second Space press within **400 ms** is swallowed and opens ink at the cursor.
    A slower second press starts a new attempt. Editable foreground never arms the
    chord.
  - `alt_space`: only Alt+Space opens ink.
  - `off`: no keyboard trigger.
- Once ink is active the keyboard is already captured, so the multi-anchor rule is
  policy-independent (issue #98): a Space press after the pointer moved more than
  48 px from the newest anchor opens the next anchor. `alt_space` additionally requires
  Alt; `off` disables keyboard-triggered anchors. Space within 48 px is typed into the
  current block.
- `hostHwnd` is the foreground host window handle observed at activation time
  (number), or `null` when unknown. It is context only: the daemon never calls
  `SetForegroundWindow`, never moves focus, and never moves the physical cursor.
  The page copies it onto the anchor.

On submit the page posts a top-level `spatialInkPrompt` page → daemon message
(section 6):

```json
{
  "kind": "spatialInkPrompt",
  "anchors": [
    {
      "id": "ink-1",
      "text": "move this chart",
      "x": 300,
      "y": 420,
      "tsMs": 1760000000123,
      "hostHwnd": 131082,
      "hostBgRgb": [246, 241, 231],
      "roiContext": { "...": "runtime-enriched, optional" }
    }
  ],
  "submittedAtMs": 1760000000999,
  "submitTrigger": "ctrl_enter"
}
```

`submitTrigger` records the chord that actually submitted (`"enter"` or
`"ctrl_enter"`), independent of the configured policy. Anchor fields are
`{id, text, x, y, tsMs, hostHwnd?, hostBgRgb?, roiContext?}`: `hostHwnd`, `hostBgRgb`
and `roiContext` are optional; the runtime attaches `roiContext` only when the
anchor's 512×512 ROI prewarm is already ready (it never blocks submit). The runtime
turns anchors into annotation components whose coordinates are the supplied
screen-space `x`/`y`.

Each new block is also announced on the generic interaction channel so the runtime
can start that ROI prewarm before submit — `kind:"interaction"`,
`action:"spatialInk.activated"`, `cardId:"spatial-ink"`, with top-level
`{event:"spatialInk.activated", id, x, y, tsMs}`:

```json
{
  "kind": "interaction",
  "protocolVersion": 1,
  "cardId": "spatial-ink",
  "action": "spatialInk.activated",
  "event": "spatialInk.activated",
  "id": "ink-1",
  "x": 300,
  "y": 420,
  "tsMs": 1760000000123
}
```

The `id` matches the anchor id. Esc removes the newest block and reports `ink_state`
with `active:false` when the last one is gone.

While ink is active, daemon → page `ink_key` messages carry
`{kind:"ink_key", vk, down, shift, ctrl}`. `ctrl` is a live `GetAsyncKeyState`
snapshot (generic + left/right Ctrl) mirrored so a Ctrl held across activation is
seen by the page on the first forwarded key; `shift` is also mirrored through
synthetic VK 16 transitions. No focus change is involved.

Committed text fragments from the native TSF host (or synthetic/micro-bar commits)
arrive as daemon → page `ink_text` messages:

```json
{ "kind": "ink_text", "text": "中文或短语" }
```

`ink_text` appends plain text (clamped to the per-block character budget, never
`innerHTML`) to the newest open Spatial Ink block, leaving the normal `enter` /
`ctrl_enter` submit chord (`spatialInkPrompt`) in charge of submission.

`ink_state` is the symmetric page → daemon lifecycle acknowledgement:

- `{ "kind": "ink_state", "active": true }` is posted once when `ink_activate`
  transitions the page from `0` to `1` active ink block (subsequent multi-anchor
  blocks while already active do not re-emit `active: true`);
- `{ "kind": "ink_state", "active": false }` is posted whenever the last block is
  removed (submit, Esc undo of the final block, window blur, `ink_deactivate`,
  `clear_all`, or `renderAll`), keeping `spatial_ink::ink_set_active` synchronized.

**IME boundary (honest):** v1 is ASCII + `ink_key` JSON only. It does **not** claim
Chinese input-method (IME/TSF) support: composition and candidate windows still need
a native TSF `ITfThreadMgr` / `ITfUIElementSink` bridge (`SetCompositionWindow`),
tracked in issue #98. `ICoreWebView2CompositionController3` is pointer/mouse/drag-drop
only — it has **no `SendKeyboardInput` API**, and webview2-com 0.39 exposes none.
This milestone does not route `VK_PROCESSKEY` composition and never calls
`SetForegroundWindow` or any other focus-stealing hack.

#### Spatial Ink freehand strokes (perfect-freehand)

The L1 Spatial Ink surface also owns a pointer-transparent `.l1-ink-strokes` SVG layer for freehand marks. The host loads the local dependency-free `spatial_ink_freehand.mjs` adapter (vendored `steveruizok/perfect-freehand` 1.2.3, MIT) before `host_ready` and advertises `spatial_ink_freehand` in its capability list. There is no network or new dependency at runtime. The page accepts point samples as `[x, y, pressure?]`, `{x, y, pressure?}`, or pointer-event-shaped `{clientX, clientY, pressure?}` objects; coordinates are CSS page pixels like ordinary pointer events.

Optional page-side message `ink_stroke` (`spatial_ink_stroke` is a tolerant alias):

```json
{
  "kind": "ink_stroke",
  "op": "begin",
  "id": "ink-stroke-1",
  "size": 10,
  "thinning": 0.65,
  "smoothing": 0.5,
  "streamline": 0.5,
  "simulatePressure": true,
  "points": [[300, 420]]
}
```

- `op:"begin"` creates one stroke, optionally with an id and initial point(s); `op:"append"` (aliases `move`/`delta`/`point`) appends `points`/`samples` to the active or specified `id`; `op:"finish"` (aliases `end`/`ready`) optionally appends final points and closes the cap; `op:"cancel"`/`remove` drops one stroke; `op:"clear"`/`clear_all` drops the layer. A one-shot `op:"stroke"` accepts a full point list.
- The host reuses one `<path class="l1-ink-stroke" data-ink-stroke-id="...">` per stroke and only updates its numeric `d` attribute as samples arrive; no `innerHTML`, no new document listener, and no focus/capture claim. A dot is valid for one point; invalid coordinates are dropped; empty input yields no path. The outline is serialized with closed quadratic midpoint segments (`M … Q … Z`) for a smooth filled contour.
- `size` is the base outline diameter; `thinning` (0..1, negative allowed) amplifies pressure. With `simulatePressure:true` the vendored algorithm derives pressure from sample spacing/velocity; with explicit pressure and `simulatePressure:false` it uses the supplied 0..1 pressure. The helper also accepts `start`/`end` taper/cap options.
- The page API mirrors the message for host tests and future pointer wiring: `window.__newtypeL1Host.spatialInk.{beginStroke, appendStroke, finishStroke, cancelStroke, clearStrokes, stroke, outline, path, state, isAvailable}`. It uses the current `.l1-ink-strokes` SVG layer (`z-index` below the spatial chrome, `pointer-events:none`) and the same APCA-aware ink color; forced-colors maps the fill to `CanvasText`. Normal typed `ink_activate`/`ink_key`/`ink_text` behavior is unchanged. `ink_deactivate`, `clear_all` and `renderAll` clear transient stroke paths so no ghost layer survives.

### 4.3 Frameless ink and free drag (issue #99)

- `surfaceMode` selects how the surface blends with the host content underneath:
  - `margin` (default): the default glass surface with a margin around the ink;
  - `replace_in_place`: an opaque, paper-matched backdrop with feathered edges erases the dead pixels underneath so the component reads as native content. The host maps it to the `.l1-replace-in-place` class on the component root.
- `opacity` is an optional `0..1` multiplier applied to the whole component (top-level `opacity`, in addition to the per-patch `style.opacity` used by the native compositor).
- Frameless components (`.l1-frameless`, set by default for ink) draw no card box, border, shadow, or `backdrop-filter`; ink glyphs derive their color from the host polarity (`data-polarity`) and must stay legible on both light and dark hosts.
- Dragging in a Live Surface (sliders, nodes) must be captured inside the component frame: the daemon routes every move to the page while the pointer is captured and swallows it from the underlying document, so a drag never both moves the node and selects text below. When the connection that owns the drag disappears, the daemon releases the capture (see `input.nack`/`layer1.observe`). If a `WM_LBUTTONUP` is lost, the next `WM_MOUSEMOVE` that reports the physical left button up self-heals immediately — pointer capture, drag claim and swallow are cleared without renewing the drag TTL, and that move continues as ordinary physical input. While the button is still down, off-region moves remain captured.

#### Free drag → `component_moved` (page → daemon → overlay → uiEvent)

Every L1 component mounts a hover-only `.l1-drag-handle` grip (`aria-hidden="true"`) and is draggable from its blank/title ink area or `.l1-drag-handle`; interactive controls (`button`, inputs, `[data-hit-action]`, live-surface nodes/sliders) keep their own pointer handling. Pointer movement stays inert until displacement reaches `COMPONENT_DRAG_SLOP = 2` CSS pixels so clicks never jitter into accidental drags. During the drag the page only applies a local `translate3d` transform, so focus stays on the host and the existing `L1_DRAG_ACTIVE` capture path keeps delivering pointer moves. On pointerup the page commits the fallback drag delta into its DOM/layout base, arms a stale-`layout_sync` drop guard for `PENDING_DROP_TTL_MS = 1500` ms (ignoring pre-writeback `layout_sync` frames that still report the pre-drop coordinates until the shifted rect arrives or the TTL expires), refreshes hit regions immediately, and posts one flattened `component_moved` interaction.

```json
{
  "kind": "interaction",
  "protocolVersion": 1,
  "cardId": "sales-chart",
  "action": "component_moved",
  "event": "component_moved",
  "id": "sales-chart",
  "dx": 120,
  "dy": -40,
  "rect": { "x": 1080, "y": 240, "width": 520, "height": 300 },
  "devicePixelRatio": 1.5,
  "tsMs": 1760000000000
}
```

- `dx`/`dy` are integer physical screen-pixel deltas (CSS drag delta × `devicePixelRatio`); `rect` is the new physical screen rect the page is showing. Payload fields are top-level (never nested under `data`).
- The daemon parses `cardId`/`card_id` (or flattened `id`) plus finite numeric `dx`/`dy` (rounded to integers) and does not trust `rect` for geometry. It does **not** forward the raw interaction as a generic `uiEvent`: the WebView2 handler calls `overlay::queue_component_move(id, dx, dy)` then `request_repaint()`.
- `refresh_overlay_region` drains the pending-move queue under the patches lock before `prune_expired` / `layout_sync`. For an L1-owned patch it shifts the stored anchor: `clientPixels` adds `dx`/`dy` to `anchor.rect.x/y`; `clientNormalized` adds `dx / clientWidth` and `dy / clientHeight` (missing or zero-sized host client → the anchor is left intact and the physical rect fallback is used, never a division by zero). With no anchor, the physical `rect.x/y` shifts directly. Width/height never change. `anchor.scrollXRatio`/`scrollYRatio` and the daemon's first-seen scroll baseline cache are preserved, so later scroll and window-move resolution uses the new anchor and the component never snaps back.
- After the writeback the overlay thread emits the enriched uiEvent `cardId=<id>, action="component_moved"` with `data`:

```json
{
  "event": "component_moved",
  "id": "sales-chart",
  "dx": 120,
  "dy": -40,
  "rect": { "x": 1080, "y": 240, "width": 520, "height": 300 },
  "anchor": {
    "hwnd": 131082,
    "rect": { "x": 880.0, "y": 140.0, "width": 520.0, "height": 300.0 },
    "coordinateSpace": "clientPixels",
    "scrollXRatio": 0.25,
    "scrollYRatio": 0.5
  }
}
```

`anchor` is the updated `PaintAnchor` after the shift, or `null` for an unanchored patch; `rect` is the resolved physical screen rect at drop time. Runtime consumers prefer `anchor` (absolute, scroll-ratio preserving) and fall back to `rect` + `dx`/`dy`. The same refresh's `layout_sync` already carries the shifted rect (the page must not apply the local delta twice), and quiz hit regions are re-synced from the new rect.

### 4.4 F12 / PPT-style in-place style micro-adjust (issue #156)

While spatial edit mode is active and exactly one component is selected, the host exposes a compact frameless property strip at the selected element. It can be opened with **F12**, the **Style F12** toolbar button, or the generic `spatial_style` control message; the same actions are available through `window.__newtypeL1Host.spatial.style`:

```json
{ "kind": "spatial_style", "action": "open", "elementId": "chart-1" }
```

`action` is `open` (default), `set` (with `field`/`value`), `toggle`, `commit`/`apply`, or `cancel`/`close`. The public API mirrors it as `spatial.style.open/toggle/set/commit/cancel/state`. This is still the single universal spatial-edit primitive: the host does not special-case a component kind. Opening the strip never calls `focus()`, never moves the cursor or opens a modal/window; the controls are ordinary in-page range/color inputs sized to fit the selection.

The closed field whitelist is mirrored by `runtime/src/spatial-patch.ts`:

| field | value | bounds |
| --- | --- | --- |
| `color`, `accent` | lowercase `#rrggbb` (input may be `#rgb` or an RGB triple; canonicalized) | 0..255 channels |
| `fontSize` | px number | 4..512 |
| `padding` | px number | 0..512 |
| `spacing` | px number (letter spacing) | -512..512 |
| `width`, `height` | px number | 1..8192 |
| `radius` | px number | 0..4096 |

Any other field, CSS text, selector, URL/expression, duplicate field, non-finite number or out-of-range value is rejected at both ends. There is no raw `style` text channel.

Every `input` event previews locally on the existing component node only (no re-render/double paint), writing the whitelisted `data-spatial-style-*` marker plus the matching `--l1-style-*` custom property. The strip itself is transparent, borderless, has no shadow/backdrop blur, and uses `var(--l1-apca-ink-rgb, var(--l1-ink-rgb))` for text and `--l1-accent-rgb` for control emphasis, so it follows the sampled host polarity and APCA ink. Each preview change calls `queueHitReport()` so hit regions track the previewed geometry within the same gate coalescing contract.

**One Enter (or Apply click) commits all pending changes once**, leaving the DOM previewed:

```json
{
  "kind": "interaction",
  "protocolVersion": 1,
  "cardId": "chart-1",
  "action": "spatial_patch",
  "event": "spatial_patch",
  "elementId": "chart-1",
  "originalBounds": { "x": 80, "y": 380, "width": 520, "height": 300 },
  "targetBounds": { "x": 80, "y": 380, "width": 560, "height": 300 },
  "transformDelta": { "dx": 0, "dy": 0, "dw": 40, "dh": 0, "scaleX": 1.076923, "scaleY": 1 },
  "annotations": [],
  "styleDiff": [
    { "field": "fontSize", "original": 14, "target": 18 },
    { "field": "width", "original": 520, "target": 560 },
    { "field": "color", "original": "#161c26", "target": "#ff5500" }
  ],
  "data": {
    "elementId": "chart-1",
    "originalBounds": { "x": 80, "y": 380, "width": 520, "height": 300 },
    "targetBounds": { "x": 80, "y": 380, "width": 560, "height": 300 },
    "transformDelta": { "dx": 0, "dy": 0, "dw": 40, "dh": 0, "scaleX": 1.076923, "scaleY": 1 },
    "annotations": [],
    "styleDiff": [
      { "field": "fontSize", "original": 14, "target": 18 },
      { "field": "width", "original": 520, "target": 560 },
      { "field": "color", "original": "#161c26", "target": "#ff5500" }
    ]
  }
}
```

- `styleDiff` is the exact, original → target source-oriented diff: `field`, `original`, `target`, in the whitelist order above (no-op entries are omitted). Color values are canonical lowercase `#rrggbb`; numeric values are px.
- The same single patch carries the existing geometry delta and compiled normalized annotations; a style-only gesture (no pins) emits `spatial_patch` with `annotations: []`. Width/height edits also update the measured `targetBounds`/`transformDelta` so geometry and style agree.
- For backward compatibility, patches with no style edits omit `styleDiff` entirely (the legacy keys are unchanged). The compile helper `compileSpatialPatch({ ..., styleDiff })` in `runtime/src/spatial-patch.ts` validates/canonicalizes the same schema and appends `styleDiff`.
- **Esc** (or Cancel) restores the exact previous per-field attributes/custom-property values captured when the strip opened; selection change, deactivation, component removal, clear_all and re-render also cancel an uncommitted preview. After Enter the preview remains until the next paint/layout_sync replaces the node.

## 5. Geometry and DPI

`rect` values are the same physical screen pixel coordinates used by `layer1.paint`. The host page converts them to WebView viewport CSS pixels by dividing by `window.devicePixelRatio` before absolute positioning. If a future daemon bridge already performs that conversion it may set:

```json
{ "rectCoordinateSpace": "viewportCssPixels" }
```

on the component; the page will then use the rect unchanged.

## 6. Page → daemon interaction events

Interactive events are deliberately flattened so the daemon can append them to the existing `uiEvents` observe channel without a nested decoding step.

Quiz submission:

```json
{
  "kind": "quiz_submit",
  "protocolVersion": 1,
  "cardId": "pdf-derivatives-quiz",
  "action": "quiz_submit",
  "selectedIds": ["product"],
  "questionId": "q1",
  "questionIndex": 0,
  "correct": true,
  "latencyMs": 0,
  "tsMs": 1760000000000
}
```

All other interactions use `kind:"interaction"` and an action-specific payload:

```json
{
  "kind": "interaction",
  "protocolVersion": 1,
  "cardId": "sales-chart",
  "action": "chart_inspect",
  "pointIndex": 3,
  "value": 23000,
  "label": "3月",
  "tsMs": 1760000000000
}
```

Currently emitted actions include:

- quiz: `quiz_select_option`, `quiz_toggle_option`, `quiz_submit`, `quiz_toggle_hint`, `quiz_previous`, `quiz_next`;
- chart: `chart_inspect`, `chart_click`;
- table: `table_filter`, `table_sort`, `table_row_click`, `table_cell_inspect` is exposed as a hit action for routing but is not emitted on hover by default; inline cell commits use the canonical `table_edit` contract in section 6.1.
- live surface: `liveSurface.state` (slider/node values; `data` carries `{event, id, params, nodes}`), `liveSurface.dissolved` (`data` carries `{event, id, dissolved}`);
- spatial ink: `spatialInkPrompt` is a top-level page message (not wrapped in `interaction`) with `anchors` (`{id, text, x, y, tsMs, hostHwnd?, hostBgRgb?, roiContext?}`), `submittedAtMs`, and `submitTrigger` (`"enter"` | `"ctrl_enter"`, the chord that actually submitted). New blocks are also announced as generic `action:"spatialInk.activated"` interaction events (`cardId:"spatial-ink"`, top-level `{event, id, x, y, tsMs}`); `ink_state` reports `{kind:"ink_state", active}`. The `ink_activate` policy fields (`submitKey`, `triggerMode`) and `hostHwnd` are documented in section 4.2.
- free drag: `component_moved` is sent as `kind:"interaction"` with the flattened payload `{event:"component_moved", id, dx, dy, rect, devicePixelRatio}` (section 4.3). The daemon replaces that raw message with an enriched `action:"component_moved"` uiEvent carrying `data:{event, id, dx, dy, rect, anchor}` after the anchor/rect writeback; no generic interaction event is emitted for it.

`correct` is omitted/`undefined` when the agent did not supply the optional `correctIds` extension.

### 6.1 Live table edit contract (`table_edit`)

`table_edit` is the canonical page → daemon event for committing one edited table cell.
The runtime validator, native daemon parser, and host page producer (`buildTableEditEventDetails` in `host.js`) now implement the same Slice 2 contract. The event is flattened at the top level (the existing `sendUiEvent` wire shape). When a `data` object is also present for the observe `uiEvents` channel it MUST be an exact mirror of the payload fields; conflicting duplicates are rejected.

```json
{
  "kind": "interaction",
  "protocolVersion": 1,
  "cardId": "pdf-table-1",
  "overlayId": "pdf-table-1",
  "action": "table_edit",
  "event": "table_edit",
  "rev": 3,
  "editId": "pdf-table-1:3:2:1:0f8a",
  "cell": { "row": 2, "col": 1, "value": "42" },
  "previousValue": "41",
  "source": "contenteditable",
  "tsMs": 1760000000000
}
```

Field contract:

| Field | Type | Requirement |
| --- | --- | --- |
| `overlayId` | string | Required; non-empty, <=128 chars, no control characters. Must equal `cardId` when `cardId` is present and must name a live overlay with a `table` payload. |
| `rev` | integer | Required; non-negative safe integer. Revision of the table snapshot the page edited against. |
| `editId` | string | Required for idempotency; non-empty, <=128 chars, no control characters. Unique per edit attempt/retry. |
| `cell.row` | integer | Required; non-negative safe integer and `< table.rows.length`. |
| `cell.col` | integer | Required; non-negative safe integer and `< table.columns.length`. |
| `cell.value` | string | Required; plain text (never HTML), <=4096 characters after normalization (`CRLF`/`CR` -> `LF`, C0 controls except tab/newline stripped). |
| `previousValue` | string | Optional diagnostic echo only; the daemon computes the authoritative pre-edit cell text from the live overlay. |
| `source` | string | Optional bounded identifier (default `contenteditable`). |
| `tsMs` | integer | Event wall-clock timestamp (non-negative finite); used for audit/event ordering. |

#### Revision and conflict rules

- A fresh live table overlay starts at `rev: 0` unless the daemon supplied an initial
  non-negative integer `semantics.parameters.tableRev`. The current authoritative value is
  exposed in the runtime and written back to `semantics.parameters.tableRev` after an accepted edit.
- An accepted edit increments the table revision by exactly one (`nextRev = rev + 1`).
  Replacing the table columns/rows through a newer paint also advances the revision; an identical
  table repaint keeps it. The host page must echo the revision it rendered in the next edit.
- `rev` must equal the live authoritative revision. A lower or higher revision is a stale/conflict
  event and is ignored without mutating the overlay or invoking callbacks.
- Duplicate `editId` detection is bounded per overlay (oldest-first, 256 entries).
  Re-delivery with the same `editId` and same `rev`/`row`/`col`/`value` is an idempotent no-op;
  reuse of the same `editId` with different cell data is an idempotency conflict and is also ignored.
  Duplicate detection is checked before the revision comparison so retries of an already-accepted
  edit are harmless.

#### Validation, XSS and fail-closed behavior

- Reject (no mutation, no callback, no exception) when: payload shape/type is invalid;
  `cardId` != `overlayId`; the overlay is missing/expired/not a table; `table.editable === false`;
  row/col is non-integer, negative or out of bounds; `cell.value` is non-string or exceeds the 4096
  character cap; `editId`/`rev` fails validation; revision is stale; or `editId` conflicts.
- `cell.value` is always plain text. The host/daemon MUST write it with `textContent` or an
  equivalent text node and MUST NOT interpolate it into HTML. When an HTML string projection is
  unavoidable, escape `& < > " '` first. As defense in depth the runtime's accepted callback
  carries `escapedValue` next to the plain `cell.value`; XSS payloads such as `<img onerror=...>` or
  `<script>...</script>` remain literal cell text and are never parsed as markup.
- Invalid events may remain in the raw observe `uiEvents` ring as untrusted evidence for the model,
  but they never apply to the table and never invoke a `table_edit` subscriber.
- Accepted runtime callbacks receive `{overlayId, rev, nextRev, editId, cell:{row,col,value},
  previousValue, escapedValue, source, tsMs}` exactly once, after the overlay/paint state update.


## 7. Hit-region reports

After every render, mutation, resize, image load, or font load the page reports interactive rectangles:

```json
{
  "kind": "hit_regions",
  "protocolVersion": 1,
  "coordinateSpace": "viewportCssPixels",
  "devicePixelRatio": 1.5,
  "tsMs": 1760000000000,
  "regions": [
    {
      "componentId": "pdf-derivatives-quiz",
      "regionId": "component_frame",
      "action": "component_frame",
      "role": "frame",
      "x": 640,
      "y": 186.66666666666669,
      "width": 346.6666666666667,
      "height": 200,
      "devicePixelRatio": 1.5,
      "physicalX": 960,
      "physicalY": 280,
      "physicalWidth": 520,
      "physicalHeight": 300,
      "consumesPointer": true
    }
  ],
  "rects": [
    { "x": 960, "y": 280, "width": 520, "height": 300 }
  ]
}
```

`regions[].x/y/width/height` are WebView viewport CSS pixels. `physicalX/physicalY/physicalWidth/physicalHeight` are convenience values multiplied by the current `devicePixelRatio`; the daemon should treat CSS coordinates plus DPR as authoritative and round only at the final Win32 hit-test boundary. The sibling `rects` array is the pre-rounded physical-screen-pixel fast-path shape consumed by the daemon's global mouse hook; `regions` remains the rich routing/metadata form.

Every interactive component emits a `component_frame` region covering its full interactive surface. Individual controls additionally emit regions with the same `data-hit-action` names as the interaction actions (`quiz_select_option`, `chart_inspect`, `table_sort`, and so on). The daemon can use these rectangles to decide when to forward mouse input to WebView2 versus letting it pass through to the host application.

## 8. Security and offline invariants

- `index.html` has a restrictive CSP: self-only scripts/fonts, no network connections, no objects/forms/base URL, images limited to `'self'`, `data:`, and `blob:` URLs (zero-copy shared-memory images are handed to the page as blobs).
- No CDN or remote URL is referenced by the host implementation.
- KaTeX 0.16.47 (MIT), Mermaid 11.17.2 (MIT), DOMPurify 3.2.4 (Apache-2.0 OR MPL-2.0), Idiomorph 0.9.0 (0BSD), and perfect-freehand 1.2.3 (MIT) are vendored offline in `vendor/`; exact versions and license paths are recorded in `vendor/versions.json` and `THIRD_PARTY_NOTICES.md`.
- User/agent-supplied HTML is sanitized before insertion; SVG strings supplied as figures are rendered through an image data URL rather than inline script-capable SVG.
- The host does not access the network, filesystem, clipboard, or host application DOM.
