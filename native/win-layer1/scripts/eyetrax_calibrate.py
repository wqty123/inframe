"""One-shot gaze calibration using the upstream EyeTrax 9-point closure (MIT).

Runs the mature upstream calibration loop (fullscreen target presentation +
feature capture + ridge regression training) unchanged, then persists the model
with GazeEstimator.save_model() for the sidecar. No hand-rolled fitting anywhere.
"""
import argparse
import sys
from pathlib import Path

import numpy as np


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default=str(Path.home() / ".inframe" / "eyetrax-model.pkl"))
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--points", type=int, default=9, choices=[5, 9])
    args = parser.parse_args()

    from eyetrax import GazeEstimator
    from eyetrax.calibration import run_5_point_calibration, run_9_point_calibration

    estimator = GazeEstimator()
    if args.points == 5:
        run_5_point_calibration(estimator, camera_index=args.camera)
    else:
        run_9_point_calibration(estimator, camera_index=args.camera)

    model_path = Path(args.model)
    model_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        estimator.save_model(str(model_path))
    except Exception as exc:
        print(f"save failed: {exc}", file=sys.stderr)
        return 2
    print(f"calibration saved to {model_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
