// Build a loadable unpacked Chrome/Edge MV3 extension from extensions/web-mv3
// using the validated manifest from runtime/src/web-mv3 (Refs #374).
//
// Usage (repo root):
//   npm run build
//   node runtime/scripts/build-web-mv3-extension.mjs
//   node runtime/scripts/build-web-mv3-extension.mjs --out <dir>
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sourceDir = join(root, 'extensions', 'web-mv3');
let outDir = join(root, 'runtime', 'dist', 'web-mv3-extension');
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === '--out') { outDir = resolve(process.argv[++i] || ''); }
  else if (arg.startsWith('--out=')) outDir = resolve(arg.slice('--out='.length));
  else throw new Error('unknown argument: ' + arg);
}

const builtModule = join(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js');
if (!existsSync(builtModule)) {
  console.error('runtime dist is missing; run `npm run build` first: ' + builtModule);
  process.exit(1);
}
const { buildWebMv3UnpackedExtension } = await import(pathToFileURL(builtModule).href);
const result = buildWebMv3UnpackedExtension({ sourceDir, outDir });
console.log('Web MV3 unpacked extension built:');
console.log('  source: ' + result.sourceDir);
console.log('  out:    ' + result.outDir);
console.log('  manifest: ' + result.manifest.name + ' v' + result.manifest.version + ' (MV' + result.manifest.manifest_version + ')');
console.log('  referenced files (' + result.files.length + '): ' + result.files.join(', '));
console.log('  referenced bytes: ' + result.totalReferencedBytes);
console.log('  manifest sha256: ' + (await import('node:crypto')).createHash('sha256').update(result.manifestJson).digest('hex'));
console.log('Load unpacked in chrome://extensions or edge://extensions from: ' + result.outDir);
