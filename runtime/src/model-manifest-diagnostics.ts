/**
 * #342 canonical, config-driven model & runtime DLL manifest diagnostics.
 *
 * One source of truth for expected filenames, ABI/runtime requirements and env
 * override names. No absolute drive letters or machine paths live here: every
 * search root comes from the caller's configuration/env. When anything is
 * absent or misaligned, the resolver returns a structured diagnostic instead of
 * silently dropping the reason.
 */
import { statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { OS_PERCEPTION_RUNTIME } from './os-perception-model-manifest.js';

export const MODEL_MANIFEST_PROTOCOL = 'newtype.model-runtime-manifest-diagnostics.v1' as const;
export const MODEL_MANIFEST_SCHEMA_VERSION = 1 as const;
export const MODEL_MANIFEST_MODEL_DIR_ENV = 'NEWTYPE_MODEL_DIR' as const;
export const MODEL_MANIFEST_ENV = Object.freeze({
  MODEL_DIR: 'NEWTYPE_MODEL_DIR',
  MOBILESAM_ENCODER: 'NEWTYPE_MOBILESAM_ENCODER',
  MOBILESAM_DECODER: 'NEWTYPE_MOBILESAM_DECODER',
  LAMA_MODEL: 'NEWTYPE_LAMA_MODEL',
  VAD_MODEL: 'NEWTYPE_VAD_MODEL',
  ASR_ENCODER: 'NEWTYPE_ASR_ENCODER',
  ASR_DECODER: 'NEWTYPE_ASR_DECODER',
  ASR_JOINER: 'NEWTYPE_ASR_JOINER',
  ASR_TOKENS: 'NEWTYPE_ASR_TOKENS',
  EYETRAX_MODEL: 'NEWTYPE_EYETRAX_MODEL',
  ONNXRUNTIME_DLL: 'NEWTYPE_ONNXRUNTIME_DLL',
  SHERPA_ONNX_LIBRARY: 'NEWTYPE_SHERPA_ONNX_LIBRARY',
} as const);

export type ModelArtifactFamily = 'mobile-sam' | 'inpainting-lama' | 'silero-vad' | 'asr-zipformer' | 'eyetrax' | 'onnxruntime' | 'sherpa-onnx';
export type ModelArtifactId =
  | 'mobile_sam_encoder' | 'mobile_sam_decoder' | 'inpainting_lama' | 'silero_vad'
  | 'asr_encoder' | 'asr_decoder' | 'asr_joiner' | 'asr_tokens'
  | 'eyetrax_model' | 'onnxruntime_dll' | 'sherpa_onnx_c_api';
export type ModelArtifactSearchKind = 'model-directory' | 'runtime-dll' | 'home-directory';
export type ModelArtifactFormat = 'onnx' | 'tokens' | 'pickle' | 'shared-library';

export interface ModelArtifactFilenameAlias {
  readonly filename: string;
  /** Why this alternate name exists (source location of the deployment drift). */
  readonly source: string;
  readonly drift: 'filename-alias-drift';
}
export interface ModelAbiRequirement {
  readonly format: ModelArtifactFormat;
  readonly runtime: string;
  readonly apiVersion: string | null;
  readonly runtimeVersion: string | null;
  readonly requiredFeatures: readonly string[];
  readonly requiredExports: readonly string[];
  readonly expectation: string;
  /** Config-provided ABI evidence is compared with this canonical token. */
  readonly evidenceKey: string;
}
export interface CanonicalModelArtifact {
  readonly id: ModelArtifactId;
  readonly family: ModelArtifactFamily;
  readonly role: string;
  readonly canonicalFilename: string;
  /** Canonical name first; known deployment filename aliases follow. */
  readonly expectedFilenames: readonly string[];
  readonly filenameAliases: readonly ModelArtifactFilenameAlias[];
  readonly envOverrideName: string;
  readonly searchKind: ModelArtifactSearchKind;
  /** Relative directory under the configured root (e.g. '.newtype' for EyeTrax). */
  readonly relativeSubdirectory: string | null;
  /** Human-facing canonical pattern (e.g. '~/.newtype/eyetrax-model.pkl'). */
  readonly expectedPathPattern: string | null;
  readonly abi: ModelAbiRequirement;
}

const ORT_API_VERSION = OS_PERCEPTION_RUNTIME.features.find((feature) => /^api-\d+$/.test(feature)) ?? 'api-24';
const ORT_RUNTIME_FEATURES = [...OS_PERCEPTION_RUNTIME.features];
const ORT_EVIDENCE_KEY = 'ort:' + ORT_API_VERSION + ':directml:' + OS_PERCEPTION_RUNTIME.version;
const ORT_MODEL_ABI: ModelAbiRequirement = Object.freeze({
  format: 'onnx', runtime: OS_PERCEPTION_RUNTIME.name, apiVersion: ORT_API_VERSION, runtimeVersion: OS_PERCEPTION_RUNTIME.version,
  requiredFeatures: ORT_RUNTIME_FEATURES, requiredExports: [],
  expectation: OS_PERCEPTION_RUNTIME.name + ' ' + OS_PERCEPTION_RUNTIME.version + ' ' + ORT_API_VERSION + ' (DirectML then CPU, load-dynamic)',
  evidenceKey: 'onnx:ort-api-24-directml',
});
const SHERPA_REQUIRED_EXPORTS = [
  'SherpaOnnxGetVersionStr', 'SherpaOnnxCreateOnlineRecognizer', 'SherpaOnnxDestroyOnlineRecognizer',
  'SherpaOnnxCreateOnlineStream', 'SherpaOnnxDestroyOnlineStream', 'SherpaOnnxOnlineStreamAcceptWaveform',
  'SherpaOnnxIsOnlineStreamReady', 'SherpaOnnxDecodeOnlineStream', 'SherpaOnnxGetOnlineStreamResultAsJson',
  'SherpaOnnxDestroyOnlineStreamResultJson', 'SherpaOnnxOnlineStreamInputFinished',
  'SherpaOnnxCreateVoiceActivityDetector', 'SherpaOnnxDestroyVoiceActivityDetector',
  'SherpaOnnxVoiceActivityDetectorAcceptWaveform', 'SherpaOnnxVoiceActivityDetectorDetected',
  'SherpaOnnxVoiceActivityDetectorFront', 'SherpaOnnxVoiceActivityDetectorPop',
  'SherpaOnnxVoiceActivityDetectorClear', 'SherpaOnnxVoiceActivityDetectorEmpty', 'SherpaOnnxVoiceActivityDetectorFlush',
] as const;
const SHERPA_C_API_ABI: ModelAbiRequirement = Object.freeze({
  format: 'shared-library', runtime: 'sherpa-onnx C API', apiVersion: null, runtimeVersion: null,
  requiredFeatures: ['load-dynamic', 'streaming-zipformer', 'silero-vad'],
  requiredExports: SHERPA_REQUIRED_EXPORTS,
  expectation: 'sherpa-onnx C API shared library (load-dynamic) exporting the online recognizer and Silero VAD entrypoints',
  evidenceKey: 'sherpa-onnx-c-api:required-exports',
});
const MOBILE_SAM_DECODER_ALIAS: ModelArtifactFilenameAlias = Object.freeze({
  filename: 'mobilesam.decoder.onnx', source: 'native/win-layer1/src/ai_service.rs', drift: 'filename-alias-drift',
});
const SILERO_VAD_ALIAS: ModelArtifactFilenameAlias = Object.freeze({
  filename: 'silero-vad.onnx', source: 'native/win-layer1/src/ai_service.rs + ai/vision.rs', drift: 'filename-alias-drift',
});

export const MODEL_MANIFEST_ARTIFACTS: readonly CanonicalModelArtifact[] = Object.freeze([
  {
    id: 'mobile_sam_encoder', family: 'mobile-sam', role: 'image-encoder', canonicalFilename: 'mobile_sam_image_encoder.onnx',
    expectedFilenames: ['mobile_sam_image_encoder.onnx'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.MOBILESAM_ENCODER,
    searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null, abi: ORT_MODEL_ABI,
  },
  {
    id: 'mobile_sam_decoder', family: 'mobile-sam', role: 'mask-decoder', canonicalFilename: 'sam_mask_decoder_single.onnx',
    expectedFilenames: ['sam_mask_decoder_single.onnx', 'mobilesam.decoder.onnx'], filenameAliases: [MOBILE_SAM_DECODER_ALIAS],
    envOverrideName: MODEL_MANIFEST_ENV.MOBILESAM_DECODER, searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null, abi: ORT_MODEL_ABI,
  },
  {
    id: 'inpainting_lama', family: 'inpainting-lama', role: 'non-destructive inpainter', canonicalFilename: 'inpainting_lama_2025jan.onnx',
    expectedFilenames: ['inpainting_lama_2025jan.onnx'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.LAMA_MODEL,
    searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null, abi: ORT_MODEL_ABI,
  },
  {
    id: 'silero_vad', family: 'silero-vad', role: 'voice activity detector', canonicalFilename: 'silero_vad.onnx',
    expectedFilenames: ['silero_vad.onnx', 'silero-vad.onnx'], filenameAliases: [SILERO_VAD_ALIAS],
    envOverrideName: MODEL_MANIFEST_ENV.VAD_MODEL, searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null,
    abi: Object.freeze({ format: 'onnx', runtime: 'sherpa-onnx C API', apiVersion: null, runtimeVersion: null,
      requiredFeatures: ['sherpa-onnx', 'silero-vad'], requiredExports: [], expectation: 'Silero VAD ONNX model configured at 16 kHz / 512-sample window by sherpa-onnx', evidenceKey: 'onnx:sherpa-onnx-silero-vad' }),
  },
  {
    id: 'asr_encoder', family: 'asr-zipformer', role: 'streaming encoder', canonicalFilename: 'encoder.onnx',
    expectedFilenames: ['encoder.onnx'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.ASR_ENCODER,
    searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null,
    abi: Object.freeze({ format: 'onnx', runtime: 'sherpa-onnx C API', apiVersion: null, runtimeVersion: null,
      requiredFeatures: ['sherpa-onnx', 'streaming-zipformer'], requiredExports: [], expectation: 'zipformer streaming encoder ONNX consumed by sherpa-onnx online recognizer', evidenceKey: 'onnx:sherpa-onnx-zipformer-encoder' }),
  },
  {
    id: 'asr_decoder', family: 'asr-zipformer', role: 'streaming decoder', canonicalFilename: 'decoder.onnx',
    expectedFilenames: ['decoder.onnx'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.ASR_DECODER,
    searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null,
    abi: Object.freeze({ format: 'onnx', runtime: 'sherpa-onnx C API', apiVersion: null, runtimeVersion: null,
      requiredFeatures: ['sherpa-onnx', 'streaming-zipformer'], requiredExports: [], expectation: 'zipformer streaming decoder ONNX consumed by sherpa-onnx online recognizer', evidenceKey: 'onnx:sherpa-onnx-zipformer-decoder' }),
  },
  {
    id: 'asr_joiner', family: 'asr-zipformer', role: 'streaming joiner', canonicalFilename: 'joiner.onnx',
    expectedFilenames: ['joiner.onnx'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.ASR_JOINER,
    searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null,
    abi: Object.freeze({ format: 'onnx', runtime: 'sherpa-onnx C API', apiVersion: null, runtimeVersion: null,
      requiredFeatures: ['sherpa-onnx', 'streaming-zipformer'], requiredExports: [], expectation: 'zipformer streaming joiner ONNX consumed by sherpa-onnx online recognizer', evidenceKey: 'onnx:sherpa-onnx-zipformer-joiner' }),
  },
  {
    id: 'asr_tokens', family: 'asr-zipformer', role: 'token table', canonicalFilename: 'tokens.txt',
    expectedFilenames: ['tokens.txt'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.ASR_TOKENS,
    searchKind: 'model-directory', relativeSubdirectory: null, expectedPathPattern: null,
    abi: Object.freeze({ format: 'tokens', runtime: 'sherpa-onnx online recognizer', apiVersion: null, runtimeVersion: null,
      requiredFeatures: ['sherpa-onnx', 'streaming-zipformer'], requiredExports: [], expectation: 'sherpa-onnx tokens.txt symbol table matching the zipformer joiner vocabulary', evidenceKey: 'tokens:sherpa-onnx-zipformer' }),
  },
  {
    id: 'eyetrax_model', family: 'eyetrax', role: 'gaze calibration model', canonicalFilename: 'eyetrax-model.pkl',
    expectedFilenames: ['eyetrax-model.pkl'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.EYETRAX_MODEL,
    searchKind: 'home-directory', relativeSubdirectory: '.newtype', expectedPathPattern: '~/.newtype/eyetrax-model.pkl',
    abi: Object.freeze({ format: 'pickle', runtime: 'eyetrax Python sidecar', apiVersion: null, runtimeVersion: null,
      requiredFeatures: ['eyetrax'], requiredExports: [], expectation: 'eyetrax calibration pickle produced by eyetrax_calibrate.py and consumed via --model by eyetrax_sidecar.py', evidenceKey: 'pickle:eyetrax-sidecar-model' }),
  },
  {
    id: 'onnxruntime_dll', family: 'onnxruntime', role: 'DirectML + CPU ONNX Runtime DLL', canonicalFilename: 'onnxruntime.dll',
    expectedFilenames: ['onnxruntime.dll'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.ONNXRUNTIME_DLL,
    searchKind: 'runtime-dll', relativeSubdirectory: null, expectedPathPattern: null,
    abi: Object.freeze({ format: 'shared-library', runtime: OS_PERCEPTION_RUNTIME.name, apiVersion: ORT_API_VERSION, runtimeVersion: OS_PERCEPTION_RUNTIME.version,
      requiredFeatures: ORT_RUNTIME_FEATURES, requiredExports: [], expectation: 'DirectML-enabled onnxruntime.dll matching pykeio/ort ' + OS_PERCEPTION_RUNTIME.version + ' (' + ORT_API_VERSION + ', load-dynamic, DirectML then CPU)', evidenceKey: ORT_EVIDENCE_KEY }),
  },
  {
    id: 'sherpa_onnx_c_api', family: 'sherpa-onnx', role: 'ASR/VAD C API library', canonicalFilename: 'sherpa-onnx-c-api.dll',
    expectedFilenames: ['sherpa-onnx-c-api.dll'], filenameAliases: [], envOverrideName: MODEL_MANIFEST_ENV.SHERPA_ONNX_LIBRARY,
    searchKind: 'runtime-dll', relativeSubdirectory: null, expectedPathPattern: null, abi: SHERPA_C_API_ABI,
  },
]);

export const MODEL_MANIFEST_ARTIFACT_IDS: readonly ModelArtifactId[] = Object.freeze(MODEL_MANIFEST_ARTIFACTS.map((artifact) => artifact.id));
export const MODEL_MANIFEST_BY_ID: Readonly<Record<ModelArtifactId, CanonicalModelArtifact>> = Object.freeze(
  Object.fromEntries(MODEL_MANIFEST_ARTIFACTS.map((artifact) => [artifact.id, artifact])) as Record<ModelArtifactId, CanonicalModelArtifact>,
);

export type ModelManifestDiagnosticReason = 'missing' | 'filename-alias-drift' | 'empty-file' | 'abi-mismatch';
export interface ModelFileStat { readonly exists: boolean; readonly isFile: boolean; readonly size: number; }
export type ModelManifestStat = (path: string) => ModelFileStat | null;
export interface ModelSearchAttempt {
  readonly path: string; readonly filename: string; readonly kind: 'canonical' | 'alias' | 'env-override';
  readonly exists: boolean; readonly isFile: boolean; readonly sizeBytes: number | null;
}
export interface ModelManifestSearchConfig {
  readonly modelDirectories?: readonly string[];
  readonly runtimeDirectories?: readonly string[];
  readonly extraSearchDirectories?: readonly string[];
  readonly workingDirectory?: string | null;
  readonly homeDirectory?: string | null;
}
export interface ResolveModelManifestOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly config?: ModelManifestSearchConfig;
  readonly statFile?: ModelManifestStat;
  /** Optional caller-observed ABI evidence keyed by canonical artifact id. */
  readonly abiEvidence?: Readonly<Partial<Record<ModelArtifactId, string>>>;
}
export interface ModelManifestEffectiveConfig {
  readonly modelDirectories: readonly string[];
  readonly runtimeDirectories: readonly string[];
  readonly extraSearchDirectories: readonly string[];
  readonly workingDirectory: string | null;
  readonly homeDirectory: string | null;
}
export interface ModelArtifactDiagnostic {
  readonly artifactId: ModelArtifactId;
  readonly canonicalArtifactId: ModelArtifactId;
  readonly reason: ModelManifestDiagnosticReason;
  readonly canonicalFilename: string;
  readonly expectedFilenames: readonly string[];
  readonly expectedPath: string | null;
  readonly expectedPathPattern: string | null;
  readonly abiRequirement: ModelAbiRequirement;
  readonly primaryEnvOverrideName: string;
  readonly envOverrideNames: readonly string[];
  readonly searchedPaths: readonly string[];
  readonly searched: readonly ModelSearchAttempt[];
  readonly matchedPath: string | null;
  readonly observedAbi: string | null;
  readonly message: string;
  readonly action: string;
}
export interface ModelArtifactResolution {
  readonly artifactId: ModelArtifactId;
  readonly status: 'aligned' | ModelManifestDiagnosticReason;
  readonly aligned: boolean;
  readonly usable: boolean;
  readonly resolvedPath: string | null;
  readonly matchedFilename: string | null;
  readonly matchedVia: 'canonical' | 'alias' | 'env-override' | null;
  readonly expectedFilenames: readonly string[];
  readonly canonicalExpectedPath: string | null;
  readonly envOverrideNames: readonly string[];
  readonly abiRequirement: ModelAbiRequirement;
  readonly searchedPaths: readonly string[];
  readonly searched: readonly ModelSearchAttempt[];
  readonly diagnostic: ModelArtifactDiagnostic | null;
}
export interface ModelManifestResolution {
  readonly protocol: typeof MODEL_MANIFEST_PROTOCOL;
  readonly schemaVersion: typeof MODEL_MANIFEST_SCHEMA_VERSION;
  readonly complete: boolean;
  readonly aligned: boolean;
  readonly config: ModelManifestEffectiveConfig;
  readonly manifestations: typeof MODEL_MANIFEST_ARTIFACTS;
  readonly artifacts: readonly ModelArtifactResolution[];
  readonly diagnostics: readonly ModelArtifactDiagnostic[];
  readonly summary: { readonly total: number; readonly aligned: number; readonly diagnostics: number; readonly byReason: Readonly<Record<ModelManifestDiagnosticReason, number>> };
}

function clean(value: unknown): string | null { return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null; }
function uniq(values: readonly string[]): string[] { const out: string[] = []; const seen = new Set<string>(); for (const value of values) { const key = value; if (seen.has(key)) continue; seen.add(key); out.push(value); } return out; }
function dirList(values: readonly string[] | undefined): string[] { return (values || []).map((value) => value.trim()).filter((value) => value.length > 0); }

/** Build effective search roots from explicit config + env without any hardcoded paths. */
export function effectiveModelManifestConfig(options: { readonly env?: Readonly<Record<string, string | undefined>>; readonly config?: ModelManifestSearchConfig } = {}): ModelManifestEffectiveConfig {
  const env = options.env ?? process.env; const cfg = options.config ?? {};
  const envModelDir = clean(env[MODEL_MANIFEST_MODEL_DIR_ENV]);
  let modelDirectories = dirList(cfg.modelDirectories);
  if (modelDirectories.length === 0 && envModelDir) modelDirectories = [envModelDir];
  const workingDirectory = clean(cfg.workingDirectory);
  if (modelDirectories.length === 0 && workingDirectory) modelDirectories = [workingDirectory];
  let runtimeDirectories = dirList(cfg.runtimeDirectories);
  if (runtimeDirectories.length === 0 && workingDirectory) runtimeDirectories = [workingDirectory];
  let homeDirectory = clean(cfg.homeDirectory);
  if (!homeDirectory) homeDirectory = clean(env.USERPROFILE) ?? clean(env.HOME);
  return Object.freeze({
    modelDirectories: Object.freeze(uniq(modelDirectories)), runtimeDirectories: Object.freeze(uniq(runtimeDirectories)),
    extraSearchDirectories: Object.freeze(uniq(dirList(cfg.extraSearchDirectories))),
    workingDirectory, homeDirectory,
  });
}

function rootDirectoriesFor(artifact: CanonicalModelArtifact, config: ModelManifestEffectiveConfig): string[] {
  if (artifact.searchKind === 'home-directory') return config.homeDirectory ? [config.homeDirectory] : [];
  if (artifact.searchKind === 'runtime-dll') return uniq([...config.runtimeDirectories, ...config.modelDirectories, ...config.extraSearchDirectories]);
  return uniq([...config.modelDirectories, ...config.extraSearchDirectories]);
}
function searchDirectory(artifact: CanonicalModelArtifact, rootDirectory: string): string {
  return artifact.relativeSubdirectory ? join(rootDirectory, artifact.relativeSubdirectory) : rootDirectory;
}
function envOverrideNamesFor(artifact: CanonicalModelArtifact): string[] {
  const names = [artifact.envOverrideName];
  if (artifact.searchKind !== 'home-directory' && !names.includes(MODEL_MANIFEST_MODEL_DIR_ENV)) names.push(MODEL_MANIFEST_MODEL_DIR_ENV);
  return names;
}
function defaultStatFile(path: string): ModelFileStat | null {
  try { const stat = statSync(path); return { exists: true, isFile: stat.isFile(), size: stat.size }; } catch { return null; }
}
function attemptFromStat(path: string, filename: string, kind: ModelSearchAttempt['kind'], stat: ModelFileStat | null): ModelSearchAttempt {
  if (!stat || !stat.exists) return { path, filename, kind, exists: false, isFile: false, sizeBytes: null };
  return { path, filename, kind, exists: true, isFile: stat.isFile, sizeBytes: stat.size };
}
function observedAbiFor(id: ModelArtifactId, evidence: ResolveModelManifestOptions['abiEvidence']): string | null {
  const value = evidence ? evidence[id] : undefined; return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function diagnostic(
  artifact: CanonicalModelArtifact, reason: ModelManifestDiagnosticReason,
  details: { readonly expectedPath: string | null; readonly searched: readonly ModelSearchAttempt[]; readonly matchedPath: string | null; readonly observedAbi: string | null; readonly extra?: string },
): ModelArtifactDiagnostic {
  const searchedPaths = details.searched.map((attempt) => attempt.path);
  const envNames = envOverrideNamesFor(artifact);
  const canonical = artifact.canonicalFilename;
  const primaryEnv = artifact.envOverrideName;
  let message = ''; let action = '';
  if (reason === 'filename-alias-drift') {
    message = 'Found known filename alias for ' + artifact.id + ': expected canonical ' + canonical + ', found ' + (details.matchedPath || artifact.filenameAliases.map((alias) => alias.filename).join(' / ')) + '. ' + (details.extra || '');
    action = 'Rename the alias to ' + canonical + ' or set ' + primaryEnv + ' to the canonical file.';
  } else if (reason === 'empty-file') {
    message = 'Found ' + artifact.id + ' at ' + (details.matchedPath || canonical) + ' but the file is empty (0 bytes).';
    action = 'Replace the empty file with a valid ' + artifact.abi.expectation + ' artifact; otherwise set ' + primaryEnv + ' to the canonical file.';
  } else if (reason === 'abi-mismatch') {
    message = 'ABI mismatch for ' + artifact.id + ': expected ' + artifact.abi.evidenceKey + ', observed ' + (details.observedAbi || '(none)') + '; file ' + (details.matchedPath || '(not found)') + '.';
    action = 'Install/provide an artifact matching ' + artifact.abi.expectation + ' and update the ABI evidence or ' + primaryEnv + '.';
  } else {
    message = 'Missing ' + artifact.id + ' (' + canonical + '): searched ' + searchedPaths.length + ' path(s).' + (details.extra ? ' ' + details.extra : '');
    action = 'Set ' + primaryEnv + ' to a valid file or place ' + canonical + ' under the configured model directory (' + MODEL_MANIFEST_MODEL_DIR_ENV + ').';
  }
  return Object.freeze({
    artifactId: artifact.id, canonicalArtifactId: artifact.id, reason, canonicalFilename: canonical,
    expectedFilenames: [...artifact.expectedFilenames], expectedPath: details.expectedPath, expectedPathPattern: artifact.expectedPathPattern,
    abiRequirement: artifact.abi, primaryEnvOverrideName: primaryEnv, envOverrideNames: envNames,
    searchedPaths, searched: details.searched, matchedPath: details.matchedPath, observedAbi: details.observedAbi,
    message, action,
  });
}

function resolveOne(artifact: CanonicalModelArtifact, config: ModelManifestEffectiveConfig, env: Readonly<Record<string,string|undefined>>, statFile: ModelManifestStat, abiEvidence: ResolveModelManifestOptions['abiEvidence']): ModelArtifactResolution {
  const envNames = envOverrideNamesFor(artifact);
  const roots = rootDirectoriesFor(artifact, config);
  const canonicalPath = roots.length > 0 ? join(searchDirectory(artifact, roots[0]!), artifact.canonicalFilename) : null;
  const envValue = clean(env[artifact.envOverrideName]);
  let attempts: ModelSearchAttempt[] = [];
  if (envValue) {
    attempts = [attemptFromStat(envValue, basename(envValue), 'env-override', statFile(envValue))];
  } else {
    const ordered: string[] = []; const seen = new Set<string>();
    for (let fileIndex = 0; fileIndex < artifact.expectedFilenames.length; fileIndex += 1) {
      const filename = artifact.expectedFilenames[fileIndex]!;
      const kind: ModelSearchAttempt['kind'] = fileIndex === 0 ? 'canonical' : 'alias';
      for (const root of roots) { const candidate = join(searchDirectory(artifact, root), filename); if (seen.has(candidate)) continue; seen.add(candidate); ordered.push(candidate + '\u0000' + filename + '\u0000' + kind); }
    }
    attempts = ordered.map((encoded) => { const [path, filename, kind] = encoded.split('\u0000') as [string, string, ModelSearchAttempt['kind']]; return attemptFromStat(path, filename, kind, statFile(path)); });
  }
  const canonicalFile = attempts.find((attempt) => attempt.kind === 'canonical' && attempt.isFile === true) || null;
  const aliasFile = attempts.find((attempt) => attempt.kind === 'alias' && attempt.isFile === true) || null;
  const overrideFile = attempts.find((attempt) => attempt.kind === 'env-override' && attempt.isFile === true) || null;
  const selected = envValue ? overrideFile : (canonicalFile ?? aliasFile);
  const observedAbi = observedAbiFor(artifact.id, abiEvidence);
  const abiMismatch = observedAbi !== null && observedAbi !== artifact.abi.evidenceKey;
  const matchedVia: ModelArtifactResolution['matchedVia'] = selected ? (envValue ? 'env-override' : (selected.kind === 'canonical' ? 'canonical' : 'alias')) : null;
  let status: ModelArtifactResolution['status']; let diag: ModelArtifactDiagnostic | null = null;
  if (!selected) {
    const existingButNotFile = attempts.filter((attempt) => attempt.exists && !attempt.isFile).map((attempt) => attempt.path);
    status = 'missing';
    diag = diagnostic(artifact, 'missing', { expectedPath: canonicalPath, searched: attempts, matchedPath: null, observedAbi, extra: existingButNotFile.length ? 'Path(s) exist but are not regular files: ' + existingButNotFile.join(', ') : '' });
  } else if (selected.sizeBytes !== null && selected.sizeBytes <= 0) {
    status = 'empty-file';
    diag = diagnostic(artifact, 'empty-file', { expectedPath: canonicalPath, searched: attempts, matchedPath: selected.path, observedAbi });
  } else if (abiMismatch) {
    status = 'abi-mismatch';
    diag = diagnostic(artifact, 'abi-mismatch', { expectedPath: canonicalPath, searched: attempts, matchedPath: selected.path, observedAbi });
  } else if (selected.kind === 'alias') {
    status = 'filename-alias-drift';
    const alias = artifact.filenameAliases.find((item) => item.filename === selected.filename);
    diag = diagnostic(artifact, 'filename-alias-drift', { expectedPath: canonicalPath, searched: attempts, matchedPath: selected.path, observedAbi, extra: alias ? 'Alias source: ' + alias.source + '.' : '' });
  } else { status = 'aligned'; }
  const usable = !!selected && !abiMismatch && selected.sizeBytes !== null && selected.sizeBytes > 0;
  return Object.freeze({
    artifactId: artifact.id, status, aligned: status === 'aligned', usable,
    resolvedPath: selected ? selected.path : null, matchedFilename: selected ? selected.filename : null, matchedVia,
    expectedFilenames: [...artifact.expectedFilenames], canonicalExpectedPath: canonicalPath,
    envOverrideNames: envNames, abiRequirement: artifact.abi, searchedPaths: attempts.map((attempt) => attempt.path), searched: attempts,
    diagnostic: diag,
  });
}

/** Resolve every canonical artifact and emit explicit structured diagnostics. */
export function resolveModelManifest(options: ResolveModelManifestOptions = {}): ModelManifestResolution {
  const env = options.env ?? process.env;
  const config = effectiveModelManifestConfig({ env, config: options.config });
  const statFile = options.statFile ?? defaultStatFile;
  const artifacts = MODEL_MANIFEST_ARTIFACTS.map((artifact) => resolveOne(artifact, config, env, statFile, options.abiEvidence));
  const diagnostics = artifacts.map((item) => item.diagnostic).filter((item): item is ModelArtifactDiagnostic => item !== null);
  const byReason: Record<ModelManifestDiagnosticReason, number> = { missing: 0, 'filename-alias-drift': 0, 'empty-file': 0, 'abi-mismatch': 0 };
  for (const item of diagnostics) byReason[item.reason] += 1;
  const aligned = artifacts.filter((item) => item.aligned).length;
  return Object.freeze({
    protocol: MODEL_MANIFEST_PROTOCOL, schemaVersion: MODEL_MANIFEST_SCHEMA_VERSION, complete: diagnostics.length === 0, aligned: diagnostics.length === 0,
    config, manifestations: MODEL_MANIFEST_ARTIFACTS, artifacts, diagnostics,
    summary: { total: artifacts.length, aligned, diagnostics: diagnostics.length, byReason },
  });
}

export const resolveModelManifestArtifacts = resolveModelManifest;
