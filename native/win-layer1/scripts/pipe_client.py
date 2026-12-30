"""Shared Windows named-pipe JSON-RPC client for validation scripts.

Replaces the seven copy-pasted Pipe classes that relied on blocking
win32file.ReadFile (where the `timeout` argument was silently ineffective) and
often leaked the pipe handle when setup failed before the finally block.

Reads are bounded: PeekNamedPipe reports available bytes before ReadFile, so a
ReadFile never blocks indefinitely; the deadline is enforced in Python with
time.monotonic(). The handle is always closed by close()/context-manager exit.
"""
from __future__ import annotations

import ctypes
import json
import sys
import time
from ctypes import wintypes
from typing import Any

PIPE_NAME = r"\\.\pipe\inframe-layer1-v2"

_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_OPEN_EXISTING = 3
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
_ERROR_BROKEN_PIPE = 109
_ERROR_PIPE_NOT_CONNECTED = 233

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
_k32.CreateFileW.restype = wintypes.HANDLE
_k32.CloseHandle.argtypes = [wintypes.HANDLE]
_k32.CloseHandle.restype = wintypes.BOOL
_k32.PeekNamedPipe.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD)]
_k32.PeekNamedPipe.restype = wintypes.BOOL
_k32.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
_k32.ReadFile.restype = wintypes.BOOL
_k32.WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
_k32.WriteFile.restype = wintypes.BOOL


class PipeError(RuntimeError):
    pass


class PipeTimeout(TimeoutError):
    pass


class PipeClient:
    """Bounded-timeout JSON-RPC client for the win-layer1 named pipe."""

    def __init__(self, pipe_name: str = PIPE_NAME, connect_timeout: float = 5.0, poll_interval: float = 0.005):
        self.pipe_name = pipe_name
        self.poll_interval = poll_interval
        self.h = None
        self.buf = b""
        self.next_id = 1
        deadline = time.monotonic() + connect_timeout
        last_error = None
        while True:
            handle = _k32.CreateFileW(pipe_name, _GENERIC_READ | _GENERIC_WRITE, 0, None, _OPEN_EXISTING, 0, None)
            if handle not in (None, 0, _INVALID_HANDLE_VALUE):
                self.h = handle
                break
            last_error = ctypes.get_last_error()
            if time.monotonic() >= deadline:
                raise PipeError(f"pipe unavailable: {pipe_name} (win32 error {last_error})")
            time.sleep(0.1)

    def __enter__(self) -> "PipeClient":
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()

    def close(self) -> None:
        h, self.h = self.h, None
        if h not in (None, 0, _INVALID_HANDLE_VALUE):
            _k32.CloseHandle(h)

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def _read_available(self, timeout: float) -> None:
        if self.h is None:
            raise PipeError("pipe is closed")
        available = wintypes.DWORD(0)
        ok = _k32.PeekNamedPipe(self.h, None, 0, None, ctypes.byref(available), None)
        if not ok:
            err = ctypes.get_last_error()
            if err in (_ERROR_BROKEN_PIPE, _ERROR_PIPE_NOT_CONNECTED):
                raise PipeError(f"pipe closed (win32 error {err})")
            raise PipeError(f"PeekNamedPipe failed (win32 error {err})")
        if available.value == 0:
            return
        to_read = min(available.value, 65536)
        chunk = ctypes.create_string_buffer(to_read)
        read = wintypes.DWORD(0)
        if not _k32.ReadFile(self.h, chunk, to_read, ctypes.byref(read), None):
            err = ctypes.get_last_error()
            raise PipeError(f"ReadFile failed (win32 error {err})")
        self.buf += chunk.raw[: read.value]

    def read_line(self, timeout: float = 3.0) -> bytes:
        deadline = time.monotonic() + timeout
        while True:
            if b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                return line
            if time.monotonic() >= deadline:
                raise PipeTimeout(f"pipe read timed out after {timeout:.1f}s")
            self._read_available(timeout)
            if b"\n" not in self.buf:
                time.sleep(self.poll_interval)

    def write_line(self, payload: bytes) -> None:
        if self.h is None:
            raise PipeError("pipe is closed")
        data = payload if payload.endswith(b"\n") else payload + b"\n"
        written = wintypes.DWORD(0)
        if not _k32.WriteFile(self.h, data, len(data), ctypes.byref(written), None):
            err = ctypes.get_last_error()
            raise PipeError(f"WriteFile failed (win32 error {err})")
        if written.value != len(data):
            raise PipeError(f"short pipe write: {written.value}/{len(data)} bytes")

    def rpc(self, method: str, params: dict[str, Any] | None = None, timeout: float = 3.0, *, raw: bool = False):
        ident = self.next_id
        self.next_id += 1
        request = {"jsonrpc": "2.0", "id": ident, "method": method, "params": params or {}}
        self.write_line(json.dumps(request).encode("utf-8"))
        deadline = time.monotonic() + timeout
        while True:
            remaining = max(0.0, deadline - time.monotonic())
            msg = json.loads(self.read_line(remaining))
            if msg.get("id") != ident:
                continue
            if msg.get("error"):
                if raw:
                    return msg
                err = msg["error"]
                raise PipeError(f"{err.get('code')}: {err.get('message')}")
            return msg if raw else msg.get("result")

    def request(self, method: str, params: dict[str, Any] | None = None, timeout: float = 3.0):
        """Return the full JSON-RPC envelope ({result} or {error}) without raising."""
        return self.rpc(method, params, timeout, raw=True)


Pipe = PipeClient


def connect_pipe(pipe_name: str = PIPE_NAME, connect_timeout: float = 5.0) -> PipeClient:
    return PipeClient(pipe_name, connect_timeout)


def install_json_excepthook(script: str = 'validation') -> None:
    """Emit machine-readable JSON on any uncaught failure and exit non-zero (issue #120).

    Core validation scripts must never fail with a bare traceback and no JSON.
    """
    def hook(exc_type, exc, _tb):
        print(json.dumps({
            'pass': False,
            'script': script,
            'error': f'{exc_type.__name__}: {exc}'[:400],
        }, ensure_ascii=False), flush=True)
        raise SystemExit(1)
    sys.excepthook = hook
