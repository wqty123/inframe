import net from 'node:net';
import { openValidatedWindowsSharedMemory } from '../../../runtime/dist/src/shared-memory.js';

const pipePath = '\\\\.\\pipe\\inframe-layer1-v2';
const socket = net.createConnection(pipePath);
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
let socketError = null;
let nextId = 1; let buffer = ''; const pending = new Map();
function failPending(message) {
  for (const [, entry] of pending) { clearTimeout(entry.timer); entry.reject(new Error(message)); }
  pending.clear();
}
socket.on('error', error => { socketError = error; failPending(`pipe error: ${error.message}`); });
socket.on('close', () => { if (!socketError) failPending('pipe closed before response'); });
socket.on('data', chunk => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const index = buffer.indexOf('\n'); if (index < 0) break;
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const entry = pending.get(msg.id); if (!entry) continue;
    pending.delete(msg.id); clearTimeout(entry.timer); entry.resolve(msg);
  }
});
function rpc(method, params = {}, timeoutMs = 5000) {
  if (socketError) return Promise.reject(new Error(`pipe unavailable: ${socketError.message}`));
  const id = nextId++;
  socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)); }, timeoutMs);
    pending.set(id, { timer, resolve: msg => { msg.error ? reject(Object.assign(new Error(msg.error.message), { rpcError: msg.error })) : resolve(msg.result); } });
  });
}
let output;
try {
  const roi = { x: 640, y: 400, width: 128, height: 128 };
  const started = performance.now();
  const result = await rpc('layer1.capture.roi', { roi });
  const rpcMs = performance.now() - started;
  if (!result?.shared) throw new Error('missing shared descriptor');
  // Warm the dynamic library binding once, then measure actual open/map calls.
  const first = await openValidatedWindowsSharedMemory(result.shared, 'bgra8'); first.close();
  const openTimes = []; let nonzero = 0; let checksum = 0; let header; let frameSeqMisses = 0;
  for (let i = 0; i < 10; i++) {
    const t = performance.now();
    const view = await openValidatedWindowsSharedMemory(result.shared, 'bgra8');
    openTimes.push(performance.now() - t);
    header = view.header;
    if (Number(header.frameSeq) !== result.shared.frameSeq) frameSeqMisses += 1;
    for (let p = 0; p < view.payload.length; p += 4096) { checksum = (checksum + view.payload[p]) >>> 0; if (view.payload[p] !== 0) nonzero++; }
    view.close();
  }
  const descriptorBytes = Buffer.byteLength(JSON.stringify(result.shared));
  const checks = {
    descriptorSmall: descriptorBytes < 2048,
    dimensionsMatch: header.width === 128 && header.height === 128 && header.payloadBytes === 128 * 128 * 4,
    payloadNonZero: nonzero > 0,
    frameSeqMatchesDescriptor: frameSeqMisses === 0,
  };
  output = {
    pass: Object.values(checks).every(Boolean),
    checks,
    rpcMs: +rpcMs.toFixed(3),
    descriptorBytes,
    header: { width: header.width, height: header.height, originX: header.originX, originY: header.originY, payloadBytes: header.payloadBytes, frameSeq: String(header.frameSeq), descriptorFrameSeq: result.shared.frameSeq },
    openMs: { min: +Math.min(...openTimes).toFixed(3), max: +Math.max(...openTimes).toFixed(3), avg: +(openTimes.reduce((a, b) => a + b, 0) / openTimes.length).toFixed(3) },
    sampledNonzero: nonzero, checksum, frameSeqMisses,
  };
} catch (error) {
  output = { pass: false, error: error instanceof Error ? error.message : String(error), rpcError: error?.rpcError };
} finally {
  socket.end();
}
console.log(JSON.stringify(output, null, 2));
process.exitCode = output.pass ? 0 : 1;
