import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  createUniversalOsPerceptionManifest,
  OS_PERCEPTION_EXECUTION_PROVIDERS,
  OS_PERCEPTION_LICENSE,
  OS_PERCEPTION_MAX_ARTIFACT_BYTES,
  OS_PERCEPTION_MODEL_CONTRACT,
  type OsPerceptionModelArtifact,
  type UniversalOsPerceptionManifest,
} from '../src/os-perception-model-manifest.js';
import {
  OsPerceptionModelError,
  isSafeOsPerceptionArtifactPath,
  loadUniversalOsPerceptionModels,
  parseUniversalOsPerceptionManifestJson,
  selectExecutionProvider,
  validateUniversalOsPerceptionManifest,
} from '../src/os-perception-model-loader.js';

interface Fixture {
  readonly root: string;
  readonly modelRoot: string;
  readonly manifest: UniversalOsPerceptionManifest;
  readonly files: Readonly<Record<string, Buffer>>;
}

const ENCODER = Buffer.from('newtype fixture | MobileSAM image encoder | non-real tiny weights | v1');
const DECODER = Buffer.from('newtype fixture | MobileSAM mask decoder | non-real tiny weights | v1');
const LAMA = Buffer.from('newtype fixture | inpainting_lama ONNX | non-destructive fixture bytes | v1');

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function pin(path: string, bytes: Buffer, role?: string): OsPerceptionModelArtifact {
  return {
    ...(role !== undefined ? { role } : {}),
    path,
    bytes: bytes.length,
    sha256: sha256(bytes),
  };
}

async function makeFixture(t: test.TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'inframe-os-perception-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modelRoot = join(root, 'models');
  const files: Record<string, Buffer> = {
    'mobilesam/mobile_sam_image_encoder.onnx': ENCODER,
    'mobilesam/mobilesam.decoder.onnx': DECODER,
    'lama/inpainting_lama.onnx': LAMA,
  };
  for (const [relative, bytes] of Object.entries(files)) {
    const absolute = join(modelRoot, relative);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, bytes);
  }
  const manifest = createUniversalOsPerceptionManifest({
    artifacts: {
      MobileSAM: [
        pin('mobilesam/mobile_sam_image_encoder.onnx', ENCODER, 'image-encoder'),
        pin('mobilesam/mobilesam.decoder.onnx', DECODER, 'mask-decoder'),
      ],
      inpainting_lama: [pin('lama/inpainting_lama.onnx', LAMA, 'model')],
    },
  });
  return { root, modelRoot, manifest, files };
}

function cloneManifest(manifest: UniversalOsPerceptionManifest): any {
  return JSON.parse(JSON.stringify(manifest));
}

async function expectAsyncCode(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof OsPerceptionModelError, 'expected OsPerceptionModelError, got ' + String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

function expectSyncCode(fn: () => unknown, code: string, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof OsPerceptionModelError, 'expected OsPerceptionModelError, got ' + String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('universal OS-layer contract fixes Apache-2.0, pykeio/ort DirectML->CPU, MobileSAM and inpainting_lama', () => {
  assert.equal(OS_PERCEPTION_LICENSE, 'Apache-2.0');
  assert.equal(OS_PERCEPTION_MODEL_CONTRACT.scope, 'os-layer');
  assert.equal(OS_PERCEPTION_MODEL_CONTRACT.license, 'Apache-2.0');
  assert.deepEqual(OS_PERCEPTION_EXECUTION_PROVIDERS, ['directml', 'cpu']);
  const runtime = OS_PERCEPTION_MODEL_CONTRACT.runtime;
  assert.equal(runtime.name, 'pykeio/ort');
  assert.equal(runtime.package, 'ort');
  assert.equal(runtime.version, '2.0.0-rc.15');
  assert.equal(runtime.license, 'Apache-2.0');
  assert.ok(runtime.features.includes('directml'));
  assert.deepEqual(runtime.executionProviders, ['directml', 'cpu']);
  const required = OS_PERCEPTION_MODEL_CONTRACT.requiredModels;
  assert.deepEqual(required.map((model) => model.id), ['MobileSAM', 'inpainting_lama']);
  assert.deepEqual(required.map((model) => model.task), ['segmentation', 'inpainting']);
  assert.ok(required.every((model) => model.license === 'Apache-2.0' && model.format === 'onnx' && model.nonDestructive === true));
  assert.match(required[0]!.upstream, /MobileSAM/);
  assert.match(required[1]!.upstream, /inpainting_lama/);
});

test('valid manifest verifies every pinned artifact with matching SHA-256 and byte size', async (t) => {
  const fixture = await makeFixture(t);
  const validated = validateUniversalOsPerceptionManifest(fixture.manifest);
  assert.deepEqual(validated, fixture.manifest);
  assert.deepEqual(parseUniversalOsPerceptionManifestJson(JSON.stringify(fixture.manifest)), fixture.manifest);

  const loaded = await loadUniversalOsPerceptionModels(
    JSON.parse(JSON.stringify(fixture.manifest)),
    { modelRoot: fixture.modelRoot, availableExecutionProviders: ['directml', 'cpu'] },
  );
  assert.equal(loaded.executionProvider, 'directml');
  assert.equal(loaded.providerFallbackUsed, false);
  assert.equal(loaded.manifest.scope, 'os-layer');
  assert.deepEqual(loaded.models.map((model) => model.id), ['MobileSAM', 'inpainting_lama']);
  assert.deepEqual(loaded.models.map((model) => model.task), ['segmentation', 'inpainting']);
  assert.ok(loaded.models.every((model) => model.license === 'Apache-2.0' && model.nonDestructive === true));
  const mobileSam = loaded.models[0]!;
  const lama = loaded.models[1]!;
  assert.equal(mobileSam.artifacts.length, 2);
  assert.equal(lama.artifacts.length, 1);
  for (const model of loaded.models) {
    for (const artifact of model.artifacts) {
      assert.equal(artifact.absolutePath, join(fixture.modelRoot, artifact.path));
      assert.equal(artifact.verifiedBytes, artifact.bytes);
      assert.equal(artifact.verifiedSha256, artifact.sha256.toLowerCase());
      assert.equal(artifact.verifiedSha256, sha256(fixture.files[artifact.path]!));
    }
  }
  assert.equal(lama.artifacts[0]!.role, 'model');
  assert.equal(mobileSam.artifacts[0]!.role, 'image-encoder');
});

test('execution provider selection prefers DirectML and deterministically falls back to CPU', async (t) => {
  const fixture = await makeFixture(t);
  const manifest = validateUniversalOsPerceptionManifest(fixture.manifest);
  assert.equal(selectExecutionProvider(manifest, ['directml', 'cpu']), 'directml');
  assert.equal(selectExecutionProvider(manifest, ['cpu', 'directml']), 'directml');
  assert.equal(selectExecutionProvider(manifest, ['cpu']), 'cpu');
  expectSyncCode(() => selectExecutionProvider(manifest, ['cuda']), 'OS_PERCEPTION_PROVIDER_UNAVAILABLE', /directml -> cpu/);
  expectSyncCode(() => selectExecutionProvider(manifest, []), 'OS_PERCEPTION_PROVIDER_UNAVAILABLE');

  const directml = await loadUniversalOsPerceptionModels(fixture.manifest, {
    modelRoot: fixture.modelRoot,
    availableExecutionProviders: ['directml', 'cpu'],
  });
  assert.equal(directml.executionProvider, 'directml');
  assert.equal(directml.providerFallbackUsed, false);
  const cpuOnly = await loadUniversalOsPerceptionModels(fixture.manifest, {
    modelRoot: fixture.modelRoot,
    availableExecutionProviders: ['cpu'],
  });
  assert.equal(cpuOnly.executionProvider, 'cpu');
  assert.equal(cpuOnly.providerFallbackUsed, true);

  for (const providers of [['cpu', 'directml'], ['directml'], ['directml', 'cpu', 'cuda']]) {
    const invalid = cloneManifest(manifest);
    invalid.runtime.executionProviders = providers;
    expectSyncCode(() => validateUniversalOsPerceptionManifest(invalid), 'OS_PERCEPTION_PROVIDER_INVALID');
  }
});

test('SHA-256 digest mismatch fails closed with expected and actual digests', async (t) => {
  const fixture = await makeFixture(t);
  const target = join(fixture.modelRoot, 'mobilesam', 'mobile_sam_image_encoder.onnx');
  const mutated = Buffer.from(fixture.files['mobilesam/mobile_sam_image_encoder.onnx']!);
  mutated[mutated.length - 1] = mutated[mutated.length - 1]! ^ 0x5a;
  await writeFile(target, mutated);
  assert.equal(mutated.length, fixture.manifest.models[0]!.artifacts[0]!.bytes, 'mutation must keep size to isolate digest mismatch');

  await expectAsyncCode(
    loadUniversalOsPerceptionModels(fixture.manifest, { modelRoot: fixture.modelRoot }),
    'OS_PERCEPTION_DIGEST_MISMATCH',
    /SHA-256 digest mismatch for MobileSAM:.*expected [0-9a-f]{64}, got [0-9a-f]{64}/,
  );
});

test('missing and empty local model files fail closed with distinct actionable codes', async (t) => {
  const missingFixture = await makeFixture(t);
  await rm(join(missingFixture.modelRoot, 'lama', 'inpainting_lama.onnx'));
  await expectAsyncCode(
    loadUniversalOsPerceptionModels(missingFixture.manifest, { modelRoot: missingFixture.modelRoot }),
    'OS_PERCEPTION_FILE_NOT_FOUND',
    /inpainting_lama.*lama[\\/]inpainting_lama\.onnx/,
  );

  const emptyFixture = await makeFixture(t);
  await writeFile(join(emptyFixture.modelRoot, 'mobilesam', 'mobilesam.decoder.onnx'), Buffer.alloc(0));
  await expectAsyncCode(
    loadUniversalOsPerceptionModels(emptyFixture.manifest, { modelRoot: emptyFixture.modelRoot }),
    'OS_PERCEPTION_FILE_EMPTY',
    /local model file is empty for MobileSAM/,
  );
});

test('size mismatch and declared byte bounds fail closed', async (t) => {
  const fixture = await makeFixture(t);
  const target = join(fixture.modelRoot, 'lama', 'inpainting_lama.onnx');
  await writeFile(target, Buffer.concat([fixture.files['lama/inpainting_lama.onnx']!, Buffer.from('extra')]));
  await expectAsyncCode(
    loadUniversalOsPerceptionModels(fixture.manifest, { modelRoot: fixture.modelRoot }),
    'OS_PERCEPTION_SIZE_MISMATCH',
    /local model size mismatch for inpainting_lama:.*expected \d+ bytes, got \d+/,
  );

  const huge = cloneManifest(fixture.manifest);
  huge.models[0].artifacts[0].bytes = OS_PERCEPTION_MAX_ARTIFACT_BYTES + 1;
  expectSyncCode(() => validateUniversalOsPerceptionManifest(huge), 'OS_PERCEPTION_SIZE_OUT_OF_BOUNDS');

  const zero = cloneManifest(fixture.manifest);
  zero.models[0].artifacts[0].bytes = 0;
  expectSyncCode(() => validateUniversalOsPerceptionManifest(zero), 'OS_PERCEPTION_SIZE_OUT_OF_BOUNDS');

  const original = await makeFixture(t);
  await expectAsyncCode(
    loadUniversalOsPerceptionModels(original.manifest, {
      modelRoot: original.modelRoot,
      maxArtifactBytes: 8,
    }),
    'OS_PERCEPTION_SIZE_OUT_OF_BOUNDS',
    /outside configured bounds \[1, 8\]/,
  );
});

test('non-Apache-2.0 licenses are rejected at manifest, runtime and model levels', async (t) => {
  const fixture = await makeFixture(t);
  const manifest = validateUniversalOsPerceptionManifest(fixture.manifest);

  const top = cloneManifest(manifest);
  top.license = 'MIT';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(top), 'OS_PERCEPTION_LICENSE_DISALLOWED', /manifest\.license must be the literal Apache-2\.0/);

  const runtime = cloneManifest(manifest);
  runtime.runtime.license = 'GPL-3.0-only';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(runtime), 'OS_PERCEPTION_LICENSE_DISALLOWED', /manifest\.runtime\.license/);

  const model = cloneManifest(manifest);
  model.models[1].license = 'CC-BY-NC-4.0';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(model), 'OS_PERCEPTION_LICENSE_DISALLOWED', /models\[inpainting_lama\]\.license/);

  await expectAsyncCode(
    loadUniversalOsPerceptionModels(top, { modelRoot: fixture.modelRoot }),
    'OS_PERCEPTION_LICENSE_DISALLOWED',
  );
});

test('path traversal, absolute paths and manifest path aliases are rejected', async (t) => {
  const fixture = await makeFixture(t);
  const manifest = validateUniversalOsPerceptionManifest(fixture.manifest);
  const unsafePaths = [
    '../outside.onnx',
    'mobilesam/../../outside.onnx',
    '/etc/passwd',
    'C:/Windows/win.ini',
    'C:\\Windows\\win.ini',
    'mobilesam\\encoder.onnx',
    './encoder.onnx',
    'mobilesam//encoder.onnx',
    'mobilesam/./encoder.onnx',
    'mobilesam/encoder.onnx/',
  ];
  for (const unsafePath of unsafePaths) {
    assert.equal(isSafeOsPerceptionArtifactPath(unsafePath), false, 'expected unsafe path: ' + unsafePath);
    const bad = cloneManifest(manifest);
    bad.models[0].artifacts[0].path = unsafePath;
    expectSyncCode(() => validateUniversalOsPerceptionManifest(bad), 'OS_PERCEPTION_PATH_DISALLOWED', /safe relative POSIX path/);
  }
  assert.equal(isSafeOsPerceptionArtifactPath('mobilesam/mobile_sam_image_encoder.onnx'), true);

  const traversal = cloneManifest(manifest);
  traversal.models[1].artifacts[0].path = '../escape/lama.onnx';
  await expectAsyncCode(
    loadUniversalOsPerceptionModels(traversal, { modelRoot: fixture.modelRoot }),
    'OS_PERCEPTION_PATH_DISALLOWED',
  );
});

test('manifest schema validation rejects malformed kind, scope, models, task, sha and runtime metadata', async (t) => {
  const fixture = await makeFixture(t);
  const manifest = validateUniversalOsPerceptionManifest(fixture.manifest);

  const badKind = cloneManifest(manifest);
  badKind.kind = 'other';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(badKind), 'OS_PERCEPTION_MANIFEST_INVALID', /kind must be/);

  const badVersion = cloneManifest(manifest);
  badVersion.schemaVersion = 2;
  expectSyncCode(() => validateUniversalOsPerceptionManifest(badVersion), 'OS_PERCEPTION_MANIFEST_INVALID', /schemaVersion/);

  const wallpaperOnly = cloneManifest(manifest);
  wallpaperOnly.scope = 'wallpaper-only';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(wallpaperOnly), 'OS_PERCEPTION_MANIFEST_INVALID', /os-layer/);

  const missingModel = cloneManifest(manifest);
  missingModel.models = missingModel.models.slice(0, 1);
  expectSyncCode(() => validateUniversalOsPerceptionManifest(missingModel), 'OS_PERCEPTION_MANIFEST_INVALID', /exactly the MobileSAM/);

  const duplicateModel = cloneManifest(manifest);
  duplicateModel.models[1].id = 'MobileSAM';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(duplicateModel), 'OS_PERCEPTION_MANIFEST_INVALID', /duplicate model id/);

  const badTask = cloneManifest(manifest);
  badTask.models[0].task = 'inpainting';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(badTask), 'OS_PERCEPTION_MANIFEST_INVALID', /must have task segmentation/);

  const badDestructive = cloneManifest(manifest);
  badDestructive.models[1].nonDestructive = false;
  expectSyncCode(() => validateUniversalOsPerceptionManifest(badDestructive), 'OS_PERCEPTION_MANIFEST_INVALID', /nonDestructive/);

  const badSha = cloneManifest(manifest);
  badSha.models[0].artifacts[0].sha256 = 'a'.repeat(63);
  expectSyncCode(() => validateUniversalOsPerceptionManifest(badSha), 'OS_PERCEPTION_MANIFEST_INVALID', /sha256 must be 64 hex/);

  const badRuntime = cloneManifest(manifest);
  badRuntime.runtime.name = 'fake/ort';
  expectSyncCode(() => validateUniversalOsPerceptionManifest(badRuntime), 'OS_PERCEPTION_RUNTIME_UNSUPPORTED', /pykeio\/ort/);

  const noDirectMl = cloneManifest(manifest);
  noDirectMl.runtime.features = ['api-24'];
  expectSyncCode(() => validateUniversalOsPerceptionManifest(noDirectMl), 'OS_PERCEPTION_RUNTIME_UNSUPPORTED', /directml/);

  expectSyncCode(() => parseUniversalOsPerceptionManifestJson('{not-json'), 'OS_PERCEPTION_MANIFEST_INVALID', /could not be parsed/);
});
