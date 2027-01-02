# Model & runtime DLL manifest diagnostics (#342)

- **Baseline:** `origin/main @ 42181ef7536d7f88f4ed255dd22d938ba3686b37`
- **Branch:** `feat/342-model-manifest-diagnostics`
- **Result:** TS build exit 0; 7 new unit tests pass; contract validation PASS

## Canonical manifest

`runtime/src/model-manifest-diagnostics.ts` is one source of truth for 11 artifacts:

| artifact id | canonical filename | env override |
| --- | --- | --- |
| mobile_sam_encoder | mobile_sam_image_encoder.onnx | NEWTYPE_MOBILESAM_ENCODER |
| mobile_sam_decoder | sam_mask_decoder_single.onnx (alias mobilesam.decoder.onnx) | NEWTYPE_MOBILESAM_DECODER |
| inpainting_lama | inpainting_lama_2025jan.onnx | NEWTYPE_LAMA_MODEL |
| silero_vad | silero_vad.onnx (alias silero-vad.onnx) | NEWTYPE_VAD_MODEL |
| asr_encoder | encoder.onnx | NEWTYPE_ASR_ENCODER |
| asr_decoder | decoder.onnx | NEWTYPE_ASR_DECODER |
| asr_joiner | joiner.onnx | NEWTYPE_ASR_JOINER |
| asr_tokens | tokens.txt | NEWTYPE_ASR_TOKENS |
| eyetrax_model | ~/.newtype/eyetrax-model.pkl | NEWTYPE_EYETRAX_MODEL |
| onnxruntime_dll | onnxruntime.dll — DirectML, api-24, pykeio/ort 2.0.0-rc.15 | NEWTYPE_ONNXRUNTIME_DLL |
| sherpa_onnx_c_api | sherpa-onnx-c-api.dll — required C API exports | NEWTYPE_SHERPA_ONNX_LIBRARY |

`NEWTYPE_MODEL_DIR` is the shared search-root env. No drive letters or machine paths exist in the manifest; all search directories come from explicit config or env.

## Diagnostics

`resolveModelManifest` returns aligned artifacts + explicit diagnostics with effective config, searched attempts, and only four allowed reasons: `missing`, `filename-alias-drift`, `empty-file`, `abi-mismatch`.

Each diagnostic includes canonical artifact id, expected filenames, expected path/path pattern, ABI requirement (`api-24` / `2.0.0-rc.15` / DirectML for ORT), exact env override names, exact searched paths + per-path stat attempts (canonical/alias/env-override), matched path, observed ABI, message and action. Env override is exclusive: a missing override fails closed instead of silently falling back.

## Validation

- `npm --prefix runtime run build` → exit 0
- `node --test dist/test/model-manifest-diagnostics.test.js` → 7 passed / 0 failed
- `node runtime/scripts/model-manifest-diagnostics-contract.mjs` → exit 0
  - canonical layout 11/11 aligned; all 11 ABI evidence keys accepted
  - alias scenario: diagnostics 2 `filename-alias-drift` (decoder, VAD), correct alias paths + env names
  - missing LaMa: searched `inpainting_lama_2025jan.onnx`, env `NEWTYPE_LAMA_MODEL` / `NEWTYPE_MODEL_DIR`, ABI api-24
  - empty file: `empty-file` with matched path kept
  - wrong ORT ABI evidence: one `abi-mismatch` expected api-24 / 2.0.0-rc.15
  - missing env override: exactly one env-override attempt, no fallback
  - cleanup `tempRemoved=true`
