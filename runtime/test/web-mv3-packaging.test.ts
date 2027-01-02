import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWebMv3UnpackedExtension } from '../src/web-mv3/index.js';

const extensionDir = fileURLToPath(new URL('../../../extensions/web-mv3/', import.meta.url));

test('web-mv3 packaging: builds a validated unpacked extension and preserves icons', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-pack-'));
  try {
    const source = join(scratch, 'source');
    const out = join(scratch, 'out');
    cpSync(extensionDir, source, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
    manifest.icons = { '16': 'icons/icon16.png' };
    writeFileSync(join(source, 'manifest.json'), JSON.stringify(manifest));
    mkdirSync(join(source, 'icons'), { recursive: true });
    writeFileSync(join(source, 'icons', 'icon16.png'), Buffer.from([137, 80, 78, 71]));

    const built = buildWebMv3UnpackedExtension({ sourceDir: source, outDir: out });
    assert.deepEqual(built.manifest.icons, { '16': 'icons/icon16.png' });
    const outManifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    assert.deepEqual(outManifest.icons, { '16': 'icons/icon16.png' });
    assert.ok(existsSync(join(out, 'icons', 'icon16.png')));
    assert.ok(built.files.includes('icons/icon16.png'));
    assert.ok(built.files.includes('service-worker.js'));
    assert.ok(built.totalReferencedBytes > 0);
    assert.ok(readFileSync(join(out, 'service-worker.js'), 'utf8').includes('newtype-web-mv3'));
    assert.deepEqual(built.files, [...built.files].sort());
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
