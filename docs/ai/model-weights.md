# AI model weights (P2) — contracts, acquisition and the blocking dependency

The daemon ships **no model weights**. `native/win-layer1/src/ai.rs` (`src/ai/*.rs`) implements
the preprocessing / post-processing for all three P2 pipelines and runs them against a
`ModelHost` (`DirectMlModelHost` with the `onnx-directml` cargo feature, or the fail-closed
stub without it). Real inference additionally needs ONNX files that satisfy the builtin
`ModelRegistry` contracts below. This document records exactly what is missing and how to
supply it, so the gap is an explicit dependency rather than an unknown.

## How weights are loaded

1. **Startup autoload** — set `INFRAME_AI_MODEL_DIR` before starting the daemon (or
   `NativeLayer1Client`). `AiService::new` scans that directory once and tries to load every
   registry model it finds:
   - `dir/<model_id>.onnx` (nested, e.g. `dir/openseeface/track.onnx`), or
   - `dir/<model_id with '/' replaced by '_'>.onnx` (flat, e.g. `dir/openseeface_track.onnx`).
   The result is reported by `ai/status` under `autoload`:
   `{ envVar, dir, loaded: [modelId], errors: [{ modelId, code, message }], missing: [modelId] }`.
   Failures never abort startup — the daemon stays up and the affected model stays unloaded.
2. **Explicit load** — `ai/load-model { modelId, modelPath }` loads any file at any time and
   returns `{ modelId, loadedModels }`. Errors are typed: `MODEL_NOT_FOUND` (unknown id),
   `INVALID_INPUT` (missing file / payload), `BACKEND_UNAVAILABLE` (stub build),
   `BACKEND_ERROR` (ONNX Runtime or graph failure).
3. **Inference** — `ai/gaze`, `ai/segment` (and the ASR final-hypothesis path) call the loaded
   session. With no weights loaded they fail closed with `MODEL_NOT_FOUND`; `ai/elements`
   (NMS / top-k post-processing of raw detections) and the energy-VAD segmentation in
   `ai/asr/*` work without any model.
4. **Offline contract validation** — `ai/validate-model { modelId, modelPath }` reads the ONNX
   graph I/O without touching the DirectML backend and returns the observed tensor names,
   dtypes and shapes. `ai/load-model` and startup autoload run the same check before loading,
   returning `MODEL_CONTRACT_MISMATCH`, `DTYPE_MISMATCH` or `SHAPE_MISMATCH` instead of a
   misleading backend error. This check is protobuf-level only; it does not assert numerical
   accuracy of the weights.

### Runtime caveats

- On Windows 11 `C:\Windows\System32\onnxruntime.dll` is ONNX Runtime **1.17** (API 17) while
  `ort 2.0.0-rc.9` requests API 20, and the system directory wins the DLL search order.
  Deployments must place the ONNX Runtime **1.20.1 DirectML** `onnxruntime.dll` next to
  `win-layer1.exe` (the `onnx-directml` build links `onnxruntime.dll` dynamically; see the
  build notes at the top of `src/ai/directml.rs`).
- Weight files are read with `Session::builder().commit_from_file`; their graph I/O is checked
  against the registry contract before loading, but they are not hashed or provenance-verified
  by the daemon. Use your own integrity checks when provisioning `INFRAME_AI_MODEL_DIR`.

## Builtin contracts (from `ModelRegistry::builtin()`)

| model id | inputs (name: dtype shape) | outputs | pipeline |
| --- | --- | --- | --- |
| `openseeface/track` | `input`: f32 `[1,3,224,224]` | `gaze`: f32 `[1,2]`, `confidence`: f32 `[1]`, `uncertainty`: f32 `[1]`, `landmarks`: f32 `[1,68,3]` | `GazePipeline` / `GazeStream` |
| `sherpa-onnx/streaming-asr` | `pcm`: f32 `[1,N]` (mono 16 kHz, `[-1,1]`) | `token_ids`: i64 `[K]`, `word_starts_ms`: f32 `[K]`, `word_ends_ms`: f32 `[K]`, `word_scores`: f32 `[K]` | `StreamingAsr` (after VAD gating) |
| `mobilesam/encoder` | `image`: f32 `[1,3,1024,1024]` | `image_embeddings`: f32 `[1,256,64,64]` | `SegmentationPipeline::encode` |
| `mobilesam/decoder` | `image_embeddings`: f32 `[1,256,64,64]`, `point_coords`: f32 `[1,P,2]`, `point_labels`: f32 `[1,P]` | `masks`: f32 `[1,M,h,w]`, `iou_predictions`: f32 `[1,M]` | `SegmentationPipeline::decode` |
| `omniparser-v2/detect` | `image`: f32 `[1,3,640,640]` | `boxes`: f32 `[1,D,4]`, `scores`: f32 `[1,D]`, `labels`: i64 `[1,D]` | registry contract only (see below) |

Dimensions of `0` in `TensorSpec` are dynamic (sequence length `N`/`K`, prompt count `P`,
mask count `M`, detection count `D`/`h,w`).

## Why the weights are not bundled / not exported yet

Exporting the upstream models into these exact graphs is a separate ML task that cannot be
done inside the Rust/TypeScript workspace:

1. **No redistribution**: the weights of the upstream projects (OpenSeeFace BSD-2-Clause,
   sherpa-onnx Apache-2.0, MobileSAM Apache-2.0, OmniParser v2 MIT/AGPL mix depending on the
   sub-model) are large binaries that are distributed by their own repositories/releases, not
   vendored into this repository.
2. **Contract mismatch**: the upstream artifacts are multi-file bundles (e.g. OpenSeeFace ships
   separate face-detector, landmark and gaze-estimator ONNX models; sherpa-onnx expects its own
   encoder/decoder/joiner with tokenizer metadata; MobileSAM ships a ViT-T encoder and a prompt
   decoder with different tensor names/shapes; OmniParser v2 pairs a YOLO icon detector with a
   Florence captioner). Each must be re-exported/renamed to the single-graph contracts above
   with a Python toolchain (PyTorch / onnx / onnxruntime) and validated numerically.
3. **Validation needs weights**: accuracy/quality of the exported graphs cannot be asserted by
   the Rust unit tests, which run the pipelines through `FakeModelHost` (deterministic
   preprocessing/post-processing coverage) and, for the DirectML path, through a hand-encoded
   minimal ONNX graph (`ai::directml::tests::executes_tiny_gaze_model_on_the_directml_provider`).

## What is verified today

| item | status |
| --- | --- |
| Registry + contract validation (`ModelSpec::validate_inputs/outputs`) | unit-tested |
| Pre/post-processing of all 4 pipeline adapters (letterbox, NCHW norm, clamping, RDP/RLE mask, NMS, timestamps, JSON shapes) | unit-tested via `FakeModelHost` |
| Daemon wiring (`ai/status`, `ai/load-model`, `ai/gaze`, `ai/segment`, `ai/elements`, `ai/asr/*`), capability gate `AI_DISABLED` | unit-tested (`ipc.rs`, `ai_service.rs`) + `runtime/test/native-ipc.test.ts` |
| Autoload scan of `INFRAME_AI_MODEL_DIR` (nested/flat names, errors, missing) | unit-tested (`ai_service::tests::autoload_from_dir_reports_loaded_errors_and_missing`) |
| ONNX graph I/O inspection and fail-closed contract validation (names, dtype, rank, dynamic dims) | unit-tested (`ai::onnx_inspect`) and exposed over `ai/validate-model` without a backend |
| `onnx-directml` link + execution on ONNX Runtime 1.20.1 DirectML (synthetic graph) | live-verified on Windows 11 build 26200 (ignored test, see doc comment in `directml.rs`) |
| Real upstream weights exported to these contracts and executed | **ASR (P2-2) now uses the real upstream runtime/weights** via `INFRAME_SHERPA_ONNX_DLL` + `INFRAME_SHERPA_ONNX_MODEL_DIR` (+ optional `INFRAME_SHERPA_ONNX_VAD_MODEL`), verified live on Windows 11 build 26200 (`runtime/test/asr-sherpa-live-e2e.test.ts`); gaze/segmentation weights remain **not done — blocking dependency described above** |

## Real sherpa-onnx ASR backend (P2-2, implemented)

P2-2 does not go through the single-graph `sherpa-onnx/streaming-asr` contract above: the
upstream bundle is multi-file (encoder/decoder/joiner/tokens.txt), so `native/win-layer1/src/ai/sherpa.rs`
loads the upstream C API DLL dynamically and runs the real streaming transducer directly.

- **Enable**: set both `INFRAME_SHERPA_ONNX_DLL` (path to `sherpa-onnx-c-api.dll`, sibling
  `onnxruntime.dll` resolved from the DLL's own directory via `LoadLibraryExW` +
  `LOAD_WITH_ALTERED_SEARCH_PATH`) and `INFRAME_SHERPA_ONNX_MODEL_DIR` (extracted upstream
  bundle, e.g. `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23`, preferring int8
  encoder/joiner and fp32 decoder). Optionally set `INFRAME_SHERPA_ONNX_VAD_MODEL` to
  `silero_vad.onnx` for real Silero VAD endpointing.
- **Behaviour**: `ai/asr/start` returns `{active:true, backend:"sherpa-onnx", libraryVersion}`;
  `ai/asr/push` returns partial/final hypotheses plus `bindableWords`
  (`{utterance_id, word, start_ms, end_ms, spoken_ts_ms, confidence, is_final}`) and
  `vad:{enabled, speaking, completedSegments}`. Without the env vars the builtin
  `StreamingAsr` (energy VAD + single-graph `ModelHost` contract) remains the fallback.
- **Verified assets** (not committed; provisioned locally): `sherpa-onnx` 2.0.4 wheel DLL +
  `onnxruntime.dll` 1.32, upstream `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23`
  bundle, `silero_vad.onnx`, and a synthesized 16 kHz Chinese utterance. Live diagnostic:
  `INFRAME_SHERPA_ASR_E2E backend=sherpa-onnx lib=2.0.4 vad=silero vad_segments=1
  vad_speaking_pushes=37 chunks=44 partials=34 finals=1 text=这里没看懂请解释一下这个公事
  words=这里没看懂请解释一下这个公事 anchor_word=懂@1199-2000ms fixation_ts=1800ms
  target=f1 method=gaze deictic_lead_ts=1399ms`.

## Suggested export pipeline (when weights are provisioned)

1. Export each upstream model to a single ONNX file with the tensor names/shapes from the
   table (dynamo `input_names`/`output_names` or a thin wrapper `nn.Module`).
2. Run it once with ONNX Runtime CPU to check I/O shapes and ranges.
3. Call `ai/validate-model` for every exported file before loading it; fix graph I/O mismatches
   until `contractValid` is `true`.
4. Copy the files into a directory with the nested or flat names above (e.g.
   `models/openseeface/track.onnx`), set `INFRAME_AI_MODEL_DIR=models`, start the daemon and
   check `ai/status.autoload` (`loaded` must list the ids, `errors` must be empty).
5. Exercise `ai/gaze` / `ai/segment` with real frames (the `win-layer1` live probes show how to
   feed frames as base64 BGRA) and record accuracy results in `docs/roadmap.md` P2-1/2/3 before
   checking those items off.
