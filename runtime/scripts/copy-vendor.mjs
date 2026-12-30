// tsc does not emit .mjs/.d.mts assets; copy the vendored floating-ui runtime
// (bundles, type declarations and LICENSE) into dist.
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = join(root, 'src', 'vendor');
const targetDir = join(root, 'dist', 'src', 'vendor');
mkdirSync(targetDir, { recursive: true });
// Bundle (.mjs), declaration (.d.mts/.d.ts) and license files must ship together:
// a consumer resolving the declaration next to the bundle must find it (issue #123).
const copied = [];
for (const file of readdirSync(sourceDir, { withFileTypes: true })) {
  if (!file.isFile()) continue;
  const isRuntime = /\.mjs$/.test(file.name);
  const isDeclaration = /\.d\.mts$|\.d\.ts$/.test(file.name);
  const isLicense = /^LICENSE/i.test(file.name);
  if (!isRuntime && !isDeclaration && !isLicense) continue;
  const source = join(sourceDir, file.name);
  if (!existsSync(source)) continue;
  cpSync(source, join(targetDir, file.name));
  copied.push(file.name);
}
if (!copied.length) {
  console.warn('no vendored floating-ui files found in src/vendor');
} else {
  console.log(`vendored floating-ui runtime copied to dist (${copied.length} files): ${copied.join(', ')}`);
}
