# 68d9dcc host-sampled frameless circle overlay + connector

- **Baseline:** `origin/main @ 68d9dccc19b29e9843c426e91092b68341186347`
- **Branch:** `feat/374-wire-sampler-and-connector-to-overlay`
- **Scope:** `runtime/src/web-mv3/circle-to-ask.ts`, `runtime/src/web-mv3/circle-to-ask-overlay.ts` + new unit tests / Edge E2E / this record.
- **Result:** runtime build exit 0; new host-connector unit tests 4/4 pass; related circle/overlay/sampler/connector batch 35/35 pass; new Edge 159 E2E exit 0; existing #413/#415 circle-localDo E2E exit 0.

## Integration contract

- `deriveWebMv3HostAnnotationStyle(hostSample)` turns the #459 `HostBorderStyleSample` into a declarative frameless style:
  - text ink and optional contrast plate come from `solvePerceptualContrast(host.contrastBackground)` (same OKLCH solver as #415; plate only when the solver needs it);
  - connector stroke width/style come from the actual visible host border (width capped 1..3; `dashed`/`dotted` preserved; otherwise solid);
  - a visible host border colour is used as the stroke accent **only when** a per-candidate `solvePerceptualContrast({ foregroundCandidates: [border.rgb], allowPlate: false })` passes; otherwise the solver-selected foreground is used;
  - returned chrome is zero-border / transparent / no-radius / no-shadow.
- `planWebMv3HostAnnotationConnector(hostSample, placement, hostStyle, options)` composes the #462 connector:
  - anchor is the sampled host anchor edge facing the landing rect (`rect-edge` for bordered-box, sampled `text-baseline` for text-line, sampled edge midpoint as point fallback);
  - target is the actual zero-occlusion placement landing rect (`{kind:'placement', placement, edge: opposite(anchorEdge)}`);
  - `path`, `stroke`, `marker` remain caller-driven via options (default: edge-facing rounded elbow + start arrow); no one-off style branch.
- `planWebMv3CircleToAskOverlay` now accepts optional `hostStyleSample` and `connector`:
  - `styleText` uses the host-derived text colour, contrast fill and sampled accent for the 1px bottom hairline; border/box-shadow chrome stays zero;
  - returns `hostStyle`, `connector`, `connectorSvg`; attributes mark `data-host-sampled-style` and `data-circle-to-ask-connector`.
- `createWebMv3CircleToAskOverlayLifecycle` mounts the connector SVG as a second marked sibling (same `data-newtype-web-mv3-overlay` marker, zero border/shadow/background wrapper, positioned at its viewBox origin). The #424 cleanup removes both commentary and connector synchronously on scroll / manual clear / all existing stale paths; `lifecycle.connectorElement` exposes it.

## Real Edge 159 evidence (new E2E)

`node runtime/scripts/web-mv3-circle-host-connector-e2e.mjs --screenshot <png>` → exit 0 on `Edg/159.0.4402.78`.

- Real DOM target: `#nt-circle-target` rect `{x:160,y:274,width:320,height:48}`; host sampler: `anchor.kind='bordered-box'`, 4 visible sides, background `[238,242,255]` (solid), border 2px dashed `rgb(30,58,138)`.
- `runWebMv3CircleToAsk` selected `dom:web:73:host-connector-e2e:w2`, `status:'needs_model'`, `focusResolved:true`.
- Zero-occlusion placement: rect `{x:508,y:283,width:260,height:30}`, `placementOk:true`, `overlapArea:0`, no overlaps; every snapshot block has overlap area 0 with the overlay; fits viewport.
- Host-derived style: text `rgb(20, 20, 20)`, fill `transparent` (foreground_only contrast, no plate needed), stroke `rgb(30, 58, 138)` from sampled border, stroke style dashed, width 2. Host-derived color was verified against the OKLCH solver; `strokeColorSource:'sampled-border'`.
- Connector: anchor `rect-edge` right at the sampled host edge midpoint; target placement left; caller `bezier bend:-14`; stroke dashed 2px, start arrow. Rendered SVG is fixed at its viewBox origin and spans the sampled anchor to the target placement (asserted from DOM).
- Chrome: overlay border top/right/left 0, bottom 1px sampled-colour hairline, border-radius 0, box-shadow none, background transparent, outline none; connector wrapper border all 0, background transparent, box-shadow none; dialogs 0; 2 marked nodes exactly.
- Focus: input focused with selection 2..5 before mount; activeId and selection unchanged after mount, after scroll, and after manual clear. No focus() call in the integration.
- Scroll cleanup: after `window.scrollTo(0,620)`: both nodes cleared synchronously, `lastClear.cleared:2`, `markedCount:0`, `clearMs:0.40` relative to the scroll event (<=16.7ms budget), `scrollY:620`.
- Manual clear: re-mounted then `lifecycle.clear('manual')`; `evidence.cleared:2`, `markedCount:0`, `elapsedMs:0`; focus/selection preserved.
- Cleanup: `browserExited:true`, `profileRemoved:true`, `serverClosed:true`, `runtimeStopError:null`.

## Regression: existing #413 / #415 flow

`node runtime/scripts/web-mv3-circle-localdo-e2e.mjs` → exit 0 on the same Edge 159: perfect-freehand curve `pathCount:1`, `polylineCount:0`, `data-ink-renderer:perfect-freehand`; adaptive light/dark typography plans `fontSize:16.21875`, `lineHeight:1.15`, contrast `foreground [20,20,20]` / `[245,245,245]`, no overflow; both morphs + focus preserved; stale cleanup/scroll path remain green. No local-do-overlay code was modified.

## Unit tests

- `node --test runtime/dist/test/web-mv3-host-connector.test.js` → **4 passed / 0 failed**
- circle-to-ask-overlay + circle-to-ask + circle-localdo + live-typeset-overlay + host-border-style-sampler + connector-primitive + host-connector batch → **35 passed / 0 failed**
- `npm --prefix runtime run test:only` → **1279 passed / 0 failed** (15 suites)
- No Cargo/rustc; no protected or integration-gate script changes.
