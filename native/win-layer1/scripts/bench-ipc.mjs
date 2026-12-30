import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteRecallLedger } from '../../../runtime/dist/src/ledger.js';

const pipePath = process.argv[2] ?? '\\\\.\\pipe\\newtype-layer1-v2';
const WARMUP_RUNS = 30;
const MEASURE_RUNS = 30;
const THRESHOLDS_MS = { observe: 10, paint: 5, recall: 5 };
function p95(values) {
  if (values.length === 0) return Infinity;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, index)];
}
function round3(value) { return Number(value.toFixed(3)); }

let socket;
let pending = new Map();
let socketClosedError = null;
function rejectAllPending(message) {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(new Error(message));
  }
  pending = new Map();
}
for (let attempt = 0; attempt < 40; attempt += 1) {
  const candidate = net.createConnection(pipePath);
  const connected = await new Promise((resolve) => {
    candidate.once('connect', () => resolve(true));
    candidate.once('error', () => resolve(false));
  });
  if (connected) { socket = candidate; break; }
  candidate.destroy();
  if (attempt === 39) throw new Error(`pipe did not become ready: ${pipePath}`);
  await new Promise((resolve) => setTimeout(resolve, 100));
}
socket.setEncoding('utf8');
socket.on('error', (error) => {
  socketClosedError = error;
  rejectAllPending(`pipe error: ${error.message}`);
});
socket.on('close', () => {
  if (!socketClosedError) rejectAllPending('pipe closed before response');
});
let buffer = '';
let nextId = 1;
socket.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\n');
    if (index < 0) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (!message || typeof message !== 'object') continue;
    const entry = pending.get(message.id);
    if (!entry) continue;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`));
    else entry.resolve(message.result);
  }
});
function rpc(method, params = {}, timeoutMs = 10_000) {
  if (socketClosedError) return Promise.reject(new Error(`pipe unavailable: ${socketClosedError.message}`));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
async function timed(method, params = {}, timeoutMs = 10_000) {
  const started = performance.now();
  const result = await rpc(method, params, timeoutMs);
  return { ms: performance.now() - started, result };
}
async function measureObserve() {
  const params = { includeUia: false, includeOcr: false, includeCaptureMeta: true };
  for (let i = 0; i < WARMUP_RUNS; i += 1) await rpc('layer1.observe', params);
  const samples = [];
  for (let i = 0; i < MEASURE_RUNS; i += 1) samples.push((await timed('layer1.observe', params)).ms);
  return samples;
}
async function measurePaint() {
  const rect = { x: 120, y: 120, width: 220, height: 72 };
  const runCycle = async (index) => {
    const streamId = `bench-stream-${process.pid}-${index}`;
    const begin = await timed('layer1.paint', { op: 'begin', streamId, rect, kind: 'text', content: 'streaming', ttlMs: 1_000 });
    const delta = await timed('layer1.paint', { op: 'delta', streamId, contentDelta: ' paint' });
    const ready = await timed('layer1.paint', { op: 'ready', streamId, ttlMs: 500 });
    const clear = await timed('layer1.paint', { op: 'clear_all' });
    return { begin: begin.ms, delta: delta.ms, ready: ready.ms, clear: clear.ms };
  };
  for (let i = 0; i < WARMUP_RUNS; i += 1) await runCycle(i);
  const samples = { begin: [], delta: [], ready: [], clear: [] };
  for (let i = 0; i < MEASURE_RUNS; i += 1) {
    const cycle = await runCycle(WARMUP_RUNS + i);
    samples.begin.push(cycle.begin);
    samples.delta.push(cycle.delta);
    samples.ready.push(cycle.ready);
    samples.clear.push(cycle.clear);
  }
  return samples;
}
async function measureRecall() {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-bench-recall-'));
  const ledger = await openSqliteRecallLedger(join(dir, 'recall.db'));
  try {
    for (let i = 0; i < 200; i += 1) ledger.append({ ts: i, kind: i % 2 === 0 ? 'observe' : 'paint', text: `bench entry ${i} alpha beta`, region: { x: i, y: i, width: 10, height: 10 } });
    const query = { text: 'alpha', limit: 20 };
    for (let i = 0; i < WARMUP_RUNS; i += 1) ledger.query(query);
    const samples = [];
    for (let i = 0; i < MEASURE_RUNS; i += 1) {
      const started = performance.now();
      ledger.query(query);
      samples.push(performance.now() - started);
    }
    return samples;
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

let output;
try {
  const initial = await timed('layer1.observe', { includeUia: false, includeOcr: false, includeCaptureMeta: true });
  const capture = initial.result.capture;
  if (!capture) throw new Error('no capture metadata available');
  const roi = {
    x: Math.max(0, Math.round(capture.width / 2 - 256)),
    y: Math.max(0, Math.round(capture.height / 2 - 256)),
    width: 512,
    height: 512,
  };
  const observeSamples = await measureObserve();
  const paintSamples = await measurePaint();
  const recallSamples = await measureRecall();
  const uiaRuns = [];
  for (let index = 0; index < 6; index += 1) {
    const run = await timed('layer1.observe', {
      includeUia: true,
      includeOcr: false,
      includeCaptureMeta: false,
      uiaDepth: 0,
      maxUiaNodes: 8,
      roi,
    }, 5_000);
    uiaRuns.push({ ms: round3(run.ms), nodes: run.result.uia?.length ?? 0 });
  }
  const observeP95 = p95(observeSamples);
  const paintP95 = {
    begin: p95(paintSamples.begin),
    delta: p95(paintSamples.delta),
    ready: p95(paintSamples.ready),
    clear: p95(paintSamples.clear),
  };
  const recallP95 = p95(recallSamples);
  const checks = {
    observeP95Within10ms: observeP95 <= THRESHOLDS_MS.observe,
    paintP95Within5ms: paintP95.begin <= THRESHOLDS_MS.paint && paintP95.delta <= THRESHOLDS_MS.paint && paintP95.ready <= THRESHOLDS_MS.paint && paintP95.clear <= THRESHOLDS_MS.paint,
    recallP95Within5ms: recallP95 <= THRESHOLDS_MS.recall,
  };
  output = {
    pass: Object.values(checks).every(Boolean),
    checks,
    thresholdsMs: THRESHOLDS_MS,
    warmupRuns: WARMUP_RUNS,
    measureRuns: MEASURE_RUNS,
    capture: { width: capture.width, height: capture.height, frameSeq: capture.frameSeq, timestampQpcUs: capture.timestampQpcUs },
    observeP95Ms: round3(observeP95),
    paintP95Ms: { begin: round3(paintP95.begin), delta: round3(paintP95.delta), ready: round3(paintP95.ready), clear: round3(paintP95.clear) },
    recallP95Ms: round3(recallP95),
    uiaRuns,
  };
} catch (error) {
  output = { pass: false, error: error instanceof Error ? error.message : String(error) };
} finally {
  try { await rpc('layer1.paint', { op: 'clear_all' }, 2_000); } catch { /* best effort */ }
  socket.end();
}
console.log(JSON.stringify(output, null, 2));
process.exitCode = output.pass ? 0 : 1;
