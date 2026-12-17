// tsc does not emit .mjs assets; copy the vendored floating-ui runtime into dist.
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(root, 'dist', 'src', 'vendor'), { recursive: true });
for (const file of ['floating-ui.core.mjs', 'floating-ui.utils.mjs']) {
  cpSync(join(root, 'src', 'vendor', file), join(root, 'dist', 'src', 'vendor', file));
}
console.log('vendored floating-ui runtime copied to dist');
