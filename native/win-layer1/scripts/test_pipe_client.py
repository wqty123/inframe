from __future__ import annotations

import contextlib
import ctypes
import io
import json
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
import pipe_client as pc


class FakeKernel32:
    def __init__(self, incoming: bytes = b''):
        self.incoming = bytearray(incoming)
        self.written = bytearray()
        self.handles = []
        self.closed = []
        self.short_write = False
        self.peek_error = None
        self.read_error = None
        self.create_error = None
        self._next_handle = 0x1001

    def CreateFileW(self, *_args):
        if self.create_error is not None:
            ctypes.set_last_error(self.create_error)
            return ctypes.c_void_p(-1).value
        handle = self._next_handle
        self._next_handle += 1
        self.handles.append(handle)
        return handle

    def CloseHandle(self, handle):
        self.closed.append(handle)
        return 1

    def PeekNamedPipe(self, _h, _buf, _size, _read, available, _left):
        if self.peek_error is not None:
            ctypes.set_last_error(self.peek_error)
            return 0
        available._obj.value = len(self.incoming)
        return 1

    def ReadFile(self, handle, chunk, size, read, _overlapped):
        if self.read_error is not None:
            ctypes.set_last_error(self.read_error)
            return 0
        data = bytes(self.incoming[: min(size, len(self.incoming))])
        self.incoming = self.incoming[len(data):]
        if data:
            ctypes.memmove(chunk, data, len(data))
        read._obj.value = len(data)
        return 1

    def WriteFile(self, handle, data, size, written, _overlapped):
        raw = bytes(data) if isinstance(data, (bytes, bytearray)) else ctypes.string_at(data, size)
        if self.short_write:
            raw = raw[:1]
        self.written.extend(raw)
        written._obj.value = len(raw)
        return 1


class PipeClientUnitTests(unittest.TestCase):
    def test_context_manager_closes_handle_once_and_propagates_exception(self):
        fake = FakeKernel32()
        with mock.patch.object(pc, '_k32', fake):
            client = pc.PipeClient('fake-pipe', connect_timeout=0.01)
            self.assertEqual(client.h, fake.handles[0])
            with self.assertRaises(RuntimeError):
                with client as entered:
                    self.assertIs(entered, client)
                    raise RuntimeError('boom')
            self.assertIsNone(client.h)
            client.close()
        self.assertEqual(fake.closed, [fake.handles[0]])

    def test_constructor_timeout_is_bounded_and_reports_last_win32_error(self):
        fake = FakeKernel32(); fake.create_error = 2
        with mock.patch.object(pc, '_k32', fake), \
             mock.patch.object(pc.time, 'monotonic', side_effect=[0.0, 0.0, 5.1]), \
             mock.patch.object(pc.time, 'sleep'):
            with self.assertRaises(pc.PipeError) as caught:
                pc.PipeClient('missing-pipe', connect_timeout=5.0)
        self.assertIn('win32 error 2', str(caught.exception))
        self.assertEqual(fake.closed, [])

    def test_read_line_uses_buffered_lines_and_bounded_peek_timeout(self):
        fake = FakeKernel32(b'first\nsecond\n')
        with mock.patch.object(pc, '_k32', fake):
            client = pc.PipeClient('fake-pipe', connect_timeout=0.01, poll_interval=0.001)
            self.assertEqual(client.read_line(0.2), b'first')
            self.assertEqual(client.read_line(0.2), b'second')
            started = time.monotonic()
            with self.assertRaises(pc.PipeTimeout):
                client.read_line(0.03)
            self.assertLess(time.monotonic() - started, 0.5)
            client.close()
        self.assertEqual(fake.closed, [fake.handles[0]])

    def test_broken_pipe_error_is_not_silently_swallowed(self):
        fake = FakeKernel32(); fake.peek_error = 109
        with mock.patch.object(pc, '_k32', fake):
            client = pc.PipeClient('fake-pipe', connect_timeout=0.01)
            with self.assertRaises(pc.PipeError) as caught:
                client.read_line(0.02)
            self.assertIn('pipe closed', str(caught.exception))
            client.close()

    def test_write_line_terminates_newline_and_rejects_short_writes(self):
        fake = FakeKernel32()
        with mock.patch.object(pc, '_k32', fake):
            client = pc.PipeClient('fake-pipe', connect_timeout=0.01)
            client.write_line(b'abc')
            client.write_line(b'def\n')
            self.assertEqual(bytes(fake.written), b'abc\ndef\n')
            fake.short_write = True
            with self.assertRaises(pc.PipeError) as caught:
                client.write_line(b'x')
            self.assertIn('short pipe write', str(caught.exception))
            client.close()

    def test_rpc_skips_unrelated_ids_uses_monotonic_budget_and_raw_error_envelope(self):
        messages = b'{"jsonrpc":"2.0","id":2,"result":"noise"}\n{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n'
        fake = FakeKernel32(messages)
        with mock.patch.object(pc, '_k32', fake):
            client = pc.PipeClient('fake-pipe', connect_timeout=0.01)
            client.next_id = 1
            self.assertEqual(client.rpc('layer1.status', {'a': 1}, timeout=0.5), {'ok': True})
            sent = json.loads(fake.written.decode('utf-8'))
            self.assertEqual((sent['id'], sent['method'], sent['params']), (1, 'layer1.status', {'a': 1}))
            message = b'{"jsonrpc":"2.0","id":3,"error":{"code":-1,"message":"no"}}\n'
            fake.incoming.extend(message)
            client.next_id = 3
            self.assertEqual(client.rpc('x', timeout=0.5, raw=True)['error']['code'], -1)
            client.close()

    def test_install_json_excepthook_prints_json_and_exits_nonzero(self):
        old = sys.excepthook; out = io.StringIO()
        try:
            pc.install_json_excepthook('unit-test-script')
            with contextlib.redirect_stdout(out):
                with self.assertRaises(SystemExit) as exited:
                    sys.excepthook(ValueError, ValueError('unit boom'), None)
            self.assertEqual(exited.exception.code, 1)
            payload = json.loads(out.getvalue())
            self.assertEqual(payload['pass'], False)
            self.assertIn('unit boom', payload['error'])
        finally:
            sys.excepthook = old

    def test_pipe_alias_is_the_shared_type_and_connect_pipe_returns_it(self):
        self.assertIs(pc.Pipe, pc.PipeClient)
        fake = FakeKernel32()
        with mock.patch.object(pc, '_k32', fake):
            connected = pc.connect_pipe('fake-pipe', connect_timeout=0.01)
            self.assertIsInstance(connected, pc.PipeClient)
            connected.close()


if __name__ == '__main__':
    unittest.main()
