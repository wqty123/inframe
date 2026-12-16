#!/usr/bin/env node
/**
 * Guided affine gaze calibration for a running win-layer1 daemon.
 *
 * Usage on Windows:
 *   node native/win-layer1/scripts/calibrate-gaze.mjs
 *
 * Look at each glint target until it disappears. The resulting calibration is applied
 * immediately and persisted by the daemon in %USERPROFILE%\.inframe\gaze-calibration.json
 * (or INFRAME_GAZE_CALIBRATION_FILE when set).
 */
import net from 'node:net';

const pipePath = process.env.INFRAME_LAYER1_PIPE ?? '\\\\.\\pipe\\inframe-layer1-v2';
const settleMs = Number(process.env.INFRAME_CALIBRATION_SETTLE_MS ?? 550);
const collectMs = Number(process.env.INFRAME_CALIBRATION_COLLECT_MS ?? 900);
const minSamples = Number(process.env.INFRAME_CALIBRATION_MIN_SAMPLES ?? 4);
const minConfidence = Number(process.env.INFRAME_CALIBRATION_MIN_CONFIDENCE ?? 0.05);

function connectPipe(path, attempts = 40) {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const tryConnect = () => {
      const socket = net.createConnection(path);
      socket.once('connect', () => resolve(socket));
      socket.once('error', (error) => {
        tries += 1;
        if (tries >= attempts) reject(error);
        else setTimeout(tryConnect, 150);
      });
    };
    tryConnect();
  });
}

const socket = await connectPipe(pipePath);
let nextId = 1;
let buffer = '';
const pending = new Map();
socket.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (!waiter) continue;
    pending.delete(message.id);
    waiter(message);
  }
});

function rpc(method, params = {}, timeoutMs = 5000) {
  const id = nextId++;
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timeout);
      if (message.error) reject(Object.assign(new Error(message.error.message), { rpcError: message.error }));
      else resolve(message.result);
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const identity = { a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0 };
try {
  console.error('gaze calibration: resetting to identity; keep your head comfortably still');
  await rpc('layer1.ai.calibrateGaze', { calibration: identity });
  const initial = await rpc('layer1.observe', { includeUia: false, includeOcr: false, includeCaptureMeta: true });
  const width = initial?.capture?.width;
  const height = initial?.capture?.height;
  if (!width || !height) throw new Error('capture dimensions unavailable');

  const normalizedPoints = [
    [0.5, 0.5], [0.12, 0.12], [0.88, 0.12],
    [0.12, 0.88], [0.88, 0.88], [0.5, 0.12],
    [0.5, 0.88], [0.12, 0.5], [0.88, 0.5],
  ];
  const points = [];
  const failures = [];
  for (const [index, [xn, yn]] of normalizedPoints.entries()) {
    const x = Math.round(xn * width);
    const y = Math.round(yn * height);
    const id = `gaze-calibration-${index}`;
    await rpc('layer1.paint', {
      op: 'upsert', id,
      rect: { x: x - 24, y: y - 24, width: 48, height: 48 },
      kind: 'glint', content: '', ttlMs: settleMs + collectMs + 900, zIndex: 20000,
    });
    await sleep(settleMs);
    await rpc('layer1.observe', { includeUia: false, includeOcr: false, includeCaptureMeta: false });
    const samples = [];
    const started = Date.now();
    while (Date.now() - started < collectMs) {
      const observed = await rpc('layer1.observe', { includeUia: false, includeOcr: false, includeCaptureMeta: false });
      samples.push(...(observed.gazeSamples ?? []));
      await sleep(80);
    }
    await rpc('layer1.paint', { op: 'remove', id });
    const usable = samples.filter((sample) =>
      Number.isFinite(sample.xNorm) && Number.isFinite(sample.yNorm) && sample.confidence >= minConfidence);
    if (usable.length >= minSamples) {
      points.push({
        eyeXNorm: median(usable.map((sample) => sample.xNorm)),
        eyeYNorm: median(usable.map((sample) => sample.yNorm)),
        screenXNorm: xn,
        screenYNorm: yn,
      });
      console.error(`point ${index + 1}/9: ${usable.length} samples`);
    } else {
      failures.push({ index: index + 1, xn, yn, samples: usable.length });
      console.error(`point ${index + 1}/9: insufficient usable gaze samples (${usable.length}); continuing`);
    }
  }

  if (points.length < 3) {
    throw new Error(`calibration needs at least 3 usable points; got ${points.length}. Ensure your face is visible and rerun.`);
  }
  const result = await rpc('layer1.ai.calibrateGaze', { points });
  const output = {
    ok: true,
    pointsUsed: points.length,
    skippedPoints: failures,
    calibration: result.calibration,
    persistedTo: process.env.INFRAME_GAZE_CALIBRATION_FILE ?? '%USERPROFILE%\\.inframe\\gaze-calibration.json',
  };
  console.log(JSON.stringify(output, null, 2));
} finally {
  await rpc('layer1.paint', { op: 'clear_all' }).catch(() => {});
  socket.end();
}
