# PDFium live closure for `layer1.documentVectors` (Refs #374, Refs #323)

This directory records the live closure for the native PDF vector source
producer.  The first pass ran without Cargo against the pre-correction release
executable and found the empty clip-handle defect.  After the correction landed
and the exclusive Cargo slot was granted, the Release executable was rebuilt and
the same deterministic fixture/validator passed all 79 checks.

## Guardrails

- The first pass used no `cargo` or `rustc` command.  The post-correction rebuild
  used standard Cargo with `CARGO_BUILD_JOBS=1` and the shared
  `CARGO_TARGET_DIR`; it was the only Cargo build in the slot.  A host-only GNU
  linker `WaitOnAddress` wrapper shim outside the repository was supplied via
  `RUSTFLAGS` because this Windows image needs it for freshly linked Rust
  executables.
- The DLL lives only in the external cache `D:\newtype-cache\pdfium`; it is not
  tracked by Git.  The fixture and reports below are small text artifacts.
- The isolated run did not use port `39272`, did not touch the forbidden paths,
  and refused to start when any pre-existing `win-layer1.exe` or
  `\\.\pipe\newtype-layer1-v2` was present.

## Pinned PDFium download

- Upstream: <https://github.com/bblanchon/pdfium-binaries/releases/tag/chromium/8244>
- Release name: PDFium 162.0.8244.0 (published 2026-12-29T09:27:24Z)
- Downloaded asset: `pdfium-win-x64.tgz` (4,169,121 bytes)
  - SHA-256 `10b05c6add7e0cdc5d675321b794215356c3ec48bff410c673d62a83538b798b`
  - This matches the GitHub release asset digest.
- Extracted `bin\pdfium.dll` and copied it to `D:\newtype-cache\pdfium\pdfium.dll`
  - Size 7,876,608 bytes; PE machine `0x8664` (x64).
  - SHA-256 `f8cea576810eeec19bb58c26a9119759c50d9e418d6be39057e6b1437ef7f760`.
  - 472 PE exports, 115 of them `FPDF_*`; verified names include `FPDF_InitLibrary`,
    `FPDF_LoadDocument`, `FPDF_LoadMemDocument64`, `FPDFPage_CountObjects`,
    `FPDFPageObj_GetBounds`, `FPDFPageObj_GetClipPath`, `FPDFClipPath_CountPaths`,
    `FPDFPath_GetPathSegment`, `FPDFPageObj_GetFillColor`, and
    `FPDFTextObj_GetText`.
- `VERSION` (extracted): `MAJOR=162`, `MINOR=0`, `BUILD=8244`, `PATCH=0`.
- `revinfo.json` pdfium revision: `2be387ab2df44893ceeafda0a692c20c48bad941`.
- `args.gn`: `is_debug=false`, `target_cpu="x64"`, `is_component_build=false`,
  `pdf_enable_v8=false`, `pdf_enable_xfa=false`, `pdf_is_standalone=true`.
- License files shipped in the archive: wrapper `LICENSE` (MIT, Copyright
  2014-2025 Benoit Blanchon), PDFium `licenses/pdfium.txt` (BSD-3-Clause), and
  third-party notices under `licenses/`.  They remain in the external cache.
- The earlier `pdfium-render` Cargo build outputs named `pdfium_render.dll` are
  not PDFium: their export tables contain 0 `FPDF_*` names (Rust cdylib artifacts).
  They were excluded.

The local verification script checks the pinned DLL SHA-256, x64 PE machine,
loads it with `ctypes.WinDLL`, checks the required export names, calls
`FPDF_InitLibrary`/`FPDF_DestroyLibrary`, and reads `VERSION`/`revinfo.json` from
the same cache directory.

## Fixture and validator

- [make_pdfium_vector_fixture.py](make_pdfium_vector_fixture.py) deterministically
  writes [fixtures/pdfium-live-closure.pdf](fixtures/pdfium-live-closure.pdf)
  (2,229 bytes; SHA-256
  `f6deffb9e1d13f8ba53eb3b6cfb83bf375848305f071e45b9ec4566dde2405b0`).  Running
  the generator twice is byte-identical (`--check`).
- Page 0: `/MediaBox [0 0 300 400]`, `/CropBox [20 30 280 380]`, `/Rotate 90`;
  four text objects (title, two-column text, formula-like `formula: f(x) = x^2`),
  a translated fill+stroke rectangle, cubic Bezier curves with an even-odd fill,
  a stroke-only polyline, a clipped fill, and a 2x2 DeviceRGB image.
- Page 1: unrotated 240 x 320 page with text, a self-intersecting even-odd star,
  and a stroke-only line.  Its crop box is absent, so the runtime defaults it to
  the media box.
- [validate-pdfium-live-closure.py](validate-pdfium-live-closure.py) starts an
  isolated `win-layer1.exe` with `NEWTYPE_PDFIUM_LIBRARY` pointed at the pinned
  DLL, waits for the named pipe, calls `layer1.documentVectors` for both pages,
  checks the structured source against the fixture's expected geometry and
  styles (and negative `-32602`/`-32050` paths), then sends `layer1.shutdown`.
  It refuses to run if a daemon or pipe already exists and checks that its own
  process exited and left no `win-layer1.exe` behind.

## Pre-correction release-exe observation (historical)

Run:

```powershell
py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py \
  --report native/win-layer1/scripts/fixtures/pdfium-live-closure-prefix-report.json
```

Observed with the then-current release binary:

- `D:\newtype-cache\cargo-target\release\win-layer1.exe`
  - 9,275,392 bytes; SHA-256
    `743af359eb31555b1fb4c159300441bce7c85e18b5b6049c7245a78eb847f901`
    (mtime 2027-01-01T23:57:45Z); it contains the `layer1.documentVectors` method.
- Startup to pipe: 816.4 ms; page-0 RPC 24.0 ms; page-1 RPC 6.0 ms; daemon exit 0;
  after shutdown no `win-layer1.exe` PID remained.
- `documentHash` equals `sha256:<file SHA-256>`; page count, media/crop boxes,
  rotation 90, all four text objects and their fill colors, the page-1 text,
  and the image bounds are returned correctly.
- **All path objects (page 0 indices 4,5,6 and page 1 indices 2,3) came back as
  `unsupported`** with `sourceKind: "path"` and reason `clipping path is not
  represented by PdfVectorPageSource; use a raster fallback`.  Object 7 is the
  only fixture object that actually has a non-empty clip path.
- Result: 72 checks passed, 7 failed; all failures name the clipped-path
  misclassification (kinds/order and the three paths whose geometry/style could
  not be asserted because they were not emitted).  See
  [fixtures/pdfium-live-closure-prefix-report.json](fixtures/pdfium-live-closure-prefix-report.json).
- Negative RPC checks passed: missing `pageIndex` -> `-32602`;
  `pageIndex: 2` -> `-32050` (`out of range`); `maxObjects: 1` -> `-32050`
  (`maxObjects`).

## Root cause and corrected predicate

`FPDFPageObj_GetClipPath` returns a non-null handle for every page object, even
when the clip path is empty (`FPDFClipPath_CountPaths` returns -1/0).  The
producer's old predicate `object.get_clip_path().is_some()` therefore classified
every path as clipped.  The correction in this branch is:

```rust
if object.get_clip_path().is_some_and(|clip| !clip.is_empty()) {
```

This keeps the genuinely clipped object (page 0 index 7) as `unsupported` while
letting the three unclipped paths and both page-1 paths be emitted.  The live
assertions already encode that post-correction expectation (page 0: 9 objects =
4 text, 3 path, 1 unsupported, 1 image; page 1: 2 text, 2 path).

The pre-correction release executable produced the 7 failures above.  The
corrected predicate was rebuilt into the Release executable described below and
passed all 79 checks.  The failing pre-correction report remains as historical
evidence; it is not a green closure report.

## Post-correction rebuild and green rerun (2027-01-02)

- Rebuilt from `origin/main@c8d79f5` with standard Cargo:
  `CARGO_BUILD_JOBS=1`, `CARGO_TARGET_DIR=D:\newtype-cache\cargo-target`,
  `cargo build --release --locked --bin win-layer1` (the host-only GNU
  `WaitOnAddress` linker shim noted above is outside the repository).
- Rebuilt `D:\newtype-cache\cargo-target\release\win-layer1.exe`: 9,251,840
  bytes; SHA-256
  `62723bfc56fb96aedfc4fe816903eff21a3bde38609d759d63d81533e44b3ad8`,
  mtime 2027-01-02T01:18:00Z.
- `py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py` returned
  `pass: true`: **79 checks passed, 0 failed**.  Startup to pipe 1,469.3 ms;
  page-0 RPC 30.2 ms; page-1 RPC 5.7 ms; negative RPCs completed in 5.7-6.9 ms;
  the daemon exited 0 and `afterPids` was empty.
- Source now has the intended shape: page 0 has 9 objects (4 text, 3 path,
  1 genuine-clip unsupported, 1 image) and page 1 has 4 objects (2 text, 2 path),
  including the translated rectangle, grouped cubic Beziers, even-odd fills,
  stroke-only geometry, and unchanged text/image records.
- Green report: [fixtures/pdfium-live-closure-report.json](fixtures/pdfium-live-closure-report.json).
