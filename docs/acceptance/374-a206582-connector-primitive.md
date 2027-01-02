# a206582 declarative connector / annotation primitive

- **Baseline:** `origin/main @ a206582e3a2356c6691f81555cce62b654a15606`
- **Branch:** `feat/374-declarative-connector-primitive`
- **Module:** `runtime/src/web-mv3/connector-primitive.ts` (exported from the web-mv3/runtime index)
- **Tests:** `runtime/test/connector-primitive.test.ts`
- **Real Edge check:** `runtime/scripts/connector-primitive-edge-e2e.mjs`
- **Result:** TS build exit 0; connector unit tests 11/11 pass; related occlusion / spatial-ink / perceptual-contrast batch 31/31 pass; Edge 159 headless E2E exit 0.
- **No Cargo/rustc.** No S3/DWrite, S4 top-level docs, S5 launcher script, README, architecture or v1-acceptance files changed.

## Orthogonal dimensions

The primitive is a pure seat for callers to compose styles, not a single hard-coded presentation:

| Dimension | Contract |
|---|---|
| `anchor` | `rect-edge` (edge + start/center/end + outward `offset`), `point` (optional normal), or `text-baseline` (align + baselineRatio + offsetY). |
| `target` | Bare `ZeroOcclusionPlacementResult` (and its landing rect) or `{kind:'placement', placement, edge?, align?, offset?}`; also rect and point targets. With no explicit side the endpoint attaches to the nearest target edge. A bare placement's strategy `edge` is not mistaken for an attachment override. |
| `path` | `straight`; `elbow` (auto/horizontal-first/vertical-first, optional rounded corners, absolute or anchor/target-relative `via` vertices, auto-orthogonalization); `bezier` (`bend`, `curvature`, or explicit cubic `controlPoints`). Bracket/parenthesis and edge-extension callouts are just anchor-edge offset + `elbow.via` parameters, not a special path kind. |
| `stroke` | `solid` / `dashed` / `dotted`, width, opacity, lineCap, optional `dashPattern`, explicit CSS/[r,g,b] colour, or OKLab/OKLCH auto foreground via the existing `solvePerceptualContrast` (with `allowPlate:false`, fail-closed). Optional `brush` uses `getSpatialInkContour` + `spatialInkContourToSvgPath` from `spatial-ink-contour.ts`. |
| `marker` | Optional start/end `arrow`, `open-arrow`, `dot`, `diamond`, `bar`; marker geometry is returned as SVG path data with explicit fill/stroke semantics. |
| `content` | Chrome-free slot at the target landing rect: text, `textColor`, attributes and CSS with `border:0`, `border-radius:0`, `box-shadow:none`, `background:transparent`, `outline:none`, `pointer-events:none`. No dialog/interactive chrome. |

`planConnector(...)` returns resolved anchor/target frames, path centerline `d` + sampled centerline points, stroke plan, marker geometry, content slot and a `CONNECTOR_CHROME` policy object. `connectorSvgMarkup(plan)` is an optional small SVG serializer that emits only paths. Its explicitly closed path tags keep marker paths as direct `g` children when consumed through SVG `innerHTML`.

## Validation evidence

- `npm --prefix runtime run build` → exit 0
- `node --test runtime/dist/test/connector-primitive.test.js` → **11 passed / 0 failed**
- `node --test runtime/dist/test/connector-primitive.test.js runtime/dist/test/web-mv3-occlusion-placement.test.js runtime/dist/test/spatial-ink-contour.test.js runtime/dist/test/perceptual-contrast.test.js` → **31 passed / 0 failed**
- `npm --prefix runtime run test:only` → **1268 tests passed / 0 failed** (15 suites)
- `node runtime/scripts/connector-primitive-edge-e2e.mjs` → exit 0 on **Edg/159.0.4402.78**

### Edge fixture cases (all rendered, 5 cases)

1. `straight-edge` — anchor rect top edge → real placement left edge; `straight` line, solid 2.5px purple stroke, end `arrow`, content slot. Rendered path length ≈ 128.
2. `dashed-bezier` — `text-baseline` anchor → placement left edge; `bezier bend:-32`; dashed 2.5px; OKLCH auto foreground `rgb(245, 245, 245)` over `rgb(15, 23, 42)`; start `dot` + end `open-arrow`.
3. `dotted-elbow` — rect right edge → placement top edge; vertical-first elbow with corner radius 12; dotted 3px; start `diamond` + end `bar`.
4. `bracket-elbow` — rect-edge offset 12 plus four `from:'anchor'` relative via points forming the bracket span; rounded elbow 5; solid crimson; end `bar`; content at a rect target.
5. `brush-bezier` — text baseline → placement left edge; bezier with solid 7px perfect-freehand brush; OKLCH auto colour over a dark gradient.

The fixture focused `#focus-probe` and set selection `2..5` **before** mounting the connector DOM. After mounting, focus/selection were unchanged (`activeId:focus-probe`, 2..5). Every connector element (paths, markers, groups, content slot, layers) reported zero border widths, `box-shadow:none`, transparent background/no image, `outline:none`, `border-radius:0`; offenders = 0. Dialogs = 0, forbidden rect/filter/image elements = 0, interactive elements in content = 0. Every marker reported a direct `g` parent and non-empty rendered bbox; all five content slots reported the target landing rect.

Cleanup: `browserExited:true`, `profileRemoved:true`, `fixtureServerClosed:true`, no temp files kept. Run with `--screenshot <png>` to capture the fixture; the screenshot is not committed.
