# 42181ef Spatial Ink pure-line contrast fix (real Edge 159)

- **Baseline:** `origin/main @ 42181ef7536d7f88f4ed255dd22d938ba3686b37`
- **Branch:** `fix/374-spatial-ink-pure-contrast-line`
- **Scope:** only l1-host Spatial Ink/micro-input CSS + `host.js` theme wiring + runtime pure-ink policy/tests; **no Rust/DComp, no /settings, no Cargo**.
- **Result:** TS build exit 0; new pure-ink tests + affected host suites 60/60 pass; full runtime suite 1289/1289 pass; real Edge 159 E2E exit 0 with PNG pixel verification.

## What changed

1. **Pure spatial-ink policy** (`runtime/src/spatial-ink-style.ts`, exported from `runtime/src/index.ts`):
   - dark surface → `#ffffff` (rgb 255,255,255), light surface → `#0a0a0a` (rgb 10,10,10) for both text and the single underline;
   - clear linear-light luminance switch `SPATIAL_INK_LUMINANCE_SWITCH = 0.18598100204733176` (equal WCAG contrast crossover for #ffffff vs #0a0a0a; neutral sRGB 119/120 boundary), distinct from the old 0.52 panel polarity threshold;
   - chosen foreground is checked through `solvePerceptualContrast(..., {allowPlate:false})`; dark/light test backgrounds both report `contrast.ok=true`, WCAG ratio 18.72/18.75;
   - adds `planMicroInputBarPureLinePresentation` for the logical micro_input_bar fallback (audit found the repository has no host DOM renderer for it — only `MicroInputBarController` state plus IPC route names; the new CSS + presentation contract define what any companion renderer must follow).
2. **host.css**:
   - root pure ink token `--l1-spatial-ink-rgb: 255, 255, 255` with light-polarity override `10, 10, 10`; `\.l1-ink-block`, `.l1-spatial-feedback input`, and `.l1-micro-input-bar`/`input`/`[contenteditable]` consume that token;
   - `.l1-ink-block` now has `text-shadow:none`, border only `border-bottom:1px solid <pure ink>`, transparent background, border-radius 0, box-shadow none, outline none/width 0/offset 0; `.l1-ink-block.is-pending` still hides its underline;
   - `.l1-spatial-feedback input` is appearance:none, transparent, border only bottom 1px pure ink, no outline/shadow/radius, `text-shadow:none`, transparency caret; placeholder is full pure ink;
   - new `.l1-micro-input-bar` + input/contenteditable pure-line contract (absolute positioned, appearance none, transparent, only bottom hairline, no outline/shadow/halo);
   - explicit `:focus-visible` suppression after the generic 1.5px accent focus rule for `.l1-ink-block`, feedback input and micro input surfaces (so they never inherit a focus box);
   - **audit correction:** the later `@media (forced-colors: active)` block now explicitly contains, after the first forced block's `outline: 2px solid Highlight !important` rule:
     `outline:none !important; outline-width:0 !important; outline-offset:0 !important; box-shadow:none !important` for `.l1-ink-block`, `.l1-spatial-feedback input`, `.l1-micro-input-bar`, internal `input`, and `[contenteditable="true"]` (with `:focus-visible` variants); it does not rely on `#l1-root` specificity.
3. **host.js** `applyTheme`: computes `spatialInkRgbForBackground(hostBgRgb)` at the threshold above and always writes `--l1-spatial-ink-rgb`; no old near-white/near-black fallback is used for Spatial Ink. It remains separate from the untouched panel/APCA token paths.

## Real Edge 159 screenshot pixel evidence

`node runtime/scripts/spatial-ink-pure-line-edge-e2e.mjs --screenshot-dir <dir>` → exit 0 on **Edg/159.0.4402.78**, cleanup `browserExited:true`, `profileRemoved:true`, `serverClosed:true`.

- Dark bg `[11,18,32]` (linear luminance 0.00608) → computed foreground & underline `rgb(255,255,255)`; light bg `[246,249,253]` (0.94436) → `rgb(10,10,10)`; root token matches both; contrast ratios 18.72 / 18.75; OKLCH solver `ok:true`.
- Four screenshots (dark/light × feedback-focus / micro-focus), 1280×800 PNG; each decoded and inspected per field (3 fields × 4 = **12 field pixel checks**).
- Per field in all 4 screenshots: **exactly one underline row** (coverage 1.0), underline at last field row (ink 24/24, feedback 25/25, micro 29/29); `topRowInk:0`, left/right edge ink <=1 column (< half, no side border); **8px ring outside bbox has 0 non-background pixels** (no halo, no outline); non-bg ratio 0.3153/0.0791/0.0755; pure foreground text pixels (excluding underline) 98 / 63 / 73.
- Pixel examples (dark, focus feedback): ink field `exactInkPixels:166, textInkPixels:98, underlineRows:[24], ringNonBg:0`; feedback `323 / 63 / [25] / 0`; micro `333 / 73 / [29] / 0`. Light pixel values identical in topology with pure `rgb(10,10,10)`.
- Focus in every screenshot: `document.activeElement` was the focused input, `:focus-visible` matched true; computed outline-style none / outline-width 0 / outline-offset 0 / box-shadow none / background transparent / border top/right/left 0 / border bottom 1px / border-radius 0 / text-shadow none / appearance none.
- Forced-colors audit check (Emulation.setEmulatedMedia forced-colors active): focused feedback input still `:focus-visible=true`, and all three fields reported `outlineStyle:none, outlineWidth:0px, outlineOffset:0px, boxShadow:none`.
- Screenshots: `spatial-ink-pure-dark.png`, `spatial-ink-pure-light.png` (+ corresponding `-feedback-focus` captures) under the supplied screenshot dir; not committed.

## Tests

- `npm --prefix runtime run build` → exit 0
- `node --test runtime/dist/test/spatial-ink-pure-line.test.js` → **4 passed** (pure palette threshold, OKLCH contrast, micro contract, CSS chrome audit + forced-colors correction, host wiring)
- pure-line + l1-host spatial-ink / APCA scrim / forced colors / optical blend / polarity suites → **60 passed / 0 failed**
- `npm --prefix runtime run test:only` → **1289 passed / 0 failed** (15 suites)

## L1 host bundle validator

`py -3 native/win-layer1/scripts/validate-l1-host.py` → exit 0 after updating the validator's obsolete low-alpha hairline expectations to the new pure ink token.
