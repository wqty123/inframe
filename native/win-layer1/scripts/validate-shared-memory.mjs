import net from 'node:net';
import { openValidatedWindowsSharedMemory } from '../../../runtime/dist/src/shared-memory.js';

const pipePath = '\\\\.\\pipe\\inframe-layer1-v2';
const socket = net.createConnection(pipePath);
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
let nextId = 1; let buffer = ''; const pending = new Map();
socket.on('data', chunk => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const index = buffer.indexOf('\n'); if (index < 0) break;
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const entry = pending.get(msg.id); if (!entry) continue;
    pending.delete(msg.id); entry(msg);
  }
});
function rpc(method, params = {}) {
  const id = nextId++;
  socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${method} timeout`)), 5000);
    pending.set(id, msg => { clearTimeout(timeout); msg.error ? reject(Object.assign(new Error(msg.error.message), { rpcError: msg.error })) : resolve(msg.result); });
  });
}
const roi = { x: 640, y: 400, width: 128, height: 128 };
const started = performance.now();
const result = await rpc('layer1.capture.roi', { roi });
const rpcMs = performance.now() - started;
if (!result?.shared) throw new Error('missing shared descriptor');
// Warm the dynamic library binding once, then measure actual open/map calls.
const first = await openValidatedWindowsSharedMemory(result.shared, 'bgra8'); first.close();
const openTimes=[]; let nonzero=0; let checksum=0; let header;
for (let i=0;i<10;i++) {
  const t=performance.now();
  const view=await openValidatedWindowsSharedMemory(result.shared,'bgra8');
  openTimes.push(performance.now()-t);
  header=view.header;
  for (let p=0;p<view.payload.length;p+=4096) { checksum=(checksum+view.payload[p])>>>0; if(view.payload[p]!==0) nonzero++; }
  view.close();
}
const descriptorBytes=Buffer.byteLength(JSON.stringify(result.shared));
const output={rpcMs:+rpcMs.toFixed(3),descriptorBytes,header:{width:header.width,height:header.height,originX:header.originX,originY:header.originY,payloadBytes:header.payloadBytes},openMs:{min:+Math.min(...openTimes).toFixed(3),max:+Math.max(...openTimes).toFixed(3),avg:+(openTimes.reduce((a,b)=>a+b,0)/openTimes.length).toFixed(3)},sampledNonzero:nonzero,checksum,pass:descriptorBytes<2048&&header.width===128&&header.height===128&&header.payloadBytes===128*128*4&&nonzero>0};
console.log(JSON.stringify(output,null,2));
socket.end();
