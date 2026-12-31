from __future__ import annotations

import ast
import contextlib
import ctypes
import importlib.util
import io
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

PY_VALIDATORS = [
    'validate-visual-blending.py', 'validate-anchor-region.py', 'validate-foreground-switch.py',
    'validate-target-nack.py', 'validate-adaptive-paint-mcp.py', 'validate-auto-reopen-restore-mcp.py',
    'validate-spatial-editing-mcp.py', 'validate-spatial-restore-mcp.py',
]

def read(name: str) -> str:
    return (SCRIPTS / name).read_text(encoding='utf-8')

def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class AcceptanceContractTests(unittest.TestCase):
    def test_python_validators_have_explicit_nonzero_exit_on_false_pass(self):
        for name in PY_VALIDATORS:
            src = read(name)
            self.assertIn('else 1', src, name)
            if name == 'validate-spatial-editing-mcp.py':
                self.assertIn('return 0 if result.get', src, name)
                self.assertIn('raise SystemExit(_cli())', src, name)
            elif name == 'validate-visual-blending.py':
                self.assertIn('return 0 if result.get', src, name)
                self.assertIn('raise SystemExit(main())', src, name)
            else:
                self.assertIn("raise SystemExit(0 if result.get('pass') else 1)", src, name)

    def test_no_duplicate_pipe_client_implementations_remain(self):
        for path in sorted(SCRIPTS.glob('*.py')):
            if path.name in ('pipe_client.py', 'eyetrax_sidecar.py', 'test_pipe_client.py', 'test_acceptance_contracts.py'):
                continue
            src = path.read_text(encoding='utf-8')
            self.assertNotIn('def CreateFileW', src, path.name)
            self.assertNotIn('PeekNamedPipe(', src, path.name)
            self.assertNotIn('win32file.ReadFile', src, path.name)
            if 'PipeClient(' in src:
                self.assertIn('from pipe_client import', src, path.name)

    def test_run_acceptance_main_calls_idle_gate_as_first_statement(self):
        tree = ast.parse(read('run-acceptance.py'))
        main = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'main')
        body = list(main.body)
        if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
            body = body[1:]
        self.assertTrue(body, 'main has no executable body')
        first = body[0]
        self.assertIsInstance(first, ast.Expr)
        self.assertIsInstance(first.value, ast.Call)
        self.assertIsInstance(first.value.func, ast.Name)
        self.assertEqual(first.value.func.id, 'enforce_idle_gate')
        self.assertEqual(len(first.value.args), 1)
        self.assertIsInstance(first.value.args[0], ast.Attribute)
        self.assertEqual(first.value.args[0].attr, 'argv')
        src = read('run-acceptance.py')
        self.assertIn('os.O_CREAT | os.O_EXCL | os.O_WRONLY', src)
        self.assertIn('(ctypes.windll.kernel32.GetTickCount() - lii.dwTime) & 0xFFFFFFFF', src)
        self.assertIn('release_suite_lock()', src)

    def test_idle_gate_active_returns_3_and_tick_wrap_is_masked(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get('INFRAME_WORK_ROOT')
            os.environ['INFRAME_WORK_ROOT'] = tmp
            try:
                mod = load_module('acceptance_under_test_idle', SCRIPTS / 'run-acceptance.py')
            finally:
                if old is None: os.environ.pop('INFRAME_WORK_ROOT', None)
                else: os.environ['INFRAME_WORK_ROOT'] = old
            with mock.patch.object(mod, 'user_idle_ms', return_value=1000):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    with self.assertRaises(SystemExit) as exited:
                        mod.enforce_idle_gate([], threshold_ms=300000)
                self.assertEqual(exited.exception.code, 3)
                self.assertIn('user-active', out.getvalue())
            mod.enforce_idle_gate(['--ignore-user-presence'], threshold_ms=300000)

            class LAST(ctypes.Structure):
                _fields_ = [('cbSize', ctypes.c_uint), ('dwTime', ctypes.c_ulong)]
            class U:
                @staticmethod
                def GetLastInputInfo(ptr):
                    ptr._obj.dwTime = 0xFFFFFFFE
                    return 1
            class K:
                @staticmethod
                def GetTickCount(): return 2
            with mock.patch.object(mod.ctypes, 'windll', types.SimpleNamespace(user32=U, kernel32=K), create=True):
                self.assertEqual(mod.user_idle_ms(), 4)

    def test_suite_lock_is_atomic_and_recovers_a_stale_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get('INFRAME_WORK_ROOT')
            os.environ['INFRAME_WORK_ROOT'] = tmp
            try:
                mod = load_module('acceptance_under_test_lock', SCRIPTS / 'run-acceptance.py')
                lock = Path(tmp) / 'lock-under-test'
                mod.LOCK_PATH = lock
                mod.acquire_suite_lock(max_wait_s=0)
                self.assertTrue(lock.exists())
                self.assertEqual(lock.read_text(), str(os.getpid()))
                with self.assertRaises(TimeoutError):
                    mod.acquire_suite_lock(max_wait_s=-1)
                mod.release_suite_lock()
                self.assertFalse(lock.exists())
                lock.write_text('stale-holder')
                old_ts = __import__('time').time() - mod.LOCK_STALE_S - 5
                os.utime(lock, (old_ts, old_ts))
                mod.acquire_suite_lock(max_wait_s=0)
                self.assertEqual(lock.read_text(), str(os.getpid()))
                mod.release_suite_lock()
            finally:
                if old is None: os.environ.pop('INFRAME_WORK_ROOT', None)
                else: os.environ['INFRAME_WORK_ROOT'] = old

    def test_eyetrax_calibration_contracts_are_present(self):
        src = read('eyetrax_calibrate.py')
        for token in ('pause_camera', 'resume_camera', 'time.monotonic()', 'virtual_screen_geometry',
                      'SetProcessDpiAwarenessContext', 'sidecar.pause_camera()', 'sidecar.close()'):
            self.assertIn(token, src, token)
        self.assertNotIn('time.time()', src)

    def test_eyetrax_camera_handshake_pauses_acknowledges_and_resumes_on_close(self):
        mod = load_module('eyetrax_calibrate_under_test', SCRIPTS / 'eyetrax_calibrate.py')
        class FakePipe:
            def __init__(self, replies): self.replies = list(replies); self.writes = []; self.closed = 0
            def write_line(self, payload): self.writes.append(json.loads(payload))
            def read_line(self, timeout): return json.dumps(self.replies.pop(0)).encode()
            def close(self): self.closed += 1
        with mock.patch.object(mod.time, 'monotonic', return_value=1.5):
            scc = mod.SidecarCameraControl('dummy')
            fake = FakePipe([
                {'id': 1500, 'type': 'control', 'cmd': 'pause_camera', 'ok': True, 'state': 'paused', 'cameraOpen': False},
                {'id': 1500, 'type': 'control', 'cmd': 'resume_camera', 'ok': True, 'state': 'tracking', 'cameraOpen': True},
            ])
            scc.client = fake
            ack = scc.pause_camera()
            self.assertEqual(ack['state'], 'paused')
            self.assertTrue(scc.paused)
            scc.close()
            self.assertEqual([w['cmd'] for w in fake.writes], ['pause_camera', 'resume_camera'])
            self.assertEqual(fake.closed, 1)
            self.assertFalse(scc.paused)
            self.assertIsNone(scc.client)
            refused = mod.SidecarCameraControl('dummy')
            refused.client = FakePipe([{'id': 1500, 'type': 'control', 'cmd': 'pause_camera', 'ok': False, 'error': 'busy'}])
            with self.assertRaises(RuntimeError):
                refused.pause_camera()
            self.assertFalse(refused.paused)

    def test_eyetrax_calibration_targets_use_webview2_bullseye_upserts_and_cleanup(self):
        mod = load_module('eyetrax_calibrate_targets_under_test', SCRIPTS / 'eyetrax_calibrate.py')
        calls = []
        closed = []

        class FakePipe:
            def __init__(self, pipe_path, connect_timeout=0):
                self.pipe_path = pipe_path
            def rpc(self, method, params, timeout=None):
                calls.append((method, params))
                return {}
            def close(self):
                closed.append(True)

        with mock.patch.object(mod, '_pipe_client', return_value=FakePipe):
            targets = mod.OverlayTargets('dummy-pipe', rpc_timeout_s=0.2)
            targets.show(100, 200, label='1/9')
            targets.show(300, 400, label='2/9')
            self.assertEqual([c[0] for c in calls], ['layer1.paint', 'layer1.paint'])
            first, second = calls[0][1], calls[1][1]
            self.assertEqual(first['op'], 'upsert')
            self.assertEqual(first['id'], mod.CALIBRATION_TARGET_ID)
            self.assertEqual(first['kind'], 'diagram')
            self.assertEqual(first['diagram']['format'], 'calibration_target')
            self.assertEqual(first['content'], '1/9')
            self.assertEqual(first['rect'], {
                'x': 100 - mod.CALIBRATION_TARGET_SIZE_PX // 2,
                'y': 200 - mod.CALIBRATION_TARGET_SIZE_PX // 2,
                'width': mod.CALIBRATION_TARGET_SIZE_PX,
                'height': mod.CALIBRATION_TARGET_SIZE_PX,
            })
            self.assertEqual(second['id'], first['id'], 'next point upserts the same WebView2 target')
            self.assertEqual(second['rect']['x'], 300 - mod.CALIBRATION_TARGET_SIZE_PX // 2)
            self.assertEqual(second['rect']['y'], 400 - mod.CALIBRATION_TARGET_SIZE_PX // 2)
            self.assertEqual(len(calls), 2, 'no hide/remove between calibration points')
            targets.close()
            self.assertEqual(calls[-1], ('layer1.paint', {'op': 'remove', 'id': mod.CALIBRATION_TARGET_ID}))
            self.assertEqual(closed, [True])

        src = read('eyetrax_calibrate.py')
        self.assertNotIn("'kind': 'glint'", src)
        self.assertNotIn('targets.hide()', src, 'main loop must move the shared target instead of hiding it')
        self.assertIn('targets.close()', src)

    def test_visual_and_host_contract_tokens_are_current(self):
        visual = read('validate-visual-blending.py')
        self.assertNotIn('--l1-panel-rgb', visual)
        self.assertNotIn('opaque_surface', visual)
        for token in ('transparentRatio', 'glyphPixels', 'WCAG_MIN_CONTRAST', 'textRgb'):
            self.assertIn(token, visual)
        host = read('validate-l1-host.py')
        for token in ('liveSurface', 'surfaceMode', 'spatialInk', 'spatialInkPrompt', 'liveSurface.state', 'liveSurface.dissolved'):
            self.assertIn(token, host)


if __name__ == '__main__':
    unittest.main()
