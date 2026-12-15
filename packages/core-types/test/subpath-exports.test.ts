import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const srcDir = join(packageRoot, 'src');
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  name: string;
  exports: Record<string, { types?: string; import?: string }>;
};

const moduleNames = readdirSync(srcDir)
  .filter((f) => f.endsWith('.ts') && f !== 'index.ts')
  .map((f) => f.slice(0, -'.ts'.length))
  .sort();

test('package name is @inframe/core-types so subpath self-references resolve', () => {
  assert.equal(pkg.name, '@inframe/core-types');
});

test('every src module has a granular subpath export pointing at built artifacts', () => {
  for (const name of moduleNames) {
    const entry = pkg.exports[`./${name}`];
    assert.ok(entry, `missing exports["./${name}"]`);
    assert.equal(entry.types, `./dist/src/${name}.d.ts`);
    assert.equal(entry.import, `./dist/src/${name}.js`);
    assert.ok(existsSync(join(packageRoot, entry.types)), `missing declaration ${entry.types}`);
    assert.ok(existsSync(join(packageRoot, entry.import)), `missing runtime module ${entry.import}`);
  }
  // Root entry remains the barrel.
  assert.deepEqual(pkg.exports['.'], {
    types: './dist/src/index.d.ts',
    import: './dist/src/index.js',
  });
});

test('subpath exports cover exactly the files in src/', () => {
  const subpaths = Object.keys(pkg.exports)
    .filter((k) => k !== '.')
    .map((k) => k.replace(/^\.\//, ''))
    .sort();
  assert.deepEqual(subpaths, moduleNames);
});

test('runtime subpaths resolve through Node self-reference and match the barrel', async () => {
  const root = (await import('@inframe/core-types')) as Record<string, unknown>;
  const rootKeys = Object.keys(root).sort();

  const subpathKeys: string[] = [];
  for (const name of moduleNames) {
    const mod = (await import(`@inframe/core-types/${name}`)) as Record<string, unknown>;
    subpathKeys.push(...Object.keys(mod));
    for (const [key, value] of Object.entries(mod)) {
      assert.equal(root[key], value, `export "${key}" from subpath ${name} differs from the barrel`);
    }
  }

  // The barrel is `export *` over all subpaths, so the union of runtime exports must match it.
  assert.deepEqual([...new Set(subpathKeys)].sort(), rootKeys);
});

test('policy subpath carries its runtime constants', async () => {
  const policy = (await import('@inframe/core-types/policy')) as {
    DEFAULT_POLICY_EXCLUDES?: readonly string[];
    HARD_PROTECTED_EXCLUDES?: readonly string[];
  };
  assert.ok(policy.DEFAULT_POLICY_EXCLUDES?.includes('password_field'));
  assert.ok(policy.HARD_PROTECTED_EXCLUDES?.includes('editable_input'));
  assert.ok(!policy.HARD_PROTECTED_EXCLUDES?.includes('code_block'));
});
