# OpenSeeFace vendored upstream

- Upstream repository: https://github.com/emilianavt/OpenSeeFace
- License: BSD 2-Clause (see `LICENSE`, plus bundled third-party licenses in `Licenses/`)
- Vendored at commit: `50c09741897010faad721a218b2bbe14ecad6251` (2026-09-18)
- Vendored files: `tracker.py`, `facetracker.py`, `model.py`, `similaritytransform.py`, `input_reader.py`, `retinaface.py`, `remedian.py`, `dshowcapture.py`, `escapi.py` — byte-for-byte upstream, no modifications.

## Localization patches

None of the upstream files are modified. Integration lives entirely in additional files:

- `gaze_sidecar.py` (new, in-frame repo license): a minimal headless adapter that drives the
  upstream `Tracker` with webcam frames and streams pupil positions as NDJSON on stdout.
  No upstream tracking, pose, or landmark algorithms are reimplemented or altered.

## Notes

- Models are NOT vendored; they are downloaded separately to the runtime model directory
  (`mnv3_detection_opt.onnx`, `lm_model3_opt.onnx`, `mnv3_gaze32_split_opt.onnx`), which are
  the same artifacts upstream publishes in its `models/` directory.
- Per the architecture gate, the sidecar runs as an independent subprocess and pushes
  `{ tsMs, xNorm, yNorm, confidence, sourceSigmaPx }` samples; the screen-space affine
  calibration in the runtime is integration glue, not a tracking algorithm.
