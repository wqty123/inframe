# RFC: Native pure-Rust math and Mermaid rendering evaluation (RaTeX / mermaid-rs-renderer)

> **ARCHIVED — 历史评估记录（Archived banner，不再维护）**
> 本文的基线、候选与评估结论是当时快照，仅作追溯保留，**原文不删、不再更新**；不代表当前主线状态或已采用实现。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）；当前结构与状态请以 [`docs/architecture.md`](../architecture.md) 与 [`README.md`](../../README.md) 为准。

- **Status:** Proposed evaluation — no implementation in this change
- **Date:** 2026-12-31
- **Baseline:** `main @ eb7ea5683be2ff5563263162011c780b0e5f9127`
- **Tracking:** #342
- **Baseline note:** `cc4b148` plus later merged #348 (durable transform cache), #352 (`HwndLifecycleBus`) and #353 (host CSS guard-test extraction); those are runtime/CI changes and the math/Mermaid vendor facts below are unchanged.
- **Scope:** documentation only. **No Cargo command was run and no crate was compiled, linked, or benchmarked for this RFC.**

## 1. Question and verdict

Can the MIT pure-Rust renderers `erweixin/RaTeX` and `1jehuang/mermaid-rs-renderer` (`mmdr`) replace or augment the
WebView2-hosted KaTeX / Mermaid rendering path in `native/win-layer1`?

| Candidate | Verdict | Recommended next step |
| --- | --- | --- |
| **RaTeX** (`ratex-*` 0.1.16) | **GO for a bounded, opt-in math parity spike**; not a default swap | Phase 1, behind a Cargo feature and beside KaTeX, after the Phase 0 gates pass |
| **mermaid-rs-renderer** (`mmdr` 0.3.1) | **CONDITIONAL GO for an opt-in pilot** of simple SVG diagrams; do **not** replace Mermaid 11.17.2 yet | Phase 2, `default-features = false`, allowlisted diagram types only |

Both crates are MIT at the crate level. RaTeX additionally bundles KaTeX fonts under **SIL OFL 1.1** (see §3.2), and neither
candidate has been tested on this repository's **Windows GNU** toolchain. Facts below were fetched on 2026-12-31 from
the crates.io API v1, GitHub REST API, the published crate tarballs and the repository at the stated baseline. Upstream
benchmarks are quoted as upstream claims and were **not** reproduced here.

## 2. Current WebView2 baseline (what would be replaced or augmented)

The baseline host is `native/win-layer1/assets/l1-host/host.js` plus its vendor directory:

- Vendored versions (`vendor/versions.json`): **KaTeX 0.16.47**, **Mermaid 11.17.2**, **DOMPurify 3.2.4**
  (Apache-2.0 OR MPL-2.0).
- Measured sizes in the checked-out tree (1 KiB = 1024 bytes): `vendor/` totals **4,083.2 KiB**;
  `mermaid.min.js` is **3,488.9 KiB**, `katex.min.js` **266.1 KiB**, the KaTeX
  `fonts/` directory **253.7 KiB** (all `.woff2`), and DOMPurify **21.7 KiB**.
- **KaTeX path:** delimiter/segment parsing, a source deny list (`KATEX_FORBIDDEN_COMMAND_RE`), control
  character rejection, `KATEX_MAX_TEX_CHARS = 4096`, a 128-entry / 64 KiB-HTML cache,
  `katex.renderToString` followed by DOMPurify allow-list sanitization, and plain-text fallback.
  The vendor JS is lazy-loaded the first time math is present.
- **Mermaid path:** lazy-loaded `mermaid.min.js`; `mermaid.initialize` uses
  `securityLevel: 'strict'`, `maxTextSize: 60000`, `maxEdges: 500`,
  `htmlLabels: false`; the host payload is capped at 64 KiB, rendering has a 4,000 ms timeout, and the
  returned SVG goes through the host's SVG allow-list sanitizer.
- The WebView2 host is still needed for the overlay UI. These candidates would move the **math/Mermaid renderers out of
  JavaScript and the DOM**, not remove WebView2 from win-layer1.

## 3. RaTeX

### 3.1 Repository and release metadata

| Fact | Value | Source |
| --- | --- | --- |
| Repository | `erweixin/RaTeX`, default branch `main` | GitHub REST `/repos/erweixin/RaTeX` |
| Latest crate version | **0.1.16**, published **2026-11-16** (crates.io version `license = "MIT"`) | crates.io API |
| Latest GitHub release | `v0.1.16`, **2026-11-16** | GitHub releases API |
| Stars / forks / open issues | **1,639 / 105 / 29** | GitHub API (fetched 2026-12-31) |
| Created / last push | 2026-03-10 / 2026-12-29 | GitHub API |
| Latest commit | `f04aba5e4f4295220198c65556af898db7f71f7c`, 2026-12-29, "Merge pull request #215 from whitel1/feat/mbox" | GitHub commits API |
| Downloads (examples) | `ratex-layout` 986,949; `ratex-types` 992,519; `ratex-svg` 242,845; `ratex-render` 139,622 | crates.io API |
| Declared requirements | README: **Rust 1.70+**; workspace `edition = "2021"` | README / workspace `Cargo.toml` |
| Platform release assets | Windows binaries are **`x86_64-pc-windows-msvc` and `aarch64-pc-windows-msvc` only** | release v0.1.16 assets |

**Crate-name trap:** the crates.io crate named `ratex` is **0.0.1 "RaTeX - placeholder"** (231 downloads).
The engine lives in the `ratex-*` family at **0.1.16**; do not add the placeholder crate.

### 3.2 License — MIT plus OFL fonts

- crates.io metadata for the 0.1.16 family reports `license = MIT`.
- The repository `LICENSE` is the MIT text **plus an appended notice**: bundled
  `KaTeX_* .ttf/.woff/.woff2` fonts are **not** under MIT; they are **SIL Open Font License 1.1** (see the
  repository `THIRD_PARTY_NOTICES.txt` and `licenses/`). GitHub's license API consequently
  reports `NOASSERTION` / "Other" for the repository.
- `ratex-katex-fonts` 0.1.16 (the optional `embed-fonts` payload) advertises
  `license = MIT` in crates.io metadata; its crate_size is **274,966 bytes**.
- If `embed-fonts` is enabled, the OFL font notice must be added to Newtype's third-party notices and
  reviewed before shipping.

### 3.3 Crates, features and dependency surface (published 0.1.16 manifests)

| Crate | Direct normal dependencies | Features (relevant) | crate_size |
| --- | --- | --- | --- |
| `ratex-layout` | `ratex-font`, `ratex-parser`, `ratex-types`, `serde_json` | `default = ["mhchem"]`; `mhchem` | 116,844 B |
| `ratex-svg` | `ratex-types` (required); optional `ab_glyph 0.2`, `base64 0.22`, `ratex-font`, `ratex-font-loader`, `ratex-katex-fonts`, `ratex-layout`, `ratex-parser`, `ratex-unicode-font` | `default = ["mhchem"]`; `standalone`; `embed-fonts`; `cli`; `mhchem` | 24,267 B |
| `ratex-render` | `ab_glyph 0.2`, `png 0.17`, `tiny-skia 0.11`, `ttf-parser 0.25`, `ratex-font`, `ratex-font-loader`, `ratex-layout`, `ratex-parser`, `ratex-types`, `ratex-unicode-font`, `serde_json`; optional `ratex-katex-fonts` | `default = ["mhchem"]`; `embed-fonts`; `mhchem` | 46,425 B |
| `ratex-parser` | `ratex-font`, `ratex-lexer`, `ratex-types`, `regex-lite 0.1`, `serde 1.0` (derive), `serde_json`, `thiserror 1.0`, `unicode-normalization 0.1.25`; optional `fancy-regex 0.20`, `regex 1.11` | `default = ["mhchem"]` | — |

The inspected published sources (`ratex-layout`, `ratex-svg`, `ratex-render`,
`ratex-parser`, `ratex-font`, `ratex-katex-fonts`) contain **no `build.rs`**
and no `cfg(windows)` or direct `winapi`/`windows::` branches. That is a useful
signal for Windows GNU, **not proof**: upstream CI has no Windows job (zero "windows" occurrences in its `ci.yml`),
and the only prebuilt Windows artifacts are MSVC. A Windows GNU compile/link is a mandatory Phase 0 result.

### 3.4 API and output format

The public pipeline is stage-separated (parsing, layout, display list, output):

~~~rust
let nodes = ratex_parser::parse(tex)?;
let tree = ratex_layout::layout(&nodes, &ratex_layout::LayoutOptions::default());
ratex_layout::validate_layout(&tree)?;
let display: ratex_types::display_item::DisplayList = ratex_layout::to_display_list(&tree);
let svg: String = ratex_svg::render_to_svg(&display, &ratex_svg::SvgOptions::default());
let png: Result<Vec<u8>, String> = ratex_render::render_to_png(&display, &ratex_render::RenderOptions::default());
~~~

- A `DisplayList` is `{ items: Vec<DisplayItem>, width, height, depth }`; `DisplayItem` is one of
  `GlyphPath`, `Line`, `Rect`, `Path` — absolute coordinates "ready for platform renderers".
  It is also serde-serializable.
- `SvgOptions` defaults: `font_size 40, padding 10, stroke_width 1.5, embed_glyphs false, font_dir ""`.
  With defaults the SVG uses `<text>` elements that depend on KaTeX CSS/webfonts. A self-contained SVG needs the
  `standalone` feature plus `embed_glyphs = true` (font files via `font_dir` or `embed-fonts`).
- `RenderOptions` defaults: `font_size 40, padding 10, background Color::WHITE, font_dir "", device_pixel_ratio 1.0`;
  `render_to_png` returns `Result<Vec<u8>, String>`. The PNG path caps its canvas at **16,777,216 pixels**
  (`MAX_PNG_PIXELS`, 64 MiB before PNG encoding).
- Resource limits exist: `ratex_layout::validate_layout` and `MAX_LAYOUT_OUTPUT_ITEMS`. Callers should enforce them
  plus the host's existing input caps.
- Other outputs in the same family: `ratex-pdf`, `ratex-cairo`, FFI/WASM. There is **no
  HTML/DOM/React output**; a host that wants DOM would consume SVG or a raster image.
- Font mismatch to plan for: RaTeX's `font_dir` expects **KaTeX `.ttf`** files, while the current
  `vendor/katex/fonts/` ships only `.woff2` (253.7 KiB). A native path must bundle TTF fonts or use
  `embed-fonts` (OFL notice) instead of reusing today's webfonts.

### 3.5 Coverage and risk notes (upstream claims)

- Repository description: **">99.5% KaTeX syntax coverage"**. That is a project claim; this RFC did not run its support
  table or the repository's golden comparisons.
- The README lists known KaTeX differences: `\includegraphics` unsupported; `\htmlClass`/`\htmlData`/`\htmlId` not
  equivalent; `\htmlStyle` partial; some formulas still score below 1.0 in its support/golden-ink comparisons.
- The release is 0.1.x and the workspace is still moving quickly (latest commit 2026-12-29, 43 days after the 2026-11-16 release).
- Security posture is better than an HTML path by construction (no HTML/DOM generation), but input limits and SVG output
  sanitization (for host insertion) are still required; do not pass untrusted TeX through without endpoints.

## 4. mermaid-rs-renderer (mmdr)

### 4.1 Repository and release metadata

| Fact | Value | Source |
| --- | --- | --- |
| Repository | `1jehuang/mermaid-rs-renderer`, default branch `master` | GitHub REST API |
| Latest crate version | **0.3.1**, published **2026-07-06** (`license = MIT`) | crates.io API |
| Latest GitHub release | `v0.3.1`, 2026-07-06 | GitHub releases API |
| Stars / forks / open issues | **1,862 / 126 / 76** | GitHub API (fetched 2026-12-31) |
| Created / last push | 2026-01-22 / 2026-10-04 | GitHub API |
| Latest commit | `3726ccbffe0e8032361eb9668694b24f77858060`, 2026-09-07, "Add optional renderer-neutral native vector scene API" | GitHub commits API |
| Downloads | **527,789** total, **380,807** recent | crates.io API |
| Manifest | `edition = "2024"`; no `rust-version` declared | published `Cargo.toml` |
| README maturity note | "This library is under active early development. Visual output quality is improving rapidly but may not yet match mermaid-cli in all cases." | README |

License is **MIT** in crates.io metadata, the root `LICENSE`, and GitHub's license API.

### 4.2 Features, dependencies, API, output

- Default features are **`["cli", "png"]`**; `cli` adds `clap 4.6.1`, `png` adds
  `resvg 0.47.0` and `usvg 0.47.0`. A library-only integration should set
  **`default-features = false`** to avoid the CLI and the second rasterizer stack.
- Non-optional direct dependencies: `anyhow 1.0`, `fontdb 0.23`, `json5 1.3`,
  `once_cell 1.21.4`, `regex 1.12`, `serde 1.0` (derive), `serde_json 1.0`,
  `thiserror 2.0`, `ttf-parser 0.25`. (Develop-only: `criterion 0.8`.) The crate
  `crate_size` is **552,278 bytes**.
- The crates.io 0.3.1 feature table only has `cli` and `png`; the `scene` feature and the
  renderer-neutral vector scene API exist on `master` after 0.3.1 (commit `3726ccb`, 2026-09-07) — they are
  **not in the published 0.3.1 release**.
- API (from the published `src/lib.rs`):

~~~rust
let svg: anyhow::Result<String> = mermaid_rs_renderer::render(input);
let svg = mermaid_rs_renderer::render_with_options(input, RenderOptions::default())?;

// stage API
let parsed = mermaid_rs_renderer::parse_mermaid(input)?;
let theme = Theme::modern();
let layout = compute_layout(&parsed.graph, &theme, &LayoutConfig::default());
let svg = render_svg(&layout, &theme, &LayoutConfig::default());
~~~

- `RenderOptions { theme: Theme, layout: LayoutConfig }`; defaults are `Theme::modern()` +
  `LayoutConfig::default()`; builders include `mermaid_default()`, `with_node_spacing`,
  `with_rank_spacing`, `with_preferred_aspect_ratio`. There is also `render_strict` and
  `measure_svg_dimensions`.
- Output is an **SVG `String`**. PNG (`write_output_png`) exists only behind the `png` feature; there is no
  HTML/foreignObject output. The README lists **23 diagram types** (Flowchart, Sequence, Class, State, ER, Pie, XY,
  Quadrant, Sankey, Gantt, Timeline, Journey, Kanban, C4, Block, Architecture, Requirement, Mindmap, Git Graph, ZenUML,
  Packet, Radar, Treemap) and styling via `classDef`, `class`, `:::`, `style`, `linkStyle`, `%%{init}%%`.
- Upstream benchmarks say "100–1400x faster than mermaid-cli" (e.g. flowchart 4.49 ms vs 1,971 ms, Intel Core Ultra 7
  265V / Linux 6.18.7 / mermaid-cli 11.4.2 via Puppeteer). **These compare a native process against mermaid-cli's
  Chromium startup and are not a measurement of the already-loaded in-page Mermaid path in our host.**

### 4.3 Windows evidence and risk notes

- Upstream CI has a `platform` matrix on **`macos-latest` and `windows-latest`**, running
  `cargo test --locked --all-features --lib --bins --tests --examples` and
  `cargo test --locked --no-default-features --lib`. This is real Windows (MSVC) coverage, **not Windows GNU coverage**.
- The published crate has no `build.rs` and no `cfg(windows)` branch in its source. Still, the GNU
  toolchain/link step must be proven locally in Phase 0.
- The README's own "active early development" note, the 76 open issues, and the gap between latest release (0.3.1,
  2026-07-06) and latest commit (2026-09-07) mean the visual output is not a drop-in parity guarantee for Mermaid 11.17.2.
- Potential dependency duplication: `native/win-layer1/Cargo.lock` already pins `resvg 0.44.0`, `usvg 0.44.0`,
  `fontdb 0.22.0`, `ttf-parser 0.24.1`, `tiny-skia 0.11.4`. The candidate asks for
  `fontdb 0.23`/`ttf-parser 0.25` (and, with `png`, `resvg/usvg 0.47`). Plan for
  parallel versions and measure the binary/compile delta in the spike; do not enable `png` without that measurement.

## 5. Side-by-side against the current host path

| Dimension | Current WebView2 path | RaTeX 0.1.16 | mermaid-rs-renderer 0.3.1 |
| --- | --- | --- | --- |
| License | KaTeX MIT; Mermaid MIT; DOMPurify Apache-2.0 OR MPL-2.0 | MIT code **+ OFL 1.1 KaTeX fonts** | MIT |
| Maturity | Vendored upstream releases (KaTeX 0.16.47, Mermaid 11.17.2), proven in-repo | 0.1.x, active; 29 open issues | 0.3.1, README says early development; 76 open issues |
| Windows CI | current repo CI (Windows) covers host scripts and Rust tests, not these vendor crates | **no Windows job**; MSVC-only prebuilt binaries | **windows-latest (MSVC)** CI matrix |
| Output | HTML DOM after KaTeX; SVG DOM after Mermaid | DisplayList -> SVG/PNG/PDF/C-ABI/WASM; no HTML | SVG string; PNG via optional png feature |
| Security boundary | source deny-list + DOMPurify allow-list; Mermaid strict mode + SVG allow-list | no HTML, but TeX bomb/SVG size/font inputs still need limits | SVG from untrusted labels still needs allow-list sanitization + caps |
| Bundle / compile | ~4.08 MiB of vendored JS/CSS/fonts already in the host bundle | adds Rust crates (+274,966 B font crate if embed-fonts); unmeasured | adds ~552 KB crate source (+deps); unmeasured; default features bring CLI + resvg/usvg 0.47 |
| Fit today | baseline behavior and acceptance tests | strongest candidate for math; parity spike needed | plausible for simple graphs only; parity/theme/security gates first |

Nothing above establishes a performance win on our host: the upstream Mermaid benchmark is versus
spawning `mermaid-cli`, while our Mermaid is already loaded in WebView2. We did not measure in-host render time.

## 6. Phased adoption recommendation

### Phase 0 — offline gates (before any production dependency)

1. When the shared Cargo lock is free, build a **feature-gated, throwaway spike** with the repository's
   **windows-gnu** toolchain, locked dependencies, and the exact versions named here; record compile time and binary size.
   Do not enable `mermaid-rs-renderer` default features; verify whether duplicate `resvg/usvg/fontdb/ttf-parser`
   versions appear in `Cargo.lock`.
2. Run a **parity corpus** through both paths: every existing KaTeX/Mermaid host fixture and representative real
   documents. Gate on rendered bounds/ink/text and the existing security contract tests (KaTeX deny-list/control
   characters, Mermaid allow-list/strict-mode limits). No gate may be waived by an upstream speed claim.
3. Legal/third-party review: add RaTeX's **SIL OFL 1.1** KaTeX-font notice to `THIRD_PARTY_NOTICES.md` if
   `embed-fonts`/bundled TTFs are used; keep the MIT code attribution. Confirm exact crate pinning and license files.
4. Decide the host bridge on evidence: RaTeX DisplayList/SVG/PNG output; `mermaid-rs-renderer` SVG string. Both must still
   pass through the host's existing sanitizer and input-size limits.

**Stop here if the Windows GNU build or corpus/security gates fail.** Keep WebView2 KaTeX/Mermaid as the default.

### Phase 1 — RaTeX math pilot (opt-in, beside KaTeX)

- Add `ratex-parser`, `ratex-layout`, and one output crate (`ratex-svg` with `standalone`/`embed-fonts`, or
  `ratex-render` for PNG) behind a separate Cargo feature with **exact** version pins. Start with the existing small math
  subset; do not accept arbitrary TeX without the current KATEX_MAX_TEX_CHARS / control-character / forbidden-extension
  policy.
- Use `ratex_layout::validate_layout` and bounded output checks; mirror the KaTeX cache/fallback behavior. Keep
  `katex.renderToString` as the default and fall back on any parse/layout error or unsupported syntax.
- Handle fonts explicitly: the current `.woff2` vendor set is not the `.ttf` set RaTeX's `font_dir` documents;
  choose bundled TTF (OFL notice) or use the embedded-font feature.
- Require parity evidence on current math fixtures, including formula-heavy PDF pages, before making it reachable by
  default. Record a rollback switch.

### Phase 2 — mermaid-rs-renderer pilot (opt-in, simple diagrams only)

- Add `mermaid-rs-renderer = { version = "=0.3.1", default-features = false }` behind a second feature. Use
  `render`/`render_with_options` (or the stage API) only for allow-listed diagram types; leave Mermaid
  11.17.2 as the fallback for unsupported syntax, complex themes, and any parse error.
- Do not enable `png`/`cli`; the host consumes SVG. Re-run the existing Mermaid SVG sanitizer and the
  64 KiB / maxEdges / timeout limits before inserting any output. Confirm theme mapping (host neutral/dark vs
  `Theme::modern()`/`mermaid_default()`) and the centering regression tests.
- Pin 0.3.1; a `scene`/vector-scene API is only on master after 0.3.1 and must not be assumed until a release.
- Keep the WebView2 Mermaid path until a fixture comparison passes; the upstream "early development" note and 76
  open issues make a default swap premature.

### Phase 3 — promote only after real-desktop acceptance

Make either renderer default only after the Issue #323 physical-desktop acceptance gates, DPI/multi-monitor behavior,
overlay latency, and the security/conformance corpus all pass. Treat vendored JS removal as a later, separately
reversible step with a fallback. Otherwise keep the current host path and record the failed gate here.

## 7. Evidence sources (fetched 2026-12-31)

- crates.io API v1: `/api/v1/crates/ratex-layout`, `ratex-svg`, `ratex-render`,
  `ratex-parser`, `ratex-font`, `ratex-katex-fonts`, `ratex-types` and `mermaid-rs-renderer`;
  per-version `/versions`, `/dependencies`, and `/download` tarballs (0.1.16 / 0.3.1).
- GitHub API / repository files: <https://github.com/erweixin/RaTeX> (README, LICENSE, workspace Cargo.toml,
  `.github/workflows/ci.yml`, release `v0.1.16` assets, commits); <https://github.com/1jehuang/mermaid-rs-renderer>
  (README, LICENSE, Cargo.toml, `src/lib.rs`, `.github/workflows/ci.yml`, release `v0.3.1`, commits). GitHub's license
  endpoint returned `NOASSERTION` for RaTeX and `MIT` for mermaid-rs-renderer.
- Local baseline files: `native/win-layer1/assets/l1-host/vendor/versions.json`,
  `native/win-layer1/assets/l1-host/host.js` (limits and render settings), the vendor directory sizes,
  `native/win-layer1/Cargo.toml` and `Cargo.lock` (existing resvg/usvg/fontdb/ttf-parser versions).
- **Not verified here:** Windows GNU compile/link, compile-time/binary-size delta, in-host performance, or the full
  KaTeX/Mermaid conformance corpus. Those are Phase 0 evidence requirements, not assumptions.
