import net from 'node:net';
import { performance } from 'node:perf_hooks';

const pipePath = process.argv[2] ?? '\\\\.\\pipe\\inframe-layer1-v2';
let socket;
for (let attempt = 0; attempt < 40; attempt += 1) {
  socket = net.createConnection(pipePath);
  const connected = await new Promise((resolve) => {
    socket.once('connect', () => resolve(true));
    socket.once('error', () => resolve(false));
  });
  if (connected) break;
  socket.destroy();
  if (attempt === 39) throw new Error(`pipe did not become ready: ${pipePath}`);
  await new Promise((resolve) => setTimeout(resolve, 100));
}
socket.setEncoding('utf8');
let buffer = '';
let nextId = 1;
const pending = new Map();
socket.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\n');
    if (index < 0) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const entry = pending.get(message.id);
    if (!entry) continue;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`));
    else entry.resolve(message.result);
  }
});
function rpc(method, params = {}, timeoutMs = 10_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
async function timed(method, params = {}, timeoutMs = 10_000) {
  const started = performance.now();
  const result = await rpc(method, params, timeoutMs);
  return { ms: performance.now() - started, result };
}

const initial = await timed('layer1.observe', { includeUia: false, includeOcr: false, includeCaptureMeta: true });
const capture = initial.result.capture;
if (!capture) throw new Error('no capture metadata available');
const roi = {
  x: Math.max(0, Math.round(capture.width / 2 - 256)),
  y: Math.max(0, Math.round(capture.height / 2 - 256)),
  width: 512,
  height: 512,
};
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
  uiaRuns.push({ ms: Number(run.ms.toFixed(3)), nodes: run.result.uia?.length ?? 0 });
}
const streamId = `bench-stream-${Date.now()}`;
const rect = { x: roi.x + 32, y: roi.y + 32, width: 220, height: 72 };
const begin = await timed('layer1.paint', { op: 'begin', streamId, rect, kind: 'text', content: 'streaming', ttlMs: 5_000 });
const delta = await timed('layer1.paint', { op: 'delta', streamId, contentDelta: ' paint' });
const ready = await timed('layer1.paint', { op: 'ready', streamId, ttlMs: 1_000 });
await new Promise((resolve) => setTimeout(resolve, 1200));
const clear = await timed('layer1.paint', { op: 'clear_all' });
console.log(JSON.stringify({
  capture: { width: capture.width, height: capture.height, frameSeq: capture.frameSeq, timestampQpcUs: capture.timestampQpcUs },
  uiaRuns,
  paintMs: {
    begin: Number(begin.ms.toFixed(3)),
    firstDelta: Number(delta.ms.toFixed(3)),
    ready: Number(ready.ms.toFixed(3)),
    clear: Number(clear.ms.toFixed(3)),
  },
}, null, 2));
socket.end();
