# Third-Party Notices

This file is the repository's factual inventory of third-party code that is vendored or loaded dynamically by newtype. It records only components that actually exist in this checkout and the provenance files that currently ship with them. It is not a replacement for the project's root [MIT `LICENSE`](LICENSE), which is Copyright (c) 2026 wqty123.

## Vendored components

| Component | Version | License | Upstream source | Local license / provenance |
| --- | --- | --- | --- | --- |
| EyeTrackLib | unversioned snapshot recorded as `main @ 2026-12-17` (shallow clone) | MIT | https://github.com/Space0code/EyeTrackLib | `third_party/eyetracklib/LICENSE`; provenance `third_party/eyetracklib/UPSTREAM.md`; code under `third_party/eyetracklib/calculate_streams/` |
| @floating-ui/core | 1.7.3 | MIT | https://github.com/floating-ui/floating-ui (package `@floating-ui/core`) | `third_party/floating-ui-core/LICENSE` and shipped copy `runtime/src/vendor/LICENSE.floating-ui.core`; `third_party/floating-ui-core/package.json`, `third_party/floating-ui-core/UPSTREAM.md`; runtime copy under `runtime/src/vendor/floating-ui.core.*` |
| @floating-ui/utils | 0.2.10 | MIT | https://github.com/floating-ui/floating-ui (package `@floating-ui/utils`) | `third_party/floating-ui-utils/LICENSE` and shipped copy `runtime/src/vendor/LICENSE.floating-ui.utils`; `third_party/floating-ui-utils/package.json`, `third_party/floating-ui-utils/UPSTREAM.md`; runtime copy under `runtime/src/vendor/floating-ui.utils.*` |
| DOMPurify | 3.2.4 | Apache-2.0 OR MPL-2.0 | https://github.com/cure53/DOMPurify | `native/win-layer1/assets/l1-host/vendor/dompurify/LICENSE`; version and SHA-256 in `native/win-layer1/assets/l1-host/vendor/versions.json`; artifact `native/win-layer1/assets/l1-host/vendor/dompurify/purify.min.js` |
| KaTeX | 0.16.47 | MIT | https://github.com/KaTeX/KaTeX | `native/win-layer1/assets/l1-host/vendor/katex/LICENSE`; version in `native/win-layer1/assets/l1-host/vendor/versions.json`; artifacts `native/win-layer1/assets/l1-host/vendor/katex/katex.min.js` and `katex.min.css` (+ fonts) |
| mermaid | 11.17.2 | MIT | https://github.com/mermaid-js/mermaid | `native/win-layer1/assets/l1-host/vendor/mermaid/LICENSE`; version in `native/win-layer1/assets/l1-host/vendor/versions.json`; artifact `native/win-layer1/assets/l1-host/vendor/mermaid/mermaid.min.js` |
| idiomorph | 0.9.0 | 0BSD | https://github.com/bigskysoftware/idiomorph | `native/win-layer1/assets/l1-host/vendor/idiomorph.LICENSE`; version, SHA-256 and upstream SHA-256 in `native/win-layer1/assets/l1-host/vendor/versions.json`; artifact `native/win-layer1/assets/l1-host/vendor/idiomorph.min.js` (guarded in-place streaming morph) |
| perfect-freehand | 1.2.3 | MIT | https://github.com/steveruizok/perfect-freehand | `native/win-layer1/assets/l1-host/vendor/perfect-freehand/LICENSE`; version and SHA-256 in `native/win-layer1/assets/l1-host/vendor/versions.json`; artifact `native/win-layer1/assets/l1-host/vendor/perfect-freehand/index.mjs`; the same 1.2.3 MIT package is pinned in `runtime/package.json` / `package-lock.json` for the TS/WebView2 localDo ink path (npm-installed copy, not vendored) |

`native/win-layer1/assets/l1-host/vendor/versions.json` is the local version manifest for the L1-host vendor bundle (DOMPurify also has its pinned SHA-256 there). `runtime/scripts/copy-vendor.mjs` copies the `runtime/src/vendor` floating-ui bundles, declarations, and license files into the build output.

## Optional build-time fetched dependencies (not vendored; CMake FetchContent, default OFF)

| Component | Version | License | Upstream source | Local license / provenance |
| --- | --- | --- | --- | --- |
| minhook-detours | v1.0.7 (commit `e7d5427ede9e658f1810e742822fab2936e058da`) | MIT | https://github.com/m417z/minhook-detours | Not vendored; optional CMake `FetchContent` behind `NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS` (default OFF) in `native/win-hook-driver/CMakeLists.txt`, offline-checkout override `NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR`. Upstream bundles SlimDetours and phnt (also MIT); details in `native/win-hook-driver/docs/minhook-detours-backend.md`. |

## Dynamically loaded dependencies (not vendored in this repository)

| Component | Version | License | Upstream source | Local license / provenance |
| --- | --- | --- | --- | --- |
| EyeTrax (`eyetrax` Python package) | Not pinned in this checkout (installed separately with pip) | MIT | https://github.com/ck-zhang/eyetrax | No vendored code or local license file; provenance `third_party/eyetrax-UPSTREAM.md`; loaded by the gaze sidecar |
| Interception (`interception.dll`) | Not pinned in this checkout; installed separately with its filter driver | LGPL (non-commercial) / commercial license (dual-licensed; upstream) | https://github.com/oblitum/Interception | Not vendored; no local DLL or license file in this checkout. Optional userspace DLL loaded dynamically by `native/win-layer1/src/input_backends.rs` only when `NEWTYPE_DRIVER_INJECTION=1` and the driver/library are present; unavailable and falls back to tagged SendInput otherwise |
| PDFium (`pdfium.dll`) | Not pinned in this checkout (system library or `NEWTYPE_PDFIUM_LIBRARY`) | BSD-3-Clause | https://pdfium.googlesource.com/pdfium/ (mirror: https://github.com/PDFium/PDFium) | Not vendored; no local license file or binary in git. Dynamically loaded by `pdfium-render`; selection/loading in `native/win-layer1/src/document_text.rs` |
| `pdfium-render` Rust crate | 0.9.8 | MIT OR Apache-2.0 | https://github.com/ajrcarey/pdfium-render (crate: https://crates.io/crates/pdfium-render/0.9.8) | Not vendored; no local license file in this repository. Local version pin: `native/win-layer1/Cargo.lock` (`pdfium-render` 0.9.8) and optional dependency in `native/win-layer1/Cargo.toml`; crate license metadata is MIT OR Apache-2.0 |
| sqlite-vec (`sqlite-vec` npm package + platform `vec0` extension) | 0.1.9 | MIT OR Apache-2.0 | https://github.com/asg017/sqlite-vec | Not vendored; resolved at runtime by the optional dependency `runtime/package.json` (`optionalDependencies`) and loaded through `node:sqlite` `loadExtension` in `runtime/src/hybrid-recall.ts` (graceful pure-FTS5 fallback when absent) |
| CTranslate2 (`ctranslate2` Python package; optional local NMT runtime) | 4.9.4 | MIT | https://github.com/OpenNMT/CTranslate2 | Not vendored; lazily imported by `workers/nmt/ctranslate2_worker.py` (JSONL stdio worker; TypeScript side `runtime/src/nmt-worker-client.ts`). Version/license facts in `workers/nmt/README.md`. No network or BYOK path is used. |
| SentencePiece (`sentencepiece` Python package; optional NMT tokenizer) | Not pinned in this checkout (installed separately with pip) | Apache-2.0 | https://github.com/google/sentencepiece | Not vendored; lazily imported by `workers/nmt/ctranslate2_worker.py` for tokenization only; no version is pinned in this checkout. |
| ws | 8.23.4 | MIT | https://github.com/websockets/ws | npm-installed runtime dependency pinned in `runtime/package.json` / `package-lock.json`; used by `runtime/src/web-mv3/loopback-ws-bridge.ts`; not vendored, license file in installed package |

## Algorithm attributions (independent implementations; no third-party code vendored)

| Algorithm | Attribution / license note | Local implementation |
| --- | --- | --- |
| One Euro Filter (1€ filter) | Géry Casiez, Nicolas Roussel and Daniel Vogel, "1€ Filter: A Simple Speed-Based Low-Pass Filter for Noisy Input in Interactive Systems", CHI 2012, doi:10.1145/2207676.2208639. Upstream reference https://github.com/casiez/OneEuroFilter (npm `1eurofilter` declares BSD-3-Clause). | Independent TypeScript implementation in `runtime/src/one-euro-filter.ts` (`OneEuroFilter`, `OneEuroFilter2D`, `smoothOneEuroStroke`); consumed by the EyeTrax gaze-debounce path (`ExternalGazeStreamAdapter`) and available for Spatial Ink stroke smoothing. No upstream source is vendored. |

## Notes

- Dynamic entries above are not redistributed as source in this repository. Their upstream license terms apply when the corresponding pip package or PDFium library is installed/deployed; no version is invented where the checkout has no pin or lock file.
- DOMPurify is dual-licensed **Apache-2.0 OR MPL-2.0**, not MIT. Its complete dual-license text is in `native/win-layer1/assets/l1-host/vendor/dompurify/LICENSE`.
- Optional build-time fetched entries (`minhook-detours`) exist in this checkout only when the opt-in CMake flag is enabled; they are not redistributed as source here.
- Interception is an optional dynamically loaded userspace DLL, not a Cargo dependency and not vendored or pinned in this checkout. It is OFF unless `NEWTYPE_DRIVER_INJECTION=1` is explicitly set and both the driver and DLL load; otherwise the backend reports unavailable and the typed SendInput fallback remains.
- Algorithm attribution entries record independent implementations of published algorithms, not vendored third-party code; the referenced upstream license applies to upstream code only.
- The repository's root [`LICENSE`](LICENSE) is MIT, Copyright (c) 2026 wqty123. This notice file does not alter any third-party license above.
