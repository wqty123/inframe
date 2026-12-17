# WorkBuddy Salvage Handoff (for Devin / Newtype Integration)

This branch consolidates the **verified salvageable modules** from WorkBuddy's retired stack (`8387e05`, PRs #34, #36, #38, #39, #41, #43–#61 — all closed) so Devin can cherry-pick/integrate them cleanly into the Newtype unified runtime (`PR #42`).

## Included Files (7 Salvaged Modules)

### Ready to Integrate Directly
1. `runtime/src/mcp.ts` — Official `@modelcontextprotocol/server` + `@modelcontextprotocol/node` bridge for the 4 universal primitives (`inframe.observe`, `inframe.paint`, `inframe.act`, `inframe.recall`) with strict IPv4 loopback + Host/Origin validation.
2. `runtime/src/acp.ts` — Full ACP v1 client (`initialize`, `session/new` with MCP injection, `session/prompt`, `session/cancel`, fail-closed `session/request_permission`).

### Integrated with Surgical Fixes Already Applied Here
3. `native/win-layer1/src/host.rs` — Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), QPC handshake, `RtlGetVersion` OS build detection, Per-Monitor-V2 DPI awareness.
   - **Fixed here**: Added `FreeLibrary(ntdll)` in `os_build_number()` to prevent handle refcount leak; fixed `enable_dpi_awareness()` to return `true` on `ERROR_ACCESS_DENIED` (already DPI-aware).
4. `native/win-layer1/src/frame.rs` — Pagefile-backed `SharedFrame` + `DuplicateHandle` cross-process zero-copy handoff + `FrameProbe`.
   - **Fixed here**: Added `MAX_LIVE_FRAMES = 64` cap in `FrameRegistry::create()` to prevent unbounded pagefile/handle leaks.
5. `runtime/src/layerfs.ts` — Spatial LayerFS (`node:sqlite`, WAL + `locking_mode = EXCLUSIVE`, content-addressed SHA-256 commits, LWW hot state, optimistic locking `writeState`, paged `history_blobs`).
   - **Fixed here**: Replaced `Math.max(..., ...commit.changes.map(...))` spread in `SpatialWorkspace.restore()` with an iterative max loop to prevent call-stack overflow on large histories.

### Clean Skeletons (Wire Carefully During Integration)
6. `runtime/src/overlay-sync.ts` — Diff-batch overlay synchronization (`NativeOverlaySyncer`).
7. `runtime/src/spatial.ts` — Stateful spatial object graph (`SpatialObjectGraph`).
   - **Integration note**: Do **not** blindly copy WorkBuddy's `surface.ts` without fixing its two bugs: (a) `resolveAnchoredRect` multiplied UIA `0..100` `VerticalScrollPercent` directly by `clientRect.height`, and (b) `samplePaperBackground`/`estimateMargins` indexed 3-byte RGB instead of 4-byte BGRA8. Also deduplicate `arrangeObjects` between `layerfs.ts` and `spatial.ts`.

## Explicitly Discarded from WorkBuddy (DO NOT MERGE)
- `native/game-overlay/`, `native/win-layer1/src/hook.rs`, `dx11/dx12/gl3_fixture.rs` — Violates #63 (no game DLL injection).
- `runtime/src/{local-engine,translation-pipeline,local-cache,local-benchmark}.ts` — Violates universal core policy (no hardcoded translation pipelines).
- `native/frame-node/` — Fake zero-copy (copies 16MB twice via `.to_vec()` + `napi_create_buffer_copy` instead of `napi_create_external_buffer`).
- `native/win-layer1/src/prewarm.rs` — 16MB scalar hash per frame + full-desktop UIA crawl on ROI prewarm (caused 2,913ms cold latency) + integer-division bug in `sample_background`.
- `native/win-layer1/src/ai/{gaze.rs,directml.rs,onnx_inspect.rs}` — Fabricated ONNX contracts + hand-rolled Protobuf parser/generator (`tiny_onnx`); violates #62/#63.
- `native/win-layer1/src/l0.rs` — 30-line hardcoded stub.
- `native/win-layer1/src/{overlay.rs,sense.rs,act.rs,input.rs,anchor.rs,ai/sherpa.rs}` — Only reference ideas (32bpp `ULW_ALPHA`, `WDA_EXCLUDEFROMCAPTURE`, DWM chrome-free, `sherpa-onnx` C API); do **not** copy verbatim due to per-frame 16MB DIB allocation, GDI alpha holes on black text, WGC 32MB/frame copies, `GetWindowRect` vs `DWMWA_EXTENDED_FRAME_BOUNDS` mismatch, unbounded `EVENT_OBJECT_LOCATIONCHANGE` storm, and `sherpa.rs` missing `utterance_offset_ms` on utterance #2+.
