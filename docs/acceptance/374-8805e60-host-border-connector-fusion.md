# Host border → connector visual fusion — Edge 159 E2E

- **Baseline:** `origin/main @ 8805e60dcbed8063962a5d9e4558cf6d80752b4a`
- **Branch:** `feat/374-host-border-connector-fusion`
- **Result:** TS build, 5 new unit tests (23 combined with sampler + connector suites), and real headless Edge 159 E2E all PASS

## New helper

`runtime/src/host-border-connector-fusion.ts` exports `planHostConnectorFusion(element, options)` (real DOM entry), `planHostConnectorFusionFromSample(sample, options)`, and `connectorAnchorFromHostSample`.

- Bordered boxes become a `rect-edge` connector anchor; borderless text becomes a `text-baseline` anchor using `baselineRatio` from the sampler's line box/baseline.
- `stroke.color: 'auto'` uses the sampler's effective `contrastBackground` (solid, alpha-composited, transparent fallback or parsed gradient stops) through the existing OKLCH solver; marker colour inherits the same solved stroke colour.
- The content slot is rebuilt with `connectorContentSlot` using the solved foreground and keeps zero system chrome.
- Six hard gates are returned as booleans: `noSystemBorder`, `zeroFocusHijack`, `zeroExtraLatency`, `noHostDomStylePollution`, `zeroChromeContent`, `highContrastAuto` (+ `allPassed`).

## Real Edge 159 E2E data

- Browser: `Edg/159.0.4402.78`; cleanup: `browserExited=true`, `profileRemoved=true`, `serverClosed=true`.
- Bordered input: `rect-edge`, widths `2/4/6/12`, radii `12/25/5/16`, solid background `[248,250,252]`, auto stroke/marker `rgb(20, 20, 20)`, contrast ok.
- Bordered button: `rect-edge`, asymmetric right border `10px`, radius `22px`, background `[225,235,255]`, auto stroke/marker `rgb(20, 20, 20)`.
- Borderless text line: `text-baseline` anchor; baseline within sampled line box; transparent fallback background `[255,255,255]`; auto stroke `rgb(20, 20, 20)`.
- Semi-transparent alpha chain: parent `rgba(255,255,255,0.5)` over `rgb(0,128,255)` → opaque effective `[127.5,191.5,255]`, kind `composited`; auto stroke/marker `rgb(20, 20, 20)`, contrast ok.
- Gradient ancestor: dark two-stop gradient → `gradient-fallback`, `contrast.sampleCount=9`, auto stroke/marker `rgb(245, 245, 245)`, contrast ok.
- Gate output: all 5 cases `gates.allPassed=true`; `chrome.offenders=0`, `interactiveInContent=0`, `dialogCount=0`, MutationObserver records `0`, focus remained `focus-probe` with selection `2..5`, max latency `11–12ms` (budget 50ms).

Command: `node runtime/scripts/host-border-connector-fusion-e2e.mjs` → exit 0.
