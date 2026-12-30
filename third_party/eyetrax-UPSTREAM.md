# EyeTrax (direct reuse via pip, not vendored)

- Upstream: https://github.com/ck-zhang/eyetrax
- License: MIT
- Installed via pip (`eyetrax`) into the Python 3.12 venv; numpy<2 + mediapipe
  constraints come from upstream pyproject — Python 3.12 is required because
  numpy 1.x has no cp313 wheels.
- Usage: MediaPipe-iris feature extraction, ridge regression gaze mapping,
  built-in 9-point calibration closure, Kalman smoothing, model persistence.
- No local modifications to upstream code.
