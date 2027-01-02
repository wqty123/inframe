# Host border & background style sampler — real Edge 159 E2E

- **Baseline:** `origin/main @ a206582e3a2356c6691f81555cce62b654a15606`
- **Branch:** `feat/374-host-border-style-sampler`
- **Result:** PASS — TS build, 7 new unit tests, and real headless Edge 159 E2E exit 0

## Covered by the real Edge E2E

- Bordered input: border box `{x:40,y:20,width:260,height:48}`, per-side widths `2/4/6/12`, visible sides `top,right,bottom`, invisible transparent left border, radii `12/25/5/16`, `anchor.kind='bordered-box'`.
- Bordered button: asymmetric right border `10px`, radius `22px`, full visible sides; bordered card: visible top/bottom/left with radii `18/0/24/6`.
- Borderless text line: line box `{x:40,y:583,width:322.9,height:17}`, baseline `599.8`, anchor `text-line`, fallback rect `{x:40,y:580,width:330,height:72}`; empty borderless element falls back to `fallback-rect` with the border box as anchor.
- Semi-transparent ancestor chain: `rgba(0,0,0,.25)` target over `rgba(255,255,255,.5)` parent over `rgb(0,128,255)` grand → opaque effective RGB `[95.625,143.625,191.25]` (composited, no fallback).
- Gradient ancestor: `linear-gradient(90deg, rgb(255,0,0) 0%, rgb(0,0,255) 100%)` → `gradient-fallback`, stops passed directly to `solvePerceptualContrast` (solver returned sampleCount 9).
- Transparent chain: `transparent-fallback` to explicit canvas white `[255,255,255]`.
- Cleanup: `browserExited=true`, `profileRemoved=true`, `serverClosed=true`.

`node runtime/scripts/host-border-style-sampler-e2e.mjs` exits 0 on `Edg/159.0.4402.78`.
