import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import {
  EYETRAX_PYTHON_PROBE_ARGS,
  createLayer1CaptureRoi,
  eyetraxPythonAvailable,
  eyetraxPythonAvailableAsync,
  probeEyetraxPython,
  setEyetraxPythonProbeForTests,
  startLayer1McpRuntime,
} from '../src/layer1-mcp.js';
import { WindowsLayer1IpcClient } from '../src/native-layer1.js';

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

type RpcHandler = (method: string, params: Record<string, unknown>) => unknown;

/** Minimal newline-delimited JSON-RPC daemon on one end of a Duplex pair. */
function rpcPipe(handler: RpcHandler): { clientSide: Duplex; methods: string[] } {
  const [clientSide, serverSide] = duplexPair();
  const methods: string[] = [];
  let buffer = '';
  serverSide.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
      methods.push(request.method);
      const result = handler(request.method, request.params ?? {});
      serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    }
  });
  return { clientSide, methods };
}

const ROI_DESCRIPTOR = {
  name: 'Local\\inframe-roi-test',
  sizeBytes: 68,
  headerBytes: 64,
  width: 8,
  height: 8,
  originX: 10,
  originY: 20,
  format: 'bgra8',
  frameSeq: 3,
};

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
  // This test exercises sidecar spawn/reap, not interpreter probing: the explicit
  // process.execPath does not import eyetrax, so stub the (cached) availability
  // probe as true until the startup-failure cleanup path is verified.
  setEyetraxPythonProbeForTests(async () => true);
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
    setEyetraxPythonProbeForTests(null);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startLayer1McpRuntime routes a spatial.portal ROI capture over the background pipe', async () => {
  const handler: RpcHandler = (method) => {
    if (method === 'layer1.ai.status') {
      return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
    }
    if (method === 'layer1.observe') {
      return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
    }
    if (method === 'layer1.capture.roi') return { shared: ROI_DESCRIPTOR };
    return {};
  };
  const control = rpcPipe(handler);
  const background = rpcPipe(handler);
  const transports: Duplex[] = [control.clientSide, background.clientSide];
  const previousSidecar = process.env.INFRAME_GAZE_SIDECAR;
  process.env.INFRAME_GAZE_SIDECAR = '0';
  try {
    const handle = await startLayer1McpRuntime({
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      pollMs: 25,
      runtime: { permissionMode: 'confirm_writes', onConfirmWrite: async () => true },
      client: { connectTransport: () => transports.shift()!, timeoutMs: 500 },
    });
    try {
      assert.ok(handle.url);
      const response = await fetch(handle.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'inframe.act',
            arguments: {
              action: {
                id: 'portal-routing',
                kind: 'spatial.portal',
                summary: 'route ROI capture over the background pipe',
                payload: {
                  id: 'portal-routing',
                  rect: { x: 10, y: 20, width: 8, height: 8 },
                  hostKey: 'screen',
                  sourceRect: { x: 10, y: 20, width: 8, height: 8 },
                },
              },
            },
          },
        }),
      });
      const text = await response.text();
      const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
      const payload = JSON.parse(dataLine ? dataLine.slice('data: '.length) : text) as {
        result?: { structuredContent?: { ok?: boolean } };
      };
      assert.equal(payload.result?.structuredContent?.ok, true, text.slice(0, 500));
      assert.equal(background.methods.includes('layer1.capture.roi'), true);
      assert.equal(control.methods.includes('layer1.capture.roi'), false);
    } finally {
      await handle.close();
    }
  } finally {
    if (previousSidecar === undefined) delete process.env.INFRAME_GAZE_SIDECAR;
    else process.env.INFRAME_GAZE_SIDECAR = previousSidecar;
    control.clientSide.destroy();
    background.clientSide.destroy();
  }
});

test('ROI capture routes through the background pipe and falls back to control', async () => {
  const control = rpcPipe((method, params) => {
    if (method === 'layer1.capture.roi') {
      assert.ok(params.roi);
    }
    return { shared: ROI_DESCRIPTOR };
  });
  const background = rpcPipe(() => ({ shared: ROI_DESCRIPTOR }));
  const controlClient = new WindowsLayer1IpcClient({ connectTransport: () => control.clientSide, timeoutMs: 500 });
  const backgroundClient = new WindowsLayer1IpcClient({ connectTransport: () => background.clientSide, timeoutMs: 500 });
  try {
    const capture = createLayer1CaptureRoi(controlClient, backgroundClient);
    const image = await capture({ x: 10, y: 20, width: 8, height: 8 });
    assert.equal(image.format, 'bgra8');
    assert.equal(image.frameSeq, 3);
    assert.deepEqual(background.methods, ['layer1.capture.roi']);
    assert.deepEqual(control.methods, [], 'the control pipe must not carry ROI capture traffic');

    const fallback = createLayer1CaptureRoi(controlClient);
    const fallbackImage = await fallback({ x: 0, y: 0, width: 8, height: 8 });
    assert.equal(fallbackImage.format, 'bgra8');
    assert.deepEqual(control.methods, ['layer1.capture.roi']);
  } finally {
    controlClient.close();
    backgroundClient.close();
  }
});

test('ROI capture falls back when the background client lacks captureRoi and still validates bgra8', async () => {
  const controlClient = {
    captureRoi: async () => ({ ...ROI_DESCRIPTOR, format: 'rgba8' }),
  } as unknown as WindowsLayer1IpcClient;
  const backgroundWithoutCapture = {} as unknown as WindowsLayer1IpcClient;
  const capture = createLayer1CaptureRoi(controlClient, backgroundWithoutCapture);
  await assert.rejects(capture({ x: 0, y: 0, width: 8, height: 8 }), /unsupported portal capture format: rgba8/);
});

test('EyeTrax async probe uses the importlib eyetrax check and shares one cached probe', async () => {
  assert.deepEqual([...EYETRAX_PYTHON_PROBE_ARGS], [
    '-c',
    "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('eyetrax') else 1)",
  ]);

  const exe = `python-eyetrax-cache-${process.pid}-${Date.now()}`;
  let probeCalls = 0;
  let release: (available: boolean) => void = () => {};
  setEyetraxPythonProbeForTests(() => {
    probeCalls += 1;
    return new Promise<boolean>((resolve) => { release = resolve; });
  });
  try {
    const pending = [
      eyetraxPythonAvailableAsync(exe),
      eyetraxPythonAvailableAsync(exe),
      eyetraxPythonAvailableAsync(exe),
    ];
    await Promise.resolve();
    assert.equal(probeCalls, 1, 'concurrent callers must share a single probe');
    release(true);
    assert.deepEqual(await Promise.all(pending), [true, true, true]);
    assert.equal(await eyetraxPythonAvailableAsync(exe), true);
    assert.equal(probeCalls, 1, 'completed result must be reused');
  } finally {
    setEyetraxPythonProbeForTests(null);
  }
});

test('EyeTrax async probe caches a negative result and degrades probe errors to unavailable', async () => {
  const exe = `python-eyetrax-missing-${process.pid}`;
  let probeCalls = 0;
  setEyetraxPythonProbeForTests(async () => {
    probeCalls += 1;
    return false;
  });
  try {
    assert.equal(await eyetraxPythonAvailableAsync(exe), false);
    assert.equal(await eyetraxPythonAvailableAsync(exe), false);
    assert.equal(probeCalls, 1);
  } finally {
    setEyetraxPythonProbeForTests(null);
  }
  setEyetraxPythonProbeForTests(async () => { throw new Error('probe boom'); });
  try {
    assert.equal(await eyetraxPythonAvailableAsync(`${exe}-error`), false);
  } finally {
    setEyetraxPythonProbeForTests(null);
  }
});

test('EyeTrax async probe distinguishes a runnable python from an eyetrax-capable python', async (t) => {
  const command = process.platform === 'win32' ? 'python' : 'python3';
  if (!eyetraxPythonAvailable(command)) {
    t.skip(`no ${command} on PATH`);
    return;
  }
  setEyetraxPythonProbeForTests(null);
  try {
    const expected = spawnSync(command, [...EYETRAX_PYTHON_PROBE_ARGS], {
      stdio: 'ignore',
      timeout: 2_000,
      windowsHide: true,
    }).status === 0;
    assert.equal(await eyetraxPythonAvailableAsync(command), expected);
  } finally {
    setEyetraxPythonProbeForTests(null);
  }
});

test('EyeTrax async probe requires the package for an existing explicit python path', async () => {
  setEyetraxPythonProbeForTests(null);
  try {
    const explicitExisting = process.execPath;
    assert.equal(existsSync(explicitExisting), true);
    // Node exists at this explicit path but cannot import eyetrax. The old
    // existsSync-only branch returned true here and let startup spawn a sidecar
    // that immediately crashed; the explicit path must also be probed.
    assert.equal(await eyetraxPythonAvailableAsync(explicitExisting), false);
  } finally {
    setEyetraxPythonProbeForTests(null);
  }
});

test('an unavailable EyeTrax probe disables the sidecar without failing runtime startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-eyetrax-missing-'));
  const scriptPath = join(dir, 'fake-sidecar.cjs');
  const marker = join(dir, 'spawned');
  writeFileSync(scriptPath, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned'); process.stdin.resume(); setInterval(() => {}, 1000);`);
  const handler: RpcHandler = (method) => {
    if (method === 'layer1.ai.status') {
      return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
    }
    if (method === 'layer1.observe') {
      return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
    }
    return {};
  };
  const control = rpcPipe(handler);
  const background = rpcPipe(handler);
  const transports: Duplex[] = [control.clientSide, background.clientSide];
  const previousPython = process.env.INFRAME_GAZE_PYTHON;
  const previousScript = process.env.INFRAME_GAZE_SIDECAR_SCRIPT;
  process.env.INFRAME_GAZE_PYTHON = 'python-eyetrax-missing';
  process.env.INFRAME_GAZE_SIDECAR_SCRIPT = scriptPath;
  setEyetraxPythonProbeForTests(async () => false);
  try {
    const handle = await startLayer1McpRuntime({
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      pollMs: 25,
      client: { connectTransport: () => transports.shift()!, timeoutMs: 500 },
    });
    try {
      assert.equal(await waitFor(() => background.methods.includes('layer1.observe'), 1_000), true);
      assert.equal(control.methods.includes('layer1.trackProcess'), false);
      assert.equal(background.methods.includes('layer1.trackProcess'), false);
      assert.equal(existsSync(marker), false, 'the sidecar must not spawn without eyetrax');
    } finally {
      await handle.close();
    }
  } finally {
    if (previousPython === undefined) delete process.env.INFRAME_GAZE_PYTHON;
    else process.env.INFRAME_GAZE_PYTHON = previousPython;
    if (previousScript === undefined) delete process.env.INFRAME_GAZE_SIDECAR_SCRIPT;
    else process.env.INFRAME_GAZE_SIDECAR_SCRIPT = previousScript;
    setEyetraxPythonProbeForTests(null);
    control.clientSide.destroy();
    background.clientSide.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
