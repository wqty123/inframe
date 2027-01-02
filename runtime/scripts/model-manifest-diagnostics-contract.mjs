#!/usr/bin/env node
/** Contract check for #342 canonical model & runtime DLL manifest diagnostics (no Cargo). */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)); const root = resolve(here, '..', '..');
const mod = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'model-manifest-diagnostics.js')).href);
const artifacts = mod.MODEL_MANIFEST_ARTIFACTS;

function makeBase(base) {
  const modelDir = join(base, 'models'), runtimeDir = join(base, 'runtime-dlls'), homeDir = join(base, 'home');
  mkdirSync(modelDir, { recursive: true }); mkdirSync(runtimeDir, { recursive: true }); mkdirSync(join(homeDir, '.newtype'), { recursive: true });
  return { modelDir, runtimeDir, homeDir, config: { modelDirectories: [modelDir], runtimeDirectories: [runtimeDir], homeDirectory: homeDir, workingDirectory: modelDir } };
}
function pathFor(artifact, env, canonical = true) {
  const filename = canonical ? artifact.canonicalFilename : artifact.filenameAliases[0]?.filename ?? artifact.canonicalFilename;
  if (artifact.searchKind === 'home-directory') return join(env.homeDir, artifact.relativeSubdirectory ?? '', filename);
  if (artifact.searchKind === 'runtime-dll') return join(env.runtimeDir, filename);
  return join(env.modelDir, filename);
}
function writeAll(env, options = {}) {
  const skip = options.skip || new Set(); const alias = options.alias || new Set();
  for (const artifact of artifacts) {
    if (skip.has(artifact.id)) continue;
    const path = pathFor(artifact, env, !alias.has(artifact.id));
    writeFileSync(path, 'fixture bytes for ' + artifact.id + '\n');
  }
}
function run(env, extra = {}) { return mod.resolveModelManifest({ config: env.config, env: {}, ...extra }); }

async function main() {
  const base = mkdtempSync(join(tmpdir(), 'newtype-model-manifest-diagnostics-contract-'));
  let summary = null; let failure = null; let cleanup = null;
  try {
    assert.equal(artifacts.length, 11); assert.equal(mod.MODEL_MANIFEST_PROTOCOL, 'newtype.model-runtime-manifest-diagnostics.v1');
    const by = mod.MODEL_MANIFEST_BY_ID;
    assert.equal(by.mobile_sam_decoder.canonicalFilename, 'sam_mask_decoder_single.onnx');
    assert.deepEqual(by.mobile_sam_decoder.expectedFilenames, ['sam_mask_decoder_single.onnx', 'mobilesam.decoder.onnx']);
    assert.equal(by.silero_vad.canonicalFilename, 'silero_vad.onnx');
    assert.deepEqual(by.silero_vad.expectedFilenames, ['silero_vad.onnx', 'silero-vad.onnx']);
    assert.equal(by.inpainting_lama.canonicalFilename, 'inpainting_lama_2025jan.onnx');
    assert.equal(by.eyetrax_model.expectedPathPattern, '~/.newtype/eyetrax-model.pkl');
    assert.equal(by.onnxruntime_dll.abi.apiVersion, 'api-24'); assert.equal(by.onnxruntime_dll.abi.runtimeVersion, '2.0.0-rc.15');
    assert.ok(by.onnxruntime_dll.abi.requiredFeatures.includes('directml'));
    assert.ok(by.sherpa_onnx_c_api.abi.requiredExports.includes('SherpaOnnxCreateOnlineRecognizer'));
    assert.equal(by.mobile_sam_decoder.envOverrideName, 'NEWTYPE_MOBILESAM_DECODER');
    assert.equal(by.silero_vad.envOverrideName, 'NEWTYPE_VAD_MODEL');
    assert.equal(by.onnxruntime_dll.envOverrideName, 'NEWTYPE_ONNXRUNTIME_DLL');
    assert.equal(by.sherpa_onnx_c_api.envOverrideName, 'NEWTYPE_SHERPA_ONNX_LIBRARY');
    assert.equal(by.inpainting_lama.envOverrideName, 'NEWTYPE_LAMA_MODEL'); assert.equal(by.eyetrax_model.envOverrideName, 'NEWTYPE_EYETRAX_MODEL');
    assert.ok(!JSON.stringify(artifacts).match(/[A-Za-z]:[\\/]/), 'manifest contains a hardcoded drive-letter path');

    const alignedEnv = makeBase(join(base, 'aligned')); writeAll(alignedEnv);
    const evidence = Object.fromEntries(artifacts.map((artifact) => [artifact.id, artifact.abi.evidenceKey]));
    const aligned = run(alignedEnv, { abiEvidence: evidence });
    assert.equal(aligned.complete, true); assert.equal(aligned.aligned, true); assert.equal(aligned.diagnostics.length, 0);
    assert.equal(aligned.artifacts.length, 11); assert.equal(aligned.artifacts.filter((item) => item.status === 'aligned').length, 11);
    assert.equal(aligned.artifacts.find((item) => item.artifactId === 'eyetrax_model').resolvedPath, join(alignedEnv.homeDir, '.newtype', 'eyetrax-model.pkl'));

    const aliasEnv = makeBase(join(base, 'alias-drift')); writeAll(aliasEnv, { alias: new Set(['mobile_sam_decoder', 'silero_vad']) });
    const drift = run(aliasEnv); assert.equal(drift.complete, false); assert.equal(drift.diagnostics.length, 2);
    assert.equal(drift.summary.byReason['filename-alias-drift'], 2);
    const decoder = drift.artifacts.find((item) => item.artifactId === 'mobile_sam_decoder');
    assert.equal(decoder.status, 'filename-alias-drift'); assert.equal(decoder.matchedVia, 'alias'); assert.equal(decoder.matchedFilename, 'mobilesam.decoder.onnx');
    assert.ok(decoder.diagnostic.expectedFilenames.includes('sam_mask_decoder_single.onnx')); assert.ok(decoder.diagnostic.expectedFilenames.includes('mobilesam.decoder.onnx'));
    assert.ok(decoder.diagnostic.envOverrideNames.includes('NEWTYPE_MOBILESAM_DECODER'));
    assert.ok(decoder.diagnostic.searchedPaths.includes(join(aliasEnv.modelDir, 'sam_mask_decoder_single.onnx')));
    assert.equal(decoder.diagnostic.abiRequirement.apiVersion, 'api-24');
    const vad = drift.artifacts.find((item) => item.artifactId === 'silero_vad'); assert.equal(vad.diagnostic.reason, 'filename-alias-drift');
    assert.equal(vad.matchedFilename, 'silero-vad.onnx');

    const missingEnv = makeBase(join(base, 'missing')); writeAll(missingEnv, { skip: new Set(['inpainting_lama']) });
    const missing = run(missingEnv); assert.equal(missing.complete, false); assert.equal(missing.diagnostics.length, 1);
    const md = missing.diagnostics[0]; assert.equal(md.reason, 'missing'); assert.equal(md.artifactId, 'inpainting_lama');
    assert.deepEqual(md.expectedFilenames, ['inpainting_lama_2025jan.onnx']); assert.equal(md.abiRequirement.apiVersion, 'api-24');
    assert.ok(md.searchedPaths[0].endsWith('inpainting_lama_2025jan.onnx')); assert.ok(md.searchedPaths[0].startsWith(missingEnv.modelDir));
    assert.ok(md.envOverrideNames.includes('NEWTYPE_LAMA_MODEL')); assert.ok(md.message.includes('Missing'));

    const emptyEnv = makeBase(join(base, 'empty')); writeAll(emptyEnv);
    writeFileSync(pathFor(by.mobile_sam_encoder, emptyEnv), '');
    const empty = run(emptyEnv); assert.equal(empty.diagnostics.length, 1); assert.equal(empty.diagnostics[0].reason, 'empty-file');
    assert.equal(empty.diagnostics[0].artifactId, 'mobile_sam_encoder'); assert.equal(empty.diagnostics[0].matchedPath, pathFor(by.mobile_sam_encoder, emptyEnv));

    const abi = run(alignedEnv, { abiEvidence: { ...evidence, onnxruntime_dll: 'ort:api-23:directml:wrong' } });
    assert.equal(abi.diagnostics.length, 1); assert.equal(abi.diagnostics[0].reason, 'abi-mismatch');
    assert.equal(abi.diagnostics[0].artifactId, 'onnxruntime_dll'); assert.equal(abi.diagnostics[0].observedAbi, 'ort:api-23:directml:wrong');
    assert.equal(abi.diagnostics[0].abiRequirement.apiVersion, 'api-24');

    const overrideEnv = { ...alignedEnv.config, modelDirectories: [alignedEnv.modelDir], runtimeDirectories: [alignedEnv.runtimeDir], homeDirectory: alignedEnv.homeDir };
    const overrideMissing = mod.resolveModelManifest({ config: overrideEnv, env: { NEWTYPE_MOBILESAM_DECODER: join(base, 'does-not-exist', 'manual-decoder.onnx') } });
    const on = overrideMissing.diagnostics.find((item) => item.artifactId === 'mobile_sam_decoder');
    assert.equal(on.reason, 'missing'); assert.equal(on.searched.length, 1); assert.equal(on.searched[0].kind, 'env-override');
    assert.equal(on.searchedPaths[0], join(base, 'does-not-exist', 'manual-decoder.onnx'));

    const fromEnv = mod.effectiveModelManifestConfig({ env: { NEWTYPE_MODEL_DIR: alignedEnv.modelDir, USERPROFILE: alignedEnv.homeDir }, config: { runtimeDirectories: [alignedEnv.runtimeDir] } });
    assert.deepEqual(fromEnv.modelDirectories, [alignedEnv.modelDir]); assert.equal(fromEnv.homeDirectory, alignedEnv.homeDir);

    summary = { ok: true, artifactCount: artifacts.length, checks: ['manifest names/env/ABI/drift', 'aligned 11/11', 'filename-alias-drift 2', 'missing', 'empty-file', 'abi-mismatch', 'env-override exclusive', 'env config roots', 'no drive-letter literals'], alignment: { aligned: aligned.summary, drift: drift.summary, missing: missing.summary, empty: empty.diagnostics.map((item) => item.reason), abi: abi.diagnostics.map((item) => item.reason) } };
    console.log('model manifest diagnostics contract: PASS');
    console.log('artifactCount=' + artifacts.length + ' aligned=' + aligned.artifacts.filter((item) => item.aligned).length + '/11');
    console.log('aliasDrift=' + JSON.stringify(drift.diagnostics.map((item) => ({ id: item.artifactId, expected: item.expectedFilenames, matched: item.matchedPath, env: item.envOverrideNames }))));
    console.log('missing=' + JSON.stringify({ id: md.artifactId, expectedFilenames: md.expectedFilenames, searchedPaths: md.searchedPaths, envOverrideNames: md.envOverrideNames }));
  } catch (error) { failure = error; } finally {
    let removed = false; try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); removed = true; } catch (error) { console.error('cleanup failed: ' + error); }
    cleanup = { tempRemoved: removed, tempKept: false };
  }
  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('MODEL_MANIFEST_DIAGNOSTICS_CONTRACT_RESULT=' + JSON.stringify({ ...summary, cleanup }));
  if (failure) throw failure;
  assert.equal(cleanup.tempRemoved, true);
}
main().catch((error) => { console.error('MODEL_MANIFEST_DIAGNOSTICS_CONTRACT_FAILED: ' + (error && error.stack ? error.stack : String(error))); process.exitCode = 1; });
