import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeLayer1Client, NativeLayer1Error } from '../src/index.js';

const enabled = process.env['INFRAME_NATIVE_E2E'] === '1';

interface FrameNodeAddon {
  mapRead(handle: number, size: number): Buffer;
  mapWrite(handle: number, size: number, offset: number, value: number): void;
  closeHandle(handle: number): void;
}

function fnv1a64(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x00000100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of bytes) {
    hash = (hash ^ BigInt(b)) & mask;
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

describe('frame-node mapper (P4-3)', { skip: !enabled }, () => {
  it('maps a frame handle duplicated into the Node process and both processes observe the same bytes', async (t) => {
    const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const daemon = join(root, 'native/win-layer1/target/debug/win-layer1.exe');
    const addonDll = join(root, 'native/frame-node/target/debug/inframe_frame_node.dll');
    assert.ok(existsSync(daemon), `missing daemon binary: ${daemon}`);
    assert.ok(existsSync(addonDll), `missing frame-node addon: ${addonDll}`);

    const temp = mkdtempSync(join(tmpdir(), 'inframe-frame-node-'));
    const addonPath = join(temp, 'inframe_frame_node.node');
    copyFileSync(addonDll, addonPath);
    const require = createRequire(import.meta.url);
    const addon = require(addonPath) as FrameNodeAddon;

    const client = new NativeLayer1Client({ binaryPath: daemon, defaultTimeoutMs: 20_000 });
    client.start();
    try {
      const init = await client.init({
        capabilities: {
          overlay: false,
          capture: true,
          uia: false,
          hotkey: false,
          ocr: false,
          input: false,
          actions: false,
          ai: false,
        },
      });
      assert.equal(init.capabilities.capture, true);

      const frame = await client.frameCreate(16, 16);
      assert.equal(frame.size, 1024);
      assert.equal(frame.stride, 64);
      assert.equal(frame.encoding, 'bgra8');
      assert.ok(frame.handle !== 0);
      assert.ok(!JSON.stringify(frame).toLowerCase().includes('base64'));

      const zeroProbe = await client.frameProbe(frame.frameId);
      assert.equal(zeroProbe.size, 1024);
      assert.equal(zeroProbe.hashHex, fnv1a64(new Uint8Array(1024)));
      assert.equal(zeroProbe.firstByte, 0);

      // Duplicate the daemon's section handle into *this* Node process. The
      // addon then maps it directly with MapViewOfFile — Node's own API has no
      // FFI, so no Base64/chunk IPC is involved anywhere in this path.
      const peer = await client.frameDuplicate(frame.frameId, process.pid);
      assert.ok(peer.handle !== 0);
      assert.notEqual(peer.handle, frame.handle);
      assert.equal(peer.size, 1024);

      addon.mapWrite(peer.handle, peer.size, 0, 0xa5);
      addon.mapWrite(peer.handle, peer.size, 1023, 0x5a);

      const mapped = addon.mapRead(peer.handle, peer.size);
      assert.equal(mapped.length, 1024);
      assert.equal(mapped[0], 0xa5);
      assert.equal(mapped[1023], 0x5a);
      assert.equal(mapped[512], 0);

      // The daemon hashes its own live view of the frame: seeing 0xa5/0x5a at
      // the edges proves the write crossed processes through shared memory.
      const probe = await client.frameProbe(frame.frameId);
      assert.equal(probe.firstByte, 0xa5);
      assert.equal(probe.lastByte, 0x5a);
      assert.equal(probe.hashHex, fnv1a64(mapped));
      assert.notEqual(probe.hashHex, zeroProbe.hashHex);
      t.diagnostic(
        `INFRAME_FRAME_NODE_E2E nodePid=${process.pid} daemonHandle=${frame.handle} peerHandle=${peer.handle} size=${probe.size} zeroHash=${zeroProbe.hashHex} patchedHash=${probe.hashHex} first=0x${probe.firstByte.toString(16)} last=0x${probe.lastByte.toString(16)}`,
      );

      addon.closeHandle(peer.handle);
      assert.throws(() => addon.mapRead(peer.handle, peer.size), /MapViewOfFile failed/);

      const closed = await client.frameClose(frame.frameId);
      assert.equal(closed.closed, true);
      await assert.rejects(
        () => client.frameProbe(frame.frameId),
        (err: unknown) => err instanceof NativeLayer1Error && err.code === 'FRAME_UNAVAILABLE',
      );
    } finally {
      await client.shutdown();
      // Windows keeps a loaded `.node` image locked for the process lifetime;
      // best-effort cleanup only (the temp copy is removed on next reboot/cleanup).
      try {
        rmSync(temp, { recursive: true, force: true });
      } catch {
        // ignore EPERM/EBUSY from the still-loaded addon image
      }
    }
  });
});
