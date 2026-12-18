import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { eyetraxPythonAvailable, probeEyetraxPython, startLayer1McpRuntime } from '../src/layer1-mcp.js';

function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null;
  let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) {
      getPeer()?.push(chunk);
      callback();
    },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first;
  secondPeer = second;
  return [first, second];
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return condition();
}

test('EyeTrax python probe prefers a repo-adjacent venv path', () => {
  const root = mkdtempSync(join(tmpdir(), 'inframe-python-probe-'));
  try {
    const cwd = join(root, 'repo', 'runtime');
    const venvBin = process.platform === 'win32'
      ? join(root, 'eyetrax-venv', 'Scripts')
      : join(root, 'eyetrax-venv', 'bin');
    mkdirSync(venvBin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const python = join(venvBin, process.platform === 'win32' ? 'python.exe' : 'python');
    writeFileSync(python, '');
    assert.equal(probeEyetraxPython(cwd), python);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EyeTrax python probe returns a bare PATH command instead of a fake filesystem path', () => {
  const root = mkdtempSync(join(tmpdir(), 'inframe-python-probe-empty-'));
  try {
    const probed = probeEyetraxPython(root);
    assert.equal(/[\\/]/.test(probed), false, `expected bare command, got ${probed}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EyeTrax python availability separates explicit paths from PATH commands', () => {
  assert.equal(eyetraxPythonAvailable(process.execPath), true);
  assert.equal(eyetraxPythonAvailable(join(tmpdir(), 'definitely-missing-inframe-python')), false);
});

test('startup failure after gaze sidecar spawn still reaps the sidecar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-startup-cleanup-'));
  const scriptPath = join(dir, 'fake-sidecar.cjs');
  writeFileSync(scriptPath, `
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
    setInterval(() => {}, 1000);
  `);

  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  const occupiedPort = (blocker.address() as AddressInfo).port;

  const [clientSide, serverSide] = duplexPair();
  let trackedPid = 0;
  let rpcBuffer = '';
  serverSide.on('data', (chunk: Buffer) => {
    rpcBuffer += chunk.toString('utf8');
    for (;;) {
      const newline = rpcBuffer.indexOf('\n');
      if (newline < 0) break;
      const request = JSON.parse(rpcBuffer.slice(0, newline)) as {
        id: number;
        method: string;
        params?: { pid?: number };
      };
      rpcBuffer = rpcBuffer.slice(newline + 1);
      if (request.method === 'layer1.trackProcess') trackedPid = request.params?.pid ?? 0;
      const result = request.method === 'layer1.ai.status'
        ? { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 }
        : request.method === 'layer1.observe'
          ? { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] }
          : {};
      serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    }
  });

  const previousPython = process.env.INFRAME_GAZE_PYTHON;
  const previousScript = process.env.INFRAME_GAZE_SIDECAR_SCRIPT;
  process.env.INFRAME_GAZE_PYTHON = process.execPath;
  process.env.INFRAME_GAZE_SIDECAR_SCRIPT = scriptPath;
  try {
    await assert.rejects(
      startLayer1McpRuntime({
        transport: 'http',
        host: '127.0.0.1',
        port: occupiedPort,
        pollMs: 25,
        client: { connectTransport: () => clientSide, timeoutMs: 500 },
      }),
      /EADDRINUSE|listen/,
    );
    assert.equal(await waitFor(() => trackedPid > 0, 1_000), true, 'runtime must register the spawned sidecar pid');
    const exited = await waitFor(() => {
      try {
        process.kill(trackedPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 2_500);
    assert.equal(exited, true, `sidecar pid ${trackedPid} must not survive failed MCP startup`);
  } finally {
    if (previousPython === undefined) delete process.env.INFRAME_GAZE_PYTHON;
    else process.env.INFRAME_GAZE_PYTHON = previousPython;
    if (previousScript === undefined) delete process.env.INFRAME_GAZE_SIDECAR_SCRIPT;
    else process.env.INFRAME_GAZE_SIDECAR_SCRIPT = previousScript;
    clientSide.destroy();
    serverSide.destroy();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
