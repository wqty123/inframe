"""Non-interactive validation of the EyeTrax calibration quality gate.

This script is deliberately synthetic and offline: it proves that the production
calibration path shares a fail-closed gate which accepts a learnable gaze mapping,
rejects corrupted point correspondences, and never writes a model on rejection.
It requires neither a camera nor the Windows daemon, so every acceptance run checks
the invariant before any single human final calibration attempt is requested.
"""
import copy
import inspect
import json
import pickle
import sys
import tempfile
from pathlib import Path

import numpy as np

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import eyetrax_calibrate  # noqa: E402
import eyetrax_sidecar  # noqa: E402

def _json_excepthook(exc_type, exc, _tb):
    print(json.dumps({'pass': False, 'error': f'{exc_type.__name__}: {exc}'[:400]}), flush=True)
    raise SystemExit(1)
sys.excepthook = _json_excepthook


class LinearProbe:
    """Small ridge-regression probe with the same train/predict/save_model contract
    as EyeTrax's GazeEstimator. The gate is estimator-agnostic; this fixture exists
    only to make the arithmetic deterministic and camera-free."""

    def __init__(self):
        self.coef = None

    def train(self, X, y):
        X = np.asarray(X, dtype=float)
        y = np.asarray(y, dtype=float)
        design = np.column_stack([X, np.ones(len(X))])
        reg = np.eye(design.shape[1]) * 1e-6
        reg[-1, -1] = 0.0
        self.coef = np.linalg.solve(design.T @ design + reg, design.T @ y)

    def predict(self, X):
        X = np.asarray(X, dtype=float)
        design = np.column_stack([X, np.ones(len(X))])
        return design @ self.coef

    def save_model(self, path):
        with open(path, 'wb') as fh:
            pickle.dump({'coef': self.coef}, fh)


class UpstreamRidgeHarness:
    """GazeEstimator-shaped adapter around EyeTrax's real RidgeModel.

    This lets the acceptance environment exercise the exact upstream regression class
    when the EyeTrax package is importable, while keeping the synthetic fixture usable
    in the bare system Python that launches the rest of the acceptance suite.
    """

    def __init__(self, ridge_model):
        self.model = ridge_model

    def train(self, X, y):
        self.model.train(X, y)

    def predict(self, X):
        return self.model.predict(X)

    def save_model(self, path):
        self.model.save(path)


def grid_points(width=1920, height=1080):
    margin_x = width * 0.1
    margin_y = height * 0.1
    xs = [margin_x, width / 2.0, width - margin_x]
    ys = [margin_y, height / 2.0, height - margin_y]
    return [(float(x), float(y)) for y in ys for x in xs]


def samples_for_points(good: bool):
    rng = np.random.default_rng(20261218)
    points = grid_points()
    X_rows = []
    y_rows = []
    for px, py in points:
        if good:
            base = np.array([px / 1920.0, py / 1080.0])
        else:
            # Corrupted correspondence capture: every target produces almost the
            # same feature vector, so no spatial regression can recover the points.
            base = np.array([0.5, 0.5])
        for _ in range(12):
            feature = base + rng.normal(0.0, 0.002, size=2)
            X_rows.append(feature)
            y_rows.append([px, py])
    return np.asarray(X_rows), np.asarray(y_rows), len(points)


def run_case(good: bool, directory: Path):
    X, y, point_count = samples_for_points(good)
    model_path = directory / ('good-model.pkl' if good else 'bad-model.pkl')
    estimator = LinearProbe()
    saved, evaluation = eyetrax_calibrate.train_and_save_if_quality_passes(
        estimator,
        LinearProbe,
        X,
        y,
        model_path,
        1920.0,
        1080.0,
    )
    return {
        'saved': saved,
        'exists': model_path.exists(),
        'tempLeftovers': len(list(directory.glob(model_path.name + '*.tmp'))),
        'meanErrorPx': evaluation['meanErrorPx'],
        'interiorMeanErrorPx': evaluation['interiorMeanErrorPx'],
        'edgeMeanErrorPx': evaluation['edgeMeanErrorPx'],
        'rejected': evaluation['rejected'],
        'folds': len(evaluation['folds']),
        'edgeFolds': sum(1 for fold in evaluation['folds'] if fold.get('edge')),
        'interiorFolds': sum(1 for fold in evaluation['folds'] if not fold.get('edge')),
        'pointCount': point_count,
        'foldSamples': sorted({fold['samples'] for fold in evaluation['folds']}),
    }


def run_upstream_ridge_case(directory: Path):
    try:
        from eyetrax.models.ridge import RidgeModel
    except ModuleNotFoundError as exc:
        if exc.name == 'eyetrax' or (exc.name or '').startswith('eyetrax.'):
            return {'available': False}
        return {'available': True, 'importError': str(exc)}
    except Exception as exc:
        return {'available': True, 'importError': str(exc)}

    estimator = UpstreamRidgeHarness(RidgeModel())
    X, y, _point_count = samples_for_points(True)
    model_path = directory / 'upstream-ridge-model.pkl'
    try:
        saved, evaluation = eyetrax_calibrate.train_and_save_if_quality_passes(
            estimator,
            lambda: copy.deepcopy(estimator.model),
            X,
            y,
            model_path,
            1920.0,
            1080.0,
        )
    except Exception as exc:
        return {'available': True, 'error': str(exc)}
    return {
        'available': True,
        'saved': saved,
        'exists': model_path.exists(),
        'meanErrorPx': evaluation['meanErrorPx'],
        'interiorMeanErrorPx': evaluation['interiorMeanErrorPx'],
        'edgeMeanErrorPx': evaluation['edgeMeanErrorPx'],
        'rejected': evaluation['rejected'],
    }


def coordinate_space_check():
    """Validate the DPI-coordinate invariant without requiring a camera.

    On Windows this compares post-awareness GetSystemMetrics with the physical
    DEVMODE pixel size. Every platform also statically verifies that both production
    entry points enable DPI awareness before their first screen-size query.
    """
    cal_source = inspect.getsource(eyetrax_calibrate.main)
    sidecar_source = inspect.getsource(eyetrax_sidecar.main)

    def ordered_before(source, first, second):
        try:
            return source.index(first) < source.index(second)
        except ValueError:
            return False

    result = {
        # Issue #119: calibration now resolves the virtual desktop (multi-monitor real
        # origin/size) instead of the primary-only get_screen_size(). The awareness call
        # must still precede that geometry query.
        'calibrationAwarenessBeforeScreenQuery': ordered_before(cal_source, 'enable_per_monitor_v2_dpi_awareness()', 'virtual_screen_geometry()'),
        'calibrationUsesVirtualDesktopOrigin': 'origin_x, origin_y, sw, sh = virtual_screen_geometry()' in cal_source and 'origin_x=origin_x' in cal_source,
        'calibrationFailsOnInsufficientPointSamples': 'insufficient-point-samples' in cal_source and 'min_point_samples' in cal_source,
        'sidecarAwarenessBeforeScreenQuery': ordered_before(sidecar_source, 'enable_per_monitor_v2_dpi_awareness()', 'get_screen_size()'),
        'windowsProbe': False,
    }
    if sys.platform != 'win32':
        result['skipped'] = 'non-windows physical-pixel probe'
        return result

    result['windowsProbe'] = True
    try:
        eyetrax_calibrate.enable_per_monitor_v2_dpi_awareness()
        import ctypes
        import win32api
        import win32con
        metrics = (
            int(ctypes.windll.user32.GetSystemMetrics(0)),
            int(ctypes.windll.user32.GetSystemMetrics(1)),
        )
        settings = win32api.EnumDisplaySettings(None, win32con.ENUM_CURRENT_SETTINGS)
        physical = (
            int(getattr(settings, 'PelsWidth', getattr(settings, 'dmPelsWidth', 0))),
            int(getattr(settings, 'PelsHeight', getattr(settings, 'dmPelsHeight', 0))),
        )
        result['systemMetrics'] = metrics
        result['physicalPixels'] = physical
        result['physicalPixelMatch'] = metrics == physical
    except Exception as exc:
        result['probeError'] = str(exc)
        result['physicalPixelMatch'] = False
    return result


def main() -> int:
    with tempfile.TemporaryDirectory(prefix='newtype-eyetrax-gate-') as tmp:
        tmpdir = Path(tmp)
        good = run_case(True, tmpdir)
        corrupt = run_case(False, tmpdir)
        upstream = run_upstream_ridge_case(tmpdir)

    coordinateSpace = coordinate_space_check()
    failures = []
    main_source = inspect.getsource(eyetrax_calibrate.main)
    if 'train_and_save_if_quality_passes(' not in main_source:
        failures.append('production calibration does not use the shared fail-closed helper')
    if 'copy.deepcopy(estimator.model)' not in main_source:
        failures.append('production CV must deepcopy only the regression model, not the MediaPipe estimator')
    if not coordinateSpace['calibrationAwarenessBeforeScreenQuery']:
        failures.append('calibration queries screen size before enabling physical-pixel DPI awareness')
    if not coordinateSpace['calibrationUsesVirtualDesktopOrigin']:
        failures.append('calibration does not span the real virtual-desktop origin/size across monitors')
    if not coordinateSpace['calibrationFailsOnInsufficientPointSamples']:
        failures.append('calibration can silently continue past a point with too few samples')
    if not coordinateSpace['sidecarAwarenessBeforeScreenQuery']:
        failures.append('sidecar queries screen size before enabling physical-pixel DPI awareness')
    if coordinateSpace.get('windowsProbe') and not coordinateSpace.get('physicalPixelMatch'):
        failures.append('DPI-aware screen metrics do not match physical display pixels')
    if upstream.get('available'):
        if upstream.get('importError') or upstream.get('error'):
            failures.append(f"upstream EyeTrax ridge probe failed: {upstream.get('importError') or upstream.get('error')}")
        elif not upstream.get('saved') or not upstream.get('exists') or upstream.get('rejected'):
            failures.append('upstream EyeTrax ridge synthetic mapping was not saved')
        elif upstream.get('meanErrorPx', 999.0) >= 40.0:
            failures.append(f"upstream EyeTrax ridge CV error too high: {upstream.get('meanErrorPx')}px")
    if not good['saved'] or not good['exists'] or good['rejected']:
        failures.append('learnable synthetic mapping was not saved')
    if good['tempLeftovers'] or corrupt['tempLeftovers']:
        failures.append('atomic model persistence left temporary files behind')
    if good['meanErrorPx'] >= 40.0:
        failures.append(f"learnable mapping CV error too high: {good['meanErrorPx']}px")
    if corrupt['saved'] or corrupt['exists'] or not corrupt['rejected']:
        failures.append('corrupted mapping was saved despite quality rejection')
    if corrupt['edgeMeanErrorPx'] <= 220.0:
        failures.append(f"corrupted mapping edge CV error too low: {corrupt['edgeMeanErrorPx']}px")
    if good['folds'] != 9 or corrupt['folds'] != 9:
        failures.append('expected 9 leave-one-point-out folds')
    if good['edgeFolds'] != 8 or good['interiorFolds'] != 1:
        failures.append('expected 8 edge folds and 1 interior fold for a 3x3 calibration grid')
    if good['foldSamples'] != [12] or corrupt['foldSamples'] != [12]:
        failures.append('each fold must contain all 12 samples for its held-out point')

    result = {
        'pass': not failures,
        'good': good,
        'corrupt': corrupt,
        'upstreamRidge': upstream,
        'coordinateSpace': coordinateSpace,
        'failures': failures,
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0 if not failures else 1


if __name__ == '__main__':
    raise SystemExit(main())
