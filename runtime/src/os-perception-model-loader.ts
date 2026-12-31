/**
 * Universal OS-layer model manifest validation and SHA-256 verification loader
 * (#342).
 *
 * Pure TypeScript / Node built-ins only:
 * - validates manifest schema + Apache-2.0 license + path safety + provider
 *   preference before accepting any model file;
 * - stat/size-bound checks, then streams SHA-256 over exact local file bytes;
 * - fails closed with OsPerceptionModelError typed codes and actionable messages;
 * - never downloads weights, never executes them, never mutates a file.
 *
 * Works for arbitrary screen-region/UI-snapshot/overlay segmentation and the
 * Scenario G non-destructive inpainting path; it is not wallpaper-specific.
 */

import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';
import {
  OS_PERCEPTION_LICENSE,
  OS_PERCEPTION_MANIFEST_KIND,
  OS_PERCEPTION_MANIFEST_SCHEMA_VERSION,
  OS_PERCEPTION_MAX_ARTIFACT_BYTES,
  OS_PERCEPTION_MIN_ARTIFACT_BYTES,
  OS_PERCEPTION_MODEL_IDS,
  OS_PERCEPTION_MODEL_SCOPE,
  OS_PERCEPTION_MODEL_TASKS,
  type OsPerceptionExecutionProvider,
  type OsPerceptionModelArtifact,
  type OsPerceptionModelEntry,
  type OsPerceptionModelId,
  type OsPerceptionModelTask,
  type UniversalOsPerceptionManifest,
} from './os-perception-model-manifest.js';

export type OsPerceptionModelErrorCode =
  | 'OS_PERCEPTION_OPTIONS_INVALID'
  | 'OS_PERCEPTION_MANIFEST_INVALID'
  | 'OS_PERCEPTION_LICENSE_DISALLOWED'
  | 'OS_PERCEPTION_RUNTIME_UNSUPPORTED'
  | 'OS_PERCEPTION_PROVIDER_INVALID'
  | 'OS_PERCEPTION_PROVIDER_UNAVAILABLE'
  | 'OS_PERCEPTION_PATH_DISALLOWED'
  | 'OS_PERCEPTION_FILE_NOT_FOUND'
  | 'OS_PERCEPTION_FILE_EMPTY'
  | 'OS_PERCEPTION_SIZE_OUT_OF_BOUNDS'
  | 'OS_PERCEPTION_SIZE_MISMATCH'
  | 'OS_PERCEPTION_DIGEST_MISMATCH'
  | 'OS_PERCEPTION_READ_FAILED';

/** Structured fail-closed error for the universal model manifest/loader. */
export class OsPerceptionModelError extends Error {
  readonly code: OsPerceptionModelErrorCode;

  constructor(code: OsPerceptionModelErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'OsPerceptionModelError';
    this.code = code;
  }
}

const SHA256_HEX = /^[0-9a-fA-F]{64}$/;
const RUNTIME_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function manifestInvalid(message: string): never {
  throw new OsPerceptionModelError('OS_PERCEPTION_MANIFEST_INVALID', 'invalid universal OS perception manifest: ' + message);
}

function requireApacheLicense(value: unknown, field: string): void {
  if (value !== OS_PERCEPTION_LICENSE) {
    throw new OsPerceptionModelError(
      'OS_PERCEPTION_LICENSE_DISALLOWED',
      field + ' must be the literal Apache-2.0 license (got ' + describeValue(value) + ')',
    );
  }
}

/**
 * Safe manifest artifact paths are relative POSIX paths: no absolute path, no
 * drive prefix, no backslash and no '.'/'..'/empty path segments.
 */
export function isSafeOsPerceptionArtifactPath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return false;
  if (path.includes('\0') || path.includes('\\')) return false;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  const segments = path.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function expectedTaskFor(id: OsPerceptionModelId): OsPerceptionModelTask {
  return id === 'MobileSAM' ? 'segmentation' : 'inpainting';
}

/**
 * Validate the manifest structure, Apache-2.0 license fields, allowed paths,
 * artifact pin shape/size bounds and the fixed DirectML -> CPU provider
 * preference. Pure and synchronous; no filesystem access and no model loading.
 */
export function validateUniversalOsPerceptionManifest(input: unknown): UniversalOsPerceptionManifest {
  if (!isRecord(input)) manifestInvalid('manifest must be a JSON object');
  requireApacheLicense(input.license, 'manifest.license');
  if (input.kind !== OS_PERCEPTION_MANIFEST_KIND) {
    manifestInvalid('kind must be ' + OS_PERCEPTION_MANIFEST_KIND);
  }
  if (input.schemaVersion !== OS_PERCEPTION_MANIFEST_SCHEMA_VERSION) {
    manifestInvalid('schemaVersion must be ' + OS_PERCEPTION_MANIFEST_SCHEMA_VERSION);
  }
  if (input.scope !== OS_PERCEPTION_MODEL_SCOPE) {
    manifestInvalid('scope must be os-layer (a universal OS primitive, not wallpaper-only)');
  }
  if (typeof input.description !== 'string' || input.description.trim().length === 0) {
    manifestInvalid('description must be a non-empty string');
  }
  if (!isRecord(input.runtime)) manifestInvalid('runtime must be an object');
  const runtime = input.runtime;
  requireApacheLicense(runtime.license, 'manifest.runtime.license');
  if (runtime.name !== 'pykeio/ort' || runtime.package !== 'ort') {
    throw new OsPerceptionModelError(
      'OS_PERCEPTION_RUNTIME_UNSUPPORTED',
      'manifest.runtime must name the pykeio/ort crate (name="pykeio/ort", package="ort")',
    );
  }
  if (typeof runtime.version !== 'string' || !RUNTIME_VERSION.test(runtime.version)) {
    throw new OsPerceptionModelError('OS_PERCEPTION_RUNTIME_UNSUPPORTED', 'manifest.runtime.version must be a pinned ort version such as 2.0.0-rc.15');
  }
  if (typeof runtime.repository !== 'string' || !runtime.repository.startsWith('https://')) {
    throw new OsPerceptionModelError('OS_PERCEPTION_RUNTIME_UNSUPPORTED', 'manifest.runtime.repository must be an https URL');
  }
  if (!Array.isArray(runtime.features) || runtime.features.length === 0
    || runtime.features.some((feature) => typeof feature !== 'string' || feature.length === 0)) {
    throw new OsPerceptionModelError('OS_PERCEPTION_RUNTIME_UNSUPPORTED', 'manifest.runtime.features must be a non-empty string array');
  }
  if (!runtime.features.includes('directml')) {
    throw new OsPerceptionModelError('OS_PERCEPTION_RUNTIME_UNSUPPORTED', 'manifest.runtime.features must include directml');
  }
  if (!Array.isArray(runtime.executionProviders)
    || runtime.executionProviders.length !== 2
    || runtime.executionProviders[0] !== 'directml'
    || runtime.executionProviders[1] !== 'cpu') {
    throw new OsPerceptionModelError(
      'OS_PERCEPTION_PROVIDER_INVALID',
      'manifest.runtime.executionProviders must be ["directml", "cpu"] in preference order (CPU is the required fallback)',
    );
  }

  if (!Array.isArray(input.models) || input.models.length !== OS_PERCEPTION_MODEL_IDS.length) {
    manifestInvalid('models must contain exactly the MobileSAM segmentation and inpainting_lama inpainting entries');
  }
  const seenModels = new Set<string>();
  for (const model of input.models) {
    if (!isRecord(model)) manifestInvalid('every model entry must be an object');
    const id = model.id;
    if (typeof id !== 'string' || !OS_PERCEPTION_MODEL_IDS.includes(id as OsPerceptionModelId)) {
      manifestInvalid('unknown model id: ' + describeValue(id));
    }
    if (seenModels.has(id)) manifestInvalid('duplicate model id: ' + id);
    seenModels.add(id);
    const modelId = id as OsPerceptionModelId;
    if (model.task !== expectedTaskFor(modelId)) {
      manifestInvalid('model ' + modelId + ' must have task ' + expectedTaskFor(modelId) + ' (got ' + describeValue(model.task) + ')');
    }
    requireApacheLicense(model.license, 'models[' + modelId + '].license');
    if (model.format !== 'onnx') manifestInvalid('model ' + modelId + ' format must be onnx');
    if (model.nonDestructive !== true) manifestInvalid('model ' + modelId + ' must be nonDestructive=true');
    if (typeof model.upstream !== 'string' || !model.upstream.startsWith('https://')) {
      manifestInvalid('model ' + modelId + ' upstream must be an https URL');
    }
    if (!Array.isArray(model.artifacts) || model.artifacts.length === 0) {
      manifestInvalid('model ' + modelId + ' must declare at least one artifact');
    }
    const seenPaths = new Set<string>();
    for (const artifact of model.artifacts) {
      if (!isRecord(artifact)) manifestInvalid('model ' + modelId + ' artifact must be an object');
      if (typeof artifact.path !== 'string') manifestInvalid('model ' + modelId + ' artifact path must be a string');
      if (!isSafeOsPerceptionArtifactPath(artifact.path)) {
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_PATH_DISALLOWED',
          'model ' + modelId + ' artifact path is not a safe relative POSIX path: ' + describeValue(artifact.path),
        );
      }
      if (seenPaths.has(artifact.path)) manifestInvalid('model ' + modelId + ' has duplicate artifact path ' + artifact.path);
      seenPaths.add(artifact.path);
      if (typeof artifact.bytes !== 'number' || !Number.isSafeInteger(artifact.bytes)) {
        manifestInvalid('model ' + modelId + ' artifact bytes must be a safe integer');
      }
      if (artifact.bytes < OS_PERCEPTION_MIN_ARTIFACT_BYTES || artifact.bytes > OS_PERCEPTION_MAX_ARTIFACT_BYTES) {
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_SIZE_OUT_OF_BOUNDS',
          'model ' + modelId + ' declares artifact bytes ' + artifact.bytes + ' outside [' + OS_PERCEPTION_MIN_ARTIFACT_BYTES + ', ' + OS_PERCEPTION_MAX_ARTIFACT_BYTES + ']: ' + artifact.path,
        );
      }
      if (typeof artifact.sha256 !== 'string' || !SHA256_HEX.test(artifact.sha256)) {
        manifestInvalid('model ' + modelId + ' artifact sha256 must be 64 hex characters: ' + artifact.path);
      }
      if (artifact.role !== undefined && (typeof artifact.role !== 'string' || artifact.role.trim().length === 0)) {
        manifestInvalid('model ' + modelId + ' artifact role must be a non-empty string when present');
      }
    }
  }
  for (const requiredId of OS_PERCEPTION_MODEL_IDS) {
    if (!seenModels.has(requiredId)) manifestInvalid('missing required model entry ' + requiredId);
  }
  return input as unknown as UniversalOsPerceptionManifest;
}

/**
 * Choose the first manifest-preferred execution provider that the caller says
 * is actually available. The manifest fixes preference DirectML -> CPU; with
 * only CPU available this deterministically returns "cpu". Fails closed when
 * none of the requested providers is available.
 */
export function selectExecutionProvider(
  manifest: UniversalOsPerceptionManifest,
  availableProviders: readonly string[],
): OsPerceptionExecutionProvider {
  const available = new Set(availableProviders.filter((provider): provider is string => typeof provider === 'string'));
  for (const provider of manifest.runtime.executionProviders) {
    if (available.has(provider)) return provider;
  }
  throw new OsPerceptionModelError(
    'OS_PERCEPTION_PROVIDER_UNAVAILABLE',
    'no executable ONNX Runtime execution provider is available (requested ' + manifest.runtime.executionProviders.join(' -> ') + '; available: ' + (available.size > 0 ? [...available].join(', ') : 'none') + ')',
  );
}

export interface LoadOsPerceptionModelsOptions {
  /** Directory against which manifest-relative artifact paths are resolved. */
  readonly modelRoot: string;
  /** Providers the caller has probed. Omission uses the manifest preference list. */
  readonly availableExecutionProviders?: readonly string[];
  /** Lower expected-size bound (default 1 byte). */
  readonly minArtifactBytes?: number;
  /** Upper expected-size bound (default 8 GiB). */
  readonly maxArtifactBytes?: number;
}

export interface VerifiedOsPerceptionArtifact extends OsPerceptionModelArtifact {
  readonly modelId: OsPerceptionModelId;
  readonly absolutePath: string;
  readonly verifiedBytes: number;
  readonly verifiedSha256: string;
}

export interface VerifiedOsPerceptionModel extends Omit<OsPerceptionModelEntry, 'artifacts'> {
  readonly artifacts: readonly VerifiedOsPerceptionArtifact[];
}

export interface VerifiedUniversalOsPerceptionModels {
  readonly manifest: UniversalOsPerceptionManifest;
  readonly executionProvider: OsPerceptionExecutionProvider;
  /** True when the first manifest preference (DirectML) was not available. */
  readonly providerFallbackUsed: boolean;
  readonly models: readonly VerifiedOsPerceptionModel[];
}

function fsCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isMissingFsError(error: unknown): boolean {
  const code = fsCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.length > 0 && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

async function hashFileSha256(path: string, label: string): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      bytes += buffer.length;
      hash.update(buffer);
    }
  } catch (error) {
    throw new OsPerceptionModelError(
      'OS_PERCEPTION_READ_FAILED',
      'failed reading local model artifact ' + label + ': ' + (error instanceof Error ? error.message : String(error)),
      error,
    );
  }
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Validate manifest structure and then verify every declared local model file:
 * safe path under modelRoot (including symlink realpath containment), regular
 * non-empty file, expected size + configured bounds, and streamed SHA-256.
 * Returns only after all artifacts verify; any failure throws and nothing is
 * accepted. Never downloads or executes a model.
 */
export async function loadUniversalOsPerceptionModels(
  manifestInput: unknown,
  options: LoadOsPerceptionModelsOptions,
): Promise<VerifiedUniversalOsPerceptionModels> {
  if (!isRecord(options) || typeof options.modelRoot !== 'string' || options.modelRoot.trim().length === 0 || options.modelRoot.includes('\0')) {
    throw new OsPerceptionModelError('OS_PERCEPTION_OPTIONS_INVALID', 'modelRoot must be a non-empty directory path');
  }
  const minBytes = options.minArtifactBytes ?? OS_PERCEPTION_MIN_ARTIFACT_BYTES;
  const maxBytes = options.maxArtifactBytes ?? OS_PERCEPTION_MAX_ARTIFACT_BYTES;
  if (!Number.isSafeInteger(minBytes) || !Number.isSafeInteger(maxBytes) || minBytes < 1 || maxBytes < minBytes) {
    throw new OsPerceptionModelError('OS_PERCEPTION_OPTIONS_INVALID', 'model size bounds must be safe integers with 1 <= minArtifactBytes <= maxArtifactBytes');
  }
  if (options.availableExecutionProviders !== undefined && !Array.isArray(options.availableExecutionProviders)) {
    throw new OsPerceptionModelError('OS_PERCEPTION_OPTIONS_INVALID', 'availableExecutionProviders must be an array of provider names when supplied');
  }

  const manifest = validateUniversalOsPerceptionManifest(manifestInput);
  const availableProviders = options.availableExecutionProviders ?? manifest.runtime.executionProviders;
  const executionProvider = selectExecutionProvider(manifest, availableProviders);
  const root = resolvePath(options.modelRoot);
  const models: VerifiedOsPerceptionModel[] = [];

  for (const model of manifest.models) {
    const verifiedArtifacts: VerifiedOsPerceptionArtifact[] = [];
    for (const artifact of model.artifacts) {
      const label = model.id + ':' + artifact.path;
      if (artifact.bytes < minBytes || artifact.bytes > maxBytes) {
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_SIZE_OUT_OF_BOUNDS',
          'declared artifact size ' + artifact.bytes + ' for ' + label + ' is outside configured bounds [' + minBytes + ', ' + maxBytes + ']',
        );
      }
      const candidate = resolvePath(root, artifact.path);
      if (!isInsideRoot(root, candidate)) {
        throw new OsPerceptionModelError('OS_PERCEPTION_PATH_DISALLOWED', 'model artifact path escapes the model root: ' + label);
      }

      let info;
      try {
        info = await fs.stat(candidate);
      } catch (error) {
        if (isMissingFsError(error)) {
          throw new OsPerceptionModelError(
            'OS_PERCEPTION_FILE_NOT_FOUND',
            'local model file not found for ' + label + ' at ' + candidate,
            error,
          );
        }
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_READ_FAILED',
          'failed to stat local model file for ' + label + ' at ' + candidate + ': ' + (error instanceof Error ? error.message : String(error)),
          error,
        );
      }
      if (!info.isFile()) {
        throw new OsPerceptionModelError('OS_PERCEPTION_FILE_NOT_FOUND', 'local model path is not a regular file for ' + label + ': ' + candidate);
      }
      if (info.size === 0) {
        throw new OsPerceptionModelError('OS_PERCEPTION_FILE_EMPTY', 'local model file is empty for ' + label + ': ' + candidate);
      }
      if (info.size !== artifact.bytes) {
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_SIZE_MISMATCH',
          'local model size mismatch for ' + label + ': expected ' + artifact.bytes + ' bytes, got ' + info.size + ' at ' + candidate,
        );
      }

      // Symlink containment: a path string can be safe while a symlink still
      // points outside modelRoot; reject that before hashing/accepting bytes.
      try {
        const realRoot = await fs.realpath(root);
        const realCandidate = await fs.realpath(candidate);
        if (!isInsideRoot(realRoot, realCandidate)) {
          throw new OsPerceptionModelError('OS_PERCEPTION_PATH_DISALLOWED', 'model artifact real path escapes the model root: ' + label);
        }
      } catch (error) {
        if (error instanceof OsPerceptionModelError) throw error;
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_READ_FAILED',
          'failed resolving real path for ' + label + ': ' + (error instanceof Error ? error.message : String(error)),
          error,
        );
      }

      const hashed = await hashFileSha256(candidate, label);
      if (hashed.bytes !== artifact.bytes) {
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_SIZE_MISMATCH',
          'local model size changed while reading ' + label + ': expected ' + artifact.bytes + ' bytes, read ' + hashed.bytes,
        );
      }
      const expectedDigest = artifact.sha256.toLowerCase();
      if (hashed.sha256 !== expectedDigest) {
        throw new OsPerceptionModelError(
          'OS_PERCEPTION_DIGEST_MISMATCH',
          'SHA-256 digest mismatch for ' + label + ': expected ' + expectedDigest + ', got ' + hashed.sha256 + ' at ' + candidate,
        );
      }
      verifiedArtifacts.push({
        ...artifact,
        modelId: model.id,
        absolutePath: candidate,
        verifiedBytes: hashed.bytes,
        verifiedSha256: hashed.sha256,
      });
    }
    models.push({
      id: model.id,
      task: model.task,
      license: model.license,
      format: model.format,
      nonDestructive: model.nonDestructive,
      upstream: model.upstream,
      artifacts: verifiedArtifacts,
    });
  }

  return {
    manifest,
    executionProvider,
    providerFallbackUsed: executionProvider !== manifest.runtime.executionProviders[0],
    models,
  };
}

/** Convenience JSON manifest check without loading weights. */
export function parseUniversalOsPerceptionManifestJson(json: string): UniversalOsPerceptionManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new OsPerceptionModelError(
      'OS_PERCEPTION_MANIFEST_INVALID',
      'universal OS perception manifest JSON could not be parsed: ' + (error instanceof Error ? error.message : String(error)),
      error,
    );
  }
  return validateUniversalOsPerceptionManifest(parsed);
}
