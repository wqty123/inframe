import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  MODEL_MANIFEST_ARTIFACTS, MODEL_MANIFEST_ARTIFACT_IDS, MODEL_MANIFEST_BY_ID, MODEL_MANIFEST_ENV,
  MODEL_MANIFEST_PROTOCOL, effectiveModelManifestConfig, resolveModelManifest,
  type CanonicalModelArtifact, type ModelFileStat,
} from '../src/model-manifest-diagnostics.js';

const MODEL_DIR = join('virtual-model-root');
const RUNTIME_DIR = join('virtual-runtime-root');
const HOME_DIR = join('virtual-home-root');

function pathFor(artifact: CanonicalModelArtifact, canonical = true): string {
  const filename = canonical ? artifact.canonicalFilename : artifact.filenameAliases[0]?.filename ?? artifact.canonicalFilename;
  if (artifact.searchKind === 'home-directory') return join(HOME_DIR, artifact.relativeSubdirectory ?? '', filename);
  if (artifact.searchKind === 'runtime-dll') return join(RUNTIME_DIR, filename);
  return join(MODEL_DIR, filename);
}
function canonicalFiles(size = 128): Map<string, number> {
  return new Map(MODEL_MANIFEST_ARTIFACTS.map((artifact) => [pathFor(artifact), size]));
}
function statFrom(map: Map<string, number>) {
  return (path: string): ModelFileStat | null => { const size = map.get(path); return size === undefined ? null : { exists: true, isFile: true, size }; };
}
const CONFIG = { modelDirectories: [MODEL_DIR], runtimeDirectories: [RUNTIME_DIR], homeDirectory: HOME_DIR };

function evidenceAll(): Record<string, string> {
  return Object.fromEntries(MODEL_MANIFEST_ARTIFACTS.map((artifact) => [artifact.id, artifact.abi.evidenceKey]));
}

test('model manifest: canonical ids, expected filenames, drift aliases, env names and ABI are unified', () => {
  assert.equal(MODEL_MANIFEST_ARTIFACT_IDS.length, 11);
  assert.deepEqual([...MODEL_MANIFEST_ARTIFACT_IDS].slice().sort(), [
    'asr_decoder', 'asr_encoder', 'asr_joiner', 'asr_tokens', 'eyetrax_model', 'inpainting_lama',
    'mobile_sam_decoder', 'mobile_sam_encoder', 'onnxruntime_dll', 'sherpa_onnx_c_api', 'silero_vad',
  ]);
  const by = MODEL_MANIFEST_BY_ID;
  assert.equal(by.mobile_sam_encoder.canonicalFilename, 'mobile_sam_image_encoder.onnx');
  assert.equal(by.mobile_sam_decoder.canonicalFilename, 'sam_mask_decoder_single.onnx');
  assert.deepEqual(by.mobile_sam_decoder.expectedFilenames, ['sam_mask_decoder_single.onnx', 'mobilesam.decoder.onnx']);
  assert.equal(by.mobile_sam_decoder.filenameAliases[0]?.filename, 'mobilesam.decoder.onnx');
  assert.equal(by.inpainting_lama.canonicalFilename, 'inpainting_lama_2025jan.onnx');
  assert.equal(by.silero_vad.canonicalFilename, 'silero_vad.onnx');
  assert.deepEqual(by.silero_vad.expectedFilenames, ['silero_vad.onnx', 'silero-vad.onnx']);
  assert.equal(by.silero_vad.filenameAliases[0]?.filename, 'silero-vad.onnx');
  assert.deepEqual([by.asr_encoder.canonicalFilename, by.asr_decoder.canonicalFilename, by.asr_joiner.canonicalFilename, by.asr_tokens.canonicalFilename], ['encoder.onnx', 'decoder.onnx', 'joiner.onnx', 'tokens.txt']);
  assert.equal(by.eyetrax_model.expectedPathPattern, '~/.newtype/eyetrax-model.pkl');
  assert.equal(by.eyetrax_model.relativeSubdirectory, '.newtype');
  assert.equal(by.onnxruntime_dll.canonicalFilename, 'onnxruntime.dll');
  assert.equal(by.sherpa_onnx_c_api.canonicalFilename, 'sherpa-onnx-c-api.dll');
  assert.equal(by.onnxruntime_dll.abi.apiVersion, 'api-24');
  assert.equal(by.onnxruntime_dll.abi.runtimeVersion, '2.0.0-rc.15');
  assert.ok(by.onnxruntime_dll.abi.requiredFeatures.includes('directml'));
  assert.ok(by.onnxruntime_dll.abi.expectation.includes('DirectML'));
  assert.ok(by.sherpa_onnx_c_api.abi.requiredExports.includes('SherpaOnnxCreateOnlineRecognizer'));
  assert.ok(by.sherpa_onnx_c_api.abi.requiredExports.includes('SherpaOnnxCreateVoiceActivityDetector'));
  assert.equal(by.mobile_sam_decoder.envOverrideName, MODEL_MANIFEST_ENV.MOBILESAM_DECODER);
  assert.equal(by.silero_vad.envOverrideName, MODEL_MANIFEST_ENV.VAD_MODEL);
  assert.equal(by.onnxruntime_dll.envOverrideName, MODEL_MANIFEST_ENV.ONNXRUNTIME_DLL);
  assert.equal(by.sherpa_onnx_c_api.envOverrideName, MODEL_MANIFEST_ENV.SHERPA_ONNX_LIBRARY);
  assert.equal(by.inpainting_lama.envOverrideName, 'NEWTYPE_LAMA_MODEL');
  assert.equal(by.eyetrax_model.envOverrideName, 'NEWTYPE_EYETRAX_MODEL');
  assert.ok(!JSON.stringify(MODEL_MANIFEST_ARTIFACTS).match(/[A-Za-z]:[\\/]/), 'manifest must not contain hardcoded drive letters');
  for (const artifact of MODEL_MANIFEST_ARTIFACTS) assert.ok(artifact.abi.expectation.length > 0 && artifact.abi.evidenceKey.length > 0);
});

test('model manifest: config/effective env roots and aligned canonical layout', () => {
  const cfg = effectiveModelManifestConfig({ env: { NEWTYPE_MODEL_DIR: MODEL_DIR, USERPROFILE: HOME_DIR }, config: { runtimeDirectories: [RUNTIME_DIR] } });
  assert.deepEqual(cfg.modelDirectories, [MODEL_DIR]);
  assert.deepEqual(cfg.runtimeDirectories, [RUNTIME_DIR]);
  assert.equal(cfg.homeDirectory, HOME_DIR);
  assert.equal(MODEL_MANIFEST_PROTOCOL, 'newtype.model-runtime-manifest-diagnostics.v1');
  const result = resolveModelManifest({ config: CONFIG, env: {}, statFile: statFrom(canonicalFiles(128)), abiEvidence: evidenceAll() });
  assert.equal(result.complete, true); assert.equal(result.aligned, true); assert.equal(result.diagnostics.length, 0);
  assert.equal(result.artifacts.length, 11); assert.equal(result.summary.aligned, 11); assert.equal(result.summary.diagnostics, 0);
  for (const artifact of result.artifacts) { assert.equal(artifact.status, 'aligned'); assert.equal(artifact.aligned, true); assert.equal(artifact.usable, true); assert.equal(artifact.matchedVia, 'canonical'); assert.equal(artifact.diagnostic, null); }
  assert.equal(result.artifacts.find((item) => item.artifactId === 'eyetrax_model')?.resolvedPath, join(HOME_DIR, '.newtype', 'eyetrax-model.pkl'));
  const decor = result.artifacts.find((item) => item.artifactId === 'mobile_sam_decoder');
  assert.ok(decor?.envOverrideNames.includes('NEWTYPE_MOBILESAM_DECODER')); assert.ok(decor?.envOverrideNames.includes('NEWTYPE_MODEL_DIR'));
  assert.equal(result.artifacts.find((item) => item.artifactId === 'onnxruntime_dll')?.resolvedPath, join(RUNTIME_DIR, 'onnxruntime.dll'));
});

test('model manifest: both known filename drifts produce actionable filename-alias-drift diagnostics', () => {
  const files = canonicalFiles(128);
  files.delete(pathFor(MODEL_MANIFEST_BY_ID.mobile_sam_decoder)); files.set(pathFor(MODEL_MANIFEST_BY_ID.mobile_sam_decoder, false), 128);
  files.delete(pathFor(MODEL_MANIFEST_BY_ID.silero_vad)); files.set(pathFor(MODEL_MANIFEST_BY_ID.silero_vad, false), 128);
  const result = resolveModelManifest({ config: CONFIG, env: {}, statFile: statFrom(files) });
  assert.equal(result.complete, false); assert.equal(result.summary.diagnostics, 2);
  assert.equal(result.summary.byReason['filename-alias-drift'], 2); assert.equal(result.summary.aligned, 9);
  for (const [id, aliasName, envName] of [['mobile_sam_decoder', 'mobilesam.decoder.onnx', 'NEWTYPE_MOBILESAM_DECODER'], ['silero_vad', 'silero-vad.onnx', 'NEWTYPE_VAD_MODEL']] as const) {
    const resolution = result.artifacts.find((item) => item.artifactId === id)!; const diag = resolution.diagnostic!;
    assert.equal(resolution.status, 'filename-alias-drift'); assert.equal(resolution.aligned, false); assert.equal(resolution.usable, true);
    assert.equal(resolution.matchedVia, 'alias'); assert.equal(resolution.matchedFilename, aliasName); assert.equal(resolution.resolvedPath, join(MODEL_DIR, aliasName));
    assert.equal(diag.reason, 'filename-alias-drift'); assert.equal(diag.artifactId, id); assert.equal(diag.canonicalFilename, MODEL_MANIFEST_BY_ID[id].canonicalFilename);
    assert.ok(diag.expectedFilenames.includes(MODEL_MANIFEST_BY_ID[id].canonicalFilename) && diag.expectedFilenames.includes(aliasName));
    assert.ok(diag.envOverrideNames.includes(envName)); assert.ok(diag.searchedPaths.includes(join(MODEL_DIR, MODEL_MANIFEST_BY_ID[id].canonicalFilename)));
    assert.ok(diag.searchedPaths.includes(resolution.resolvedPath!)); assert.equal(diag.matchedPath, resolution.resolvedPath);
    assert.ok(diag.abiRequirement.apiVersion === 'api-24' || diag.abiRequirement.format === 'onnx');
    assert.ok(diag.message.includes('canonical') && diag.action.includes(envName));
    assert.ok(diag.searched.some((attempt) => attempt.kind === 'alias' && attempt.exists && attempt.sizeBytes === 128));
  }
});

test('model manifest: missing artifact lists exact searched paths, env override names and ABI requirement', () => {
  const files = canonicalFiles(64); files.delete(pathFor(MODEL_MANIFEST_BY_ID.inpainting_lama));
  const result = resolveModelManifest({ config: CONFIG, env: {}, statFile: statFrom(files) });
  const resolution = result.artifacts.find((item) => item.artifactId === 'inpainting_lama')!; const diag = resolution.diagnostic!;
  assert.equal(resolution.status, 'missing'); assert.equal(resolution.resolvedPath, null); assert.equal(resolution.usable, false);
  assert.equal(diag.reason, 'missing'); assert.equal(diag.artifactId, 'inpainting_lama');
  assert.deepEqual(diag.expectedFilenames, ['inpainting_lama_2025jan.onnx']);
  assert.equal(diag.searchedPaths[0], join(MODEL_DIR, 'inpainting_lama_2025jan.onnx'));
  assert.equal(diag.searched.length, diag.searchedPaths.length);
  assert.ok(diag.envOverrideNames.includes('NEWTYPE_LAMA_MODEL')); assert.ok(diag.envOverrideNames.includes('NEWTYPE_MODEL_DIR'));
  assert.equal(diag.abiRequirement.apiVersion, 'api-24'); assert.equal(diag.abiRequirement.runtimeVersion, '2.0.0-rc.15');
  assert.ok(diag.message.includes('Missing') && diag.action.includes('NEWTYPE_LAMA_MODEL'));
  assert.equal(result.summary.byReason.missing, 1);
});

test('model manifest: env override is exclusive and missing override fails closed with its exact path', () => {
  const overridePath = join('virtual-override-root', 'manual-decoder.onnx');
  const result = resolveModelManifest({ config: CONFIG, env: { NEWTYPE_MOBILESAM_DECODER: overridePath }, statFile: statFrom(canonicalFiles(128)) });
  const resolution = result.artifacts.find((item) => item.artifactId === 'mobile_sam_decoder')!; const diag = resolution.diagnostic!;
  assert.equal(resolution.status, 'missing'); assert.equal(diag.reason, 'missing');
  assert.deepEqual(diag.searchedPaths, [overridePath]); assert.equal(diag.searched[0]?.kind, 'env-override');
  assert.ok(diag.envOverrideNames.includes('NEWTYPE_MOBILESAM_DECODER'));
  assert.ok(diag.message.includes('Missing')); assert.match(diag.message, /searched 1 path/);
});

test('model manifest: empty artifact reports empty-file and keeps the invalid path', () => {
  const files = canonicalFiles(128); files.set(pathFor(MODEL_MANIFEST_BY_ID.mobile_sam_encoder), 0);
  const result = resolveModelManifest({ config: CONFIG, env: {}, statFile: statFrom(files) });
  const resolution = result.artifacts.find((item) => item.artifactId === 'mobile_sam_encoder')!; const diag = resolution.diagnostic!;
  assert.equal(resolution.status, 'empty-file'); assert.equal(resolution.aligned, false); assert.equal(resolution.usable, false);
  assert.equal(diag.reason, 'empty-file'); assert.equal(diag.matchedPath, join(MODEL_DIR, 'mobile_sam_image_encoder.onnx'));
  assert.equal(diag.searched[0]?.sizeBytes, 0); assert.ok(diag.message.includes('0 bytes'));
  assert.ok(diag.envOverrideNames.includes('NEWTYPE_MOBILESAM_ENCODER')); assert.equal(diag.abiRequirement.runtimeVersion, '2.0.0-rc.15');
});

test('model manifest: config-provided ABI evidence mismatch reports expected vs observed ABI', () => {
  const result = resolveModelManifest({ config: CONFIG, env: {}, statFile: statFrom(canonicalFiles(128)), abiEvidence: { onnxruntime_dll: 'ort:api-23:directml:wrong' } });
  assert.equal(result.complete, false); assert.equal(result.summary.byReason['abi-mismatch'], 1);
  const resolution = result.artifacts.find((item) => item.artifactId === 'onnxruntime_dll')!; const diag = resolution.diagnostic!;
  assert.equal(resolution.status, 'abi-mismatch'); assert.equal(resolution.usable, false);
  assert.equal(diag.reason, 'abi-mismatch'); assert.equal(diag.observedAbi, 'ort:api-23:directml:wrong');
  assert.equal(diag.abiRequirement.apiVersion, 'api-24'); assert.equal(diag.abiRequirement.runtimeVersion, '2.0.0-rc.15');
  assert.ok(diag.message.includes('expected') && diag.message.includes('api-24'));
  assert.equal(diag.matchedPath, join(RUNTIME_DIR, 'onnxruntime.dll'));
});
