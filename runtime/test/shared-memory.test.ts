import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_VERSION,
  openWindowsSharedMemory,
  parseSharedMemoryHeader,
} from '../src/shared-memory.js';

test('shared memory header parses little-endian geometry and payload metadata', () => {
  const memory = new ArrayBuffer(64);
  const view = new DataView(memory);
  view.setUint32(0, SHARED_MEMORY_MAGIC, true);
  view.setUint32(4, SHARED_MEMORY_VERSION, true);
  view.setUint32(8, 512, true);
  view.setUint32(12, 256, true);
  view.setInt32(16, -10, true);
  view.setInt32(20, 20, true);
  view.setUint32(24, 1024, true);
  view.setBigUint64(28, 77n, true);
  assert.deepEqual(parseSharedMemoryHeader(memory), {
    width: 512,
    height: 256,
    originX: -10,
    originY: 20,
    payloadBytes: 1024,
    frameSeq: 77n,
  });
});

test('shared memory opener is explicitly unavailable off Windows', async () => {
  if (process.platform === 'win32') return;
  await assert.rejects(
    () => openWindowsSharedMemory({
      name: 'Local\\missing', sizeBytes: 64, headerBytes: 64, width: 1, height: 1,
      originX: 0, originY: 0, format: 'mask8', frameSeq: 0,
    }),
    /only be opened on win32/,
  );
});
