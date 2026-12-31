/**
 * Scenario B/C local quantized NMT worker adapter (issue #342).
 *
 * CTranslate2 v4.9.4 is an optional local Python runtime. This module is the
 * TypeScript side of the boundary: it stays completely inert until the first
 * translate request, spawns a headless JSONL worker with windowsHide, and
 * returns a deterministic, explicitly labelled mock-fallback when local model
 * weights/tokenizer/runtime are absent. It never opens a network connection and
 * never delegates to a remote BYOK provider.
 *
 * The adapter plugs into the existing transform_cache contract through the
 * TransformTranslationProvider interface: TransformTranslationPipeline owns the
 * content-addressed key, LRU/TTL lookup, providerId separation and stats, while
 * LocalNmtTransformAdapter surfaces backend/fallbackReason metadata for callers.
 *
 * Upstream facts and operator instructions live in workers/nmt/README.md.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TRANSFORM_TRANSLATION_DEFAULT_TIMEOUT_MS,
  TRANSFORM_TRANSLATION_MAX_TIMEOUT_MS,
  TransformTranslationPipeline,
  type TransformTranslationPipelineOptions,
  type TransformTranslationProvider,
  type TransformTranslationProviderRequest,
  type TransformTranslationProviderResult,
  type TransformTranslationRequest,
  type TransformTranslationResult,
} from './transform-translation.js';
import {
  TransformCache,
  type TransformCacheInvalidationFilter,
  type TransformCachePort,
} from './transform-cache.js';
import { TRANSFORM_TRANSLATION_MAX_CHARS } from './transform-interlayer.js';

export const NMT_WORKER_PROTOCOL_VERSION = 1 as const;
export const NMT_WORKER_DEFAULT_TIMEOUT_MS = TRANSFORM_TRANSLATION_DEFAULT_TIMEOUT_MS;
export const NMT_WORKER_MAX_TIMEOUT_MS = TRANSFORM_TRANSLATION_MAX_TIMEOUT_MS;
export const NMT_WORKER_DEFAULT_STOP_GRACE_MS = 500;
export const NMT_WORKER_MAX_STDOUT_LINE_CHARS = 1_048_576;

/** Quantization choices supported by this adapter. */
export const NMT_QUANTIZATIONS = ['int8', 'int4-awq'] as const;
export type NmtQuantization = (typeof NMT_QUANTIZATIONS)[number];

/** CTranslate2 Translator device values used here (from its pybind docstring). */
export const NMT_DEVICES = ['cpu', 'cuda', 'auto'] as const;
export type NmtDevice = (typeof NMT_DEVICES)[number];

/**
 * CTranslate2 4.9.4 compute_type values from docs/quantization.md.
 * Note: int4 AWQ is NOT a compute_type; CTranslate2 handles AWQ internally and
 * requires an NVIDIA GPU (Compute Capability >= 7.5) and a CUDA device.
 */
export const NMT_COMPUTE_TYPES = [
  'default', 'auto', 'int8', 'int8_float32', 'int8_float16', 'int8_bfloat16',
  'int16', 'float16', 'float32', 'bfloat16',
] as const;
export type NmtComputeType = (typeof NMT_COMPUTE_TYPES)[number];

export type NmtBackendKind = 'ctranslate2' | 'mock-fallback';

export const NMT_FALLBACK_REASONS = [
  'model-path-missing',
  'model-not-found',
  'model-incomplete',
  'tokenizer-missing',
  'worker-script-missing',
  'worker-spawn-failed',
  'worker-exited',
  'runtime-unavailable',
] as const;
export type NmtFallbackReason = (typeof NMT_FALLBACK_REASONS)[number];

export type NmtWorkerErrorCode =
  | 'NMT_WORKER_INVALID_CONFIG'
  | 'NMT_WORKER_INVALID_REQUEST'
  | 'NMT_WORKER_UNAVAILABLE'
  | 'NMT_WORKER_TIMEOUT'
  | 'NMT_WORKER_CANCELLED'
  | 'NMT_WORKER_STOPPED'
  | 'NMT_WORKER_PROTOCOL_ERROR'
  | 'NMT_WORKER_FAILED';

export interface NmtWorkerErrorOptions {
  readonly fallbackReason?: NmtFallbackReason;
  readonly cause?: unknown;
}

/** Structured error for the local NMT worker boundary. */
export class NmtWorkerError extends Error {
  readonly code: NmtWorkerErrorCode;
  readonly fallbackReason: NmtFallbackReason | undefined;

  constructor(code: NmtWorkerErrorCode, message: string, options: NmtWorkerErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'NmtWorkerError';
    this.code = code;
    this.fallbackReason = options.fallbackReason;
  }
}

/** Caller-facing options. Values are validated and canonicalised at construction. */
export interface NmtWorkerOptions {
  /** Converted CTranslate2 model directory (must contain model.bin + config.json). */
  readonly modelPath?: string;
  /** Stable cache/provider identity. Defaults to the model directory basename. */
  readonly modelId?: string;
  /** 'int8' (default) or 'int4-awq' (case-insensitive; int4_awq accepted). */
  readonly quantization?: string;
  /** A docs/quantization.md compute_type value; for int4-awq CTranslate2 picks it. */
  readonly computeType?: string;
  /** Translator device. int4-awq requires 'cuda'. Default: 'cpu'. */
  readonly device?: string;
  /** CTranslate2 intra_threads (1..256). Omit to use the CTranslate2 default. */
  readonly intraThreads?: number;
  /** CTranslate2 inter_threads (1..64). Omit to use the CTranslate2 default (1). */
  readonly interThreads?: number;
  /** Per-request timeout in milliseconds. Default 15s, max 120s. */
  readonly timeoutMs?: number;
  /** SentencePiece .model path; CTranslate2 does not tokenize text itself. */
  readonly tokenizerPath?: string;
  /** Python executable; defaults to NEWTYPE_NMT_PYTHON or 'python'. */
  readonly pythonExe?: string;
  /** Defaults to workers/nmt/ctranslate2_worker.py in this repository. */
  readonly workerScriptPath?: string;
  /** Grace period before a stopped worker is force-killed (default 500ms). */
  readonly stopGraceMs?: number;
}

export interface NormalizedNmtWorkerConfig {
  readonly modelPath: string | null;
  readonly modelId: string;
  readonly quantization: NmtQuantization;
  readonly computeType: NmtComputeType | undefined;
  readonly device: NmtDevice;
  readonly intraThreads: number | undefined;
  readonly interThreads: number | undefined;
  readonly timeoutMs: number;
  readonly tokenizerPath: string | null;
  readonly pythonExe: string;
  readonly workerScriptPath: string;
  readonly stopGraceMs: number;
  /** Deterministic transform_cache providerId derived from quantization + modelId. */
  readonly providerId: string;
}

export interface NmtWorkerStats {
  readonly running: boolean;
  readonly spawns: number;
  readonly spawnFailures: number;
  readonly fallbacks: number;
  readonly translations: number;
  readonly timeouts: number;
  readonly cancellations: number;
  readonly stops: number;
  readonly pendingRequests: number;
}

/** Result returned directly by LocalNmtWorkerClient.translate(). */
export interface LocalNmtProviderResult extends TransformTranslationProviderResult {
  readonly backend: NmtBackendKind;
  readonly fallbackReason?: NmtFallbackReason;
  readonly modelId: string;
  readonly quantization: NmtQuantization;
  readonly computeType?: NmtComputeType;
  readonly device: NmtDevice;
  readonly backendVersion?: string;
}

function invalidConfig(message: string): NmtWorkerError {
  return new NmtWorkerError('NMT_WORKER_INVALID_CONFIG', message);
}

function normalizeQuantization(value: unknown): NmtQuantization {
  if (typeof value !== 'string') {
    throw invalidConfig('quantization must be one of: ' + NMT_QUANTIZATIONS.join(', '));
  }
  const normalized = value.trim().toLowerCase().replace(/_/g, '-');
  if (normalized === 'int8') return 'int8';
  if (normalized === 'int4-awq' || normalized === 'int4awq') return 'int4-awq';
  throw invalidConfig('quantization must be int8 or int4-awq (got: ' + value + ')');
}

function normalizeDevice(value: unknown): NmtDevice {
  if (value === undefined) return 'cpu';
  if (typeof value !== 'string') {
    throw invalidConfig('device must be one of: ' + NMT_DEVICES.join(', '));
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'cpu' || normalized === 'cuda' || normalized === 'auto') return normalized;
  throw invalidConfig('device must be cpu, cuda or auto (got: ' + value + ')');
}

function normalizeComputeType(value: unknown): NmtComputeType {
  if (typeof value !== 'string') {
    throw invalidConfig('computeType must be a CTranslate2 compute_type value');
  }
  const normalized = value.trim().toLowerCase();
  if ((NMT_COMPUTE_TYPES as readonly string[]).includes(normalized)) return normalized as NmtComputeType;
  throw invalidConfig(
    'computeType must be one of ' + NMT_COMPUTE_TYPES.join(', ') + ' (got: ' + value
    + '); int4 AWQ is a quantization scheme, not a CTranslate2 compute_type',
  );
}

function normalizeOptionalInteger(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalidConfig(name + ' must be an integer in ' + min + '..' + max);
  }
  return value;
}

function normalizeOptionalPath(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalidConfig(name + ' must be a string when present');
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 4096) throw invalidConfig(name + ' exceeds the 4096-character path limit');
  return resolve(trimmed);
}

function normalizeModelId(value: unknown, modelPath: string | null): string {
  if (value !== undefined) {
    if (typeof value !== 'string') throw invalidConfig('modelId must be a string when present');
    const trimmed = value.trim();
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(trimmed)) {
      throw invalidConfig('modelId must be 1..80 characters from [A-Za-z0-9._:-]');
    }
    return trimmed;
  }
  if (modelPath !== null) {
    const candidate = basename(modelPath);
    if (candidate.length > 0 && candidate.length <= 80 && /^[A-Za-z0-9._:-]+$/.test(candidate)) {
      return candidate;
    }
  }
  return 'local-ctranslate2';
}

/** Resolve this repository's worker script across source and compiled layouts. */
export function defaultNmtWorkerScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../workers/nmt/ctranslate2_worker.py'),
    resolve(here, '../../../workers/nmt/ctranslate2_worker.py'),
    resolve(process.cwd(), 'workers/nmt/ctranslate2_worker.py'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] ?? resolve(process.cwd(), 'workers/nmt/ctranslate2_worker.py');
}

/** Validate and canonicalise options without touching the filesystem beyond path forms. */
export function normalizeNmtWorkerConfig(options: NmtWorkerOptions = {}): NormalizedNmtWorkerConfig {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw invalidConfig('NMT worker options must be an object');
  }
  const quantization = normalizeQuantization(options.quantization ?? 'int8');
  const device = normalizeDevice(options.device);
  if (quantization === 'int4-awq' && device !== 'cuda') {
    throw invalidConfig(
      'int4-awq requires device "cuda": CTranslate2 documents AWQ only for NVIDIA GPU Compute Capability >= 7.5',
    );
  }

  let computeType: NmtComputeType | undefined;
  if (quantization === 'int4-awq') {
    if (options.computeType !== undefined && options.computeType !== '') {
      const alias = typeof options.computeType === 'string'
        ? options.computeType.trim().toLowerCase().replace(/_/g, '-')
        : '';
      if (alias === 'int4-awq' || alias === 'int4awq') {
        computeType = undefined;
      } else {
        const candidate = normalizeComputeType(options.computeType);
        if (candidate !== 'default' && candidate !== 'auto') {
          throw invalidConfig(
            'int4-awq is handled internally by CTranslate2; computeType must be omitted (or default/auto/int4-awq)',
          );
        }
        computeType = undefined;
      }
    }
  } else {
    computeType = options.computeType === undefined || options.computeType === ''
      ? 'int8'
      : normalizeComputeType(options.computeType);
  }

  const modelPath = normalizeOptionalPath(options.modelPath, 'modelPath');
  const tokenizerPath = normalizeOptionalPath(options.tokenizerPath, 'tokenizerPath');
  const modelId = normalizeModelId(options.modelId, modelPath);

  let workerScriptPath: string;
  if (options.workerScriptPath === undefined) {
    workerScriptPath = defaultNmtWorkerScriptPath();
  } else if (typeof options.workerScriptPath !== 'string' || options.workerScriptPath.trim().length === 0) {
    throw invalidConfig('workerScriptPath must be a non-empty string when present');
  } else {
    workerScriptPath = resolve(options.workerScriptPath.trim());
  }

  let pythonExe = options.pythonExe;
  if (pythonExe === undefined) {
    const envPython = process.env.NEWTYPE_NMT_PYTHON;
    pythonExe = typeof envPython === 'string' && envPython.trim().length > 0 ? envPython : 'python';
  }
  if (typeof pythonExe !== 'string' || pythonExe.trim().length === 0 || pythonExe.length > 1024) {
    throw invalidConfig('pythonExe must be a bounded non-empty string');
  }

  const timeoutMs = options.timeoutMs === undefined
    ? NMT_WORKER_DEFAULT_TIMEOUT_MS
    : options.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > NMT_WORKER_MAX_TIMEOUT_MS) {
    throw invalidConfig('timeoutMs must be an integer in 1..' + NMT_WORKER_MAX_TIMEOUT_MS);
  }
  const stopGraceMs = options.stopGraceMs === undefined ? NMT_WORKER_DEFAULT_STOP_GRACE_MS : options.stopGraceMs;
  if (typeof stopGraceMs !== 'number' || !Number.isInteger(stopGraceMs) || stopGraceMs <= 0 || stopGraceMs > 5000) {
    throw invalidConfig('stopGraceMs must be an integer in 1..5000');
  }

  const intraThreads = normalizeOptionalInteger(options.intraThreads, 'intraThreads', 1, 256);
  const interThreads = normalizeOptionalInteger(options.interThreads, 'interThreads', 1, 64);
  const computeTag = computeType ?? 'auto';
  const providerId = 'local-ctranslate2:' + quantization + ':' + computeTag + ':' + modelId;
  if (providerId.length > 128) {
    throw invalidConfig('derived providerId exceeds 128 characters; use a shorter modelId');
  }

  return Object.freeze({
    modelPath,
    modelId,
    quantization,
    computeType,
    device,
    intraThreads,
    interThreads,
    timeoutMs,
    tokenizerPath,
    pythonExe: pythonExe.trim(),
    workerScriptPath,
    stopGraceMs,
    providerId,
  });
}

interface PendingRequest {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | undefined;
  readonly resolve: (result: LocalNmtProviderResult) => void;
  readonly reject: (error: unknown) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Lazy local CTranslate2 worker client. Construction performs validation only;
 * the child process, Python imports, tokenizer and model are not loaded until
 * the first translate() after all local and runtime gates pass.
 */
export class LocalNmtWorkerClient implements TransformTranslationProvider {
  readonly config: NormalizedNmtWorkerConfig;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopping: Promise<void> | null = null;
  private buffer = '';
  private stderrTail = '';
  private readonly pending = new Map<string, PendingRequest>();
  private nextRequestId = 1;
  private spawnCount = 0;
  private spawnFailureCount = 0;
  private fallbackCount = 0;
  private translationCount = 0;
  private timeoutCount = 0;
  private cancellationCount = 0;
  private stopCount = 0;

  constructor(options: NmtWorkerOptions = {}) {
    this.config = normalizeNmtWorkerConfig(options);
  }

  get id(): string {
    return this.config.providerId;
  }

  get timeoutMs(): number {
    return this.config.timeoutMs;
  }

  get running(): boolean {
    return this.child !== null;
  }

  getStats(): NmtWorkerStats {
    return {
      running: this.child !== null,
      spawns: this.spawnCount,
      spawnFailures: this.spawnFailureCount,
      fallbacks: this.fallbackCount,
      translations: this.translationCount,
      timeouts: this.timeoutCount,
      cancellations: this.cancellationCount,
      stops: this.stopCount,
      pendingRequests: this.pending.size,
    };
  }

  private ctranslate2ModelLabel(): string {
    return 'ctranslate2:' + this.config.quantization + ':' + (this.config.computeType ?? 'auto') + ':' + this.config.modelId;
  }

  private mockResult(text: string, reason: NmtFallbackReason): LocalNmtProviderResult {
    return {
      translatedText: '[mock-fallback:' + reason + '] ' + text,
      model: 'mock-fallback:' + reason,
      depthUsed: 0,
      backend: 'mock-fallback',
      fallbackReason: reason,
      modelId: this.config.modelId,
      quantization: this.config.quantization,
      ...(this.config.computeType !== undefined ? { computeType: this.config.computeType } : {}),
      device: this.config.device,
    };
  }

  /**
   * Purely local preflight. Returns a deterministic fallback reason when the
   * configured local artifacts are absent; no process or network is involved.
   */
  private localAvailability(): NmtFallbackReason | null {
    const { modelPath, tokenizerPath, workerScriptPath } = this.config;
    if (modelPath === null) return 'model-path-missing';
    let modelStat;
    try {
      modelStat = statSync(modelPath);
    } catch {
      return 'model-not-found';
    }
    if (!modelStat.isDirectory()) return 'model-not-found';
    if (!existsSync(join(modelPath, 'model.bin')) || !existsSync(join(modelPath, 'config.json'))) {
      return 'model-incomplete';
    }
    if (tokenizerPath === null) return 'tokenizer-missing';
    try {
      if (!statSync(tokenizerPath).isFile()) return 'tokenizer-missing';
    } catch {
      return 'tokenizer-missing';
    }
    if (!existsSync(workerScriptPath)) return 'worker-script-missing';
    return null;
  }

  async translate(request: TransformTranslationProviderRequest): Promise<LocalNmtProviderResult> {
    if (!isRecord(request)) {
      throw new NmtWorkerError('NMT_WORKER_INVALID_REQUEST', 'NMT translate request must be an object');
    }
    if (typeof request.text !== 'string' || request.text.length === 0) {
      throw new NmtWorkerError('NMT_WORKER_INVALID_REQUEST', 'NMT translate request text must be a non-empty string');
    }
    if (request.text.length > TRANSFORM_TRANSLATION_MAX_CHARS) {
      throw new NmtWorkerError('NMT_WORKER_INVALID_REQUEST', 'NMT translate request text exceeds the bounded translation length');
    }
    for (const [name, value] of [['sourceLocale', request.sourceLocale], ['targetLocale', request.targetLocale]] as const) {
      if (typeof value !== 'string' || value.trim().length === 0 || value.length > 32 || /[\u0000-\u001F\u007F]/.test(value)) {
        throw new NmtWorkerError('NMT_WORKER_INVALID_REQUEST', 'NMT translate request ' + name + ' must be a bounded locale string');
      }
    }
    if (request.signal?.aborted) {
      throw new NmtWorkerError('NMT_WORKER_CANCELLED', 'local NMT request was cancelled before start');
    }

    const unavailable = this.localAvailability();
    if (unavailable !== null) {
      this.fallbackCount += 1;
      return this.mockResult(request.text, unavailable);
    }

    try {
      return await this.dispatch(request);
    } catch (error) {
      // Absent Python/ctranslate2 or a missing worker process is an availability
      // condition, not a crash: return an explicitly labelled deterministic mock.
      if (error instanceof NmtWorkerError && error.code === 'NMT_WORKER_UNAVAILABLE') {
        this.fallbackCount += 1;
        return this.mockResult(request.text, error.fallbackReason ?? 'runtime-unavailable');
      }
      throw error;
    }
  }

  private dispatch(request: TransformTranslationProviderRequest): Promise<LocalNmtProviderResult> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureChild();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = 'nmt-' + this.nextRequestId;
    this.nextRequestId += 1;
    const timeoutMs = this.config.timeoutMs;

    return new Promise<LocalNmtProviderResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.timeoutCount += 1;
        this.rejectPending(id, new NmtWorkerError('NMT_WORKER_TIMEOUT', 'local NMT worker timed out after ' + timeoutMs + 'ms'));
        // A hung worker may still own model resources: kill it so the next
        // request re-initialises a clean process instead of queueing forever.
        void this.stop();
      }, timeoutMs);

      const signal = request.signal;
      const onAbort = (): void => {
        if (!this.pending.has(id)) return;
        this.cancellationCount += 1;
        this.rejectPending(id, new NmtWorkerError('NMT_WORKER_CANCELLED', 'local NMT worker request was cancelled'));
        void this.stop();
      };

      this.pending.set(id, { timer, signal, onAbort, resolve, reject });
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const payload = {
        id,
        type: 'translate',
        protocolVersion: NMT_WORKER_PROTOCOL_VERSION,
        text: request.text,
        sourceLocale: request.sourceLocale,
        targetLocale: request.targetLocale,
        config: {
          modelPath: this.config.modelPath,
          modelId: this.config.modelId,
          quantization: this.config.quantization,
          ...(this.config.computeType !== undefined ? { computeType: this.config.computeType } : {}),
          device: this.config.device,
          ...(this.config.intraThreads !== undefined ? { intraThreads: this.config.intraThreads } : {}),
          ...(this.config.interThreads !== undefined ? { interThreads: this.config.interThreads } : {}),
          tokenizerPath: this.config.tokenizerPath,
        },
      };
      try {
        child.stdin.write(JSON.stringify(payload) + '\n');
      } catch (error) {
        this.rejectPending(id, new NmtWorkerError(
          'NMT_WORKER_UNAVAILABLE',
          'failed to write to the local NMT worker: ' + errorText(error),
          { fallbackReason: 'worker-spawn-failed', cause: error },
        ));
        void this.stop();
      }
    });
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child !== null) return this.child;
    const args = [this.config.workerScriptPath];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = nodeSpawn(this.config.pythonExe, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          PYTHONUNBUFFERED: '1',
          PYTHONIOENCODING: 'utf-8',
        },
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      this.spawnFailureCount += 1;
      throw new NmtWorkerError(
        'NMT_WORKER_UNAVAILABLE',
        'failed to spawn local NMT worker: ' + errorText(error),
        { fallbackReason: 'worker-spawn-failed', cause: error },
      );
    }
    this.spawnCount += 1;
    this.child = child;
    this.buffer = '';
    this.stderrTail = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      this.drainStdout(child);
    });
    child.stderr.on('data', (chunk: string) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.stdin.on('error', (error: Error) => {
      if (this.child !== child) return;
      this.abandonChild(child, new NmtWorkerError(
        'NMT_WORKER_UNAVAILABLE',
        'local NMT worker stdin failed: ' + errorText(error),
        { fallbackReason: 'worker-exited', cause: error },
      ));
    });
    child.on('error', (error: Error) => {
      if (this.child !== child) return;
      this.spawnFailureCount += 1;
      this.abandonChild(child, new NmtWorkerError(
        'NMT_WORKER_UNAVAILABLE',
        'local NMT worker failed to start: ' + errorText(error),
        { fallbackReason: 'worker-spawn-failed', cause: error },
      ));
    });
    child.on('exit', (code: number | null, exitSignal: NodeJS.Signals | null) => {
      if (this.child !== child) return;
      this.child = null;
      this.buffer = '';
      const detail = this.stderrTail.trim().slice(-500);
      this.stderrTail = '';
      if (this.pending.size > 0) {
        this.rejectAllPending(new NmtWorkerError(
          'NMT_WORKER_UNAVAILABLE',
          'local NMT worker exited before replying (code=' + String(code) + ', signal=' + String(exitSignal) + ')'
            + (detail.length > 0 ? ': ' + detail : ''),
          { fallbackReason: 'worker-exited' },
        ));
      }
    });
    return child;
  }

  private drainStdout(child: ChildProcessWithoutNullStreams): void {
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim().length > 0) {
        if (line.length > NMT_WORKER_MAX_STDOUT_LINE_CHARS) {
          this.abandonChild(child, new NmtWorkerError(
            'NMT_WORKER_PROTOCOL_ERROR',
            'local NMT worker stdout line exceeds the ' + NMT_WORKER_MAX_STDOUT_LINE_CHARS + '-character limit',
          ));
          return;
        }
        this.handleLine(child, line);
        if (this.child !== child) return;
      }
      newline = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > NMT_WORKER_MAX_STDOUT_LINE_CHARS) {
      this.abandonChild(child, new NmtWorkerError(
        'NMT_WORKER_PROTOCOL_ERROR',
        'local NMT worker stdout line exceeds the ' + NMT_WORKER_MAX_STDOUT_LINE_CHARS + '-character limit',
      ));
    }
  }

  private handleLine(child: ChildProcessWithoutNullStreams, line: string): void {
    if (this.child !== child) return;
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      this.abandonChild(child, new NmtWorkerError('NMT_WORKER_PROTOCOL_ERROR', 'local NMT worker emitted non-JSON stdout'));
      return;
    }
    if (!isRecord(message) || typeof message.id !== 'string' || typeof message.type !== 'string') {
      this.abandonChild(child, new NmtWorkerError('NMT_WORKER_PROTOCOL_ERROR', 'local NMT worker message is missing id/type'));
      return;
    }
    if (!this.pending.has(message.id)) return;
    if (message.type === 'result') {
      if (typeof message.translatedText !== 'string' || message.translatedText.trim().length === 0) {
        this.rejectPending(message.id, new NmtWorkerError('NMT_WORKER_PROTOCOL_ERROR', 'local NMT worker returned an empty translation'));
        return;
      }
      if (message.translatedText.length > 65_536) {
        this.rejectPending(message.id, new NmtWorkerError('NMT_WORKER_PROTOCOL_ERROR', 'local NMT worker translation exceeds the bounded content length'));
        return;
      }
      const depthUsed = typeof message.depthUsed === 'number' && Number.isFinite(message.depthUsed) && message.depthUsed >= 0
        ? message.depthUsed
        : 0;
      const backendVersion = typeof message.backendVersion === 'string' && message.backendVersion.length <= 64
        ? message.backendVersion
        : undefined;
      this.translationCount += 1;
      this.resolvePending(message.id, {
        translatedText: message.translatedText,
        model: this.ctranslate2ModelLabel(),
        depthUsed,
        backend: 'ctranslate2',
        modelId: this.config.modelId,
        quantization: this.config.quantization,
        ...(this.config.computeType !== undefined ? { computeType: this.config.computeType } : {}),
        device: this.config.device,
        ...(backendVersion !== undefined ? { backendVersion } : {}),
      });
      return;
    }
    if (message.type === 'error') {
      const code = typeof message.code === 'string' ? message.code : 'worker-error';
      const text = typeof message.message === 'string' ? message.message.slice(0, 500) : 'local NMT worker error';
      if (code === 'runtime-unavailable' || code === 'tokenizer-unavailable') {
        this.rejectPending(message.id, new NmtWorkerError(
          'NMT_WORKER_UNAVAILABLE',
          'local NMT runtime unavailable: ' + text,
          { fallbackReason: 'runtime-unavailable' },
        ));
      } else {
        this.rejectPending(message.id, new NmtWorkerError(
          'NMT_WORKER_FAILED',
          'local NMT worker error (' + code + '): ' + text,
        ));
      }
      return;
    }
    this.rejectPending(message.id, new NmtWorkerError(
      'NMT_WORKER_PROTOCOL_ERROR',
      'local NMT worker returned unknown message type: ' + message.type,
    ));
  }

  private takePending(id: string): PendingRequest | undefined {
    const pending = this.pending.get(id);
    if (pending === undefined) return undefined;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
    return pending;
  }

  private resolvePending(id: string, result: LocalNmtProviderResult): void {
    const pending = this.takePending(id);
    if (pending !== undefined) pending.resolve(result);
  }

  private rejectPending(id: string, error: unknown): void {
    const pending = this.takePending(id);
    if (pending !== undefined) pending.reject(error);
  }

  private rejectAllPending(error: NmtWorkerError): void {
    for (const id of [...this.pending.keys()]) {
      this.rejectPending(id, error);
    }
  }

  private abandonChild(child: ChildProcessWithoutNullStreams, error: NmtWorkerError): void {
    if (this.child !== child) return;
    this.child = null;
    this.buffer = '';
    this.stderrTail = '';
    this.rejectAllPending(error);
    try {
      child.kill();
    } catch {
      // The child may already be gone; pending requests were still rejected above.
    }
  }

  /**
   * Graceful shutdown: reject pending requests, close stdin, wait for the
   * worker to exit, then force-kill after the bounded grace period. The call
   * never rejects and is idempotent. A later translate() lazily spawns a fresh
   * worker (safe re-initialisation after stop).
   */
  async stop(): Promise<void> {
    if (this.child === null) {
      // A stop may already be in progress (including one triggered by timeout
      // or cancel): a second dispose()/stop() awaits the real exit, not a no-op.
      const inProgress = this.stopping;
      if (inProgress !== null) await inProgress;
      return;
    }
    const child = this.child;
    this.child = null;
    this.buffer = '';
    this.stderrTail = '';
    this.rejectAllPending(new NmtWorkerError('NMT_WORKER_STOPPED', 'local NMT worker was stopped'));
    this.stopCount += 1;
    try {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    } catch {
      // stdin may already be closed by an exited child
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    const stopPromise = this.awaitChildExit(child);
    this.stopping = stopPromise;
    try {
      await stopPromise;
    } finally {
      if (this.stopping === stopPromise) this.stopping = null;
    }
  }

  private awaitChildExit(child: ChildProcessWithoutNullStreams): Promise<void> {
    return new Promise<void>((resolveStop) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('exit', finish);
        resolveStop();
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore: the promise is settled by the exit event when available
        }
        finish();
      }, this.config.stopGraceMs);
      timer.unref();
      child.once('exit', finish);
    });
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}

export function classifyNmtProviderModel(providerModel: string | undefined): {
  readonly backend: NmtBackendKind;
  readonly fallbackReason?: string;
} {
  if (typeof providerModel === 'string' && providerModel.startsWith('mock-fallback:')) {
    return { backend: 'mock-fallback', fallbackReason: providerModel.slice('mock-fallback:'.length) };
  }
  return { backend: 'ctranslate2' };
}

/**
 * #342 Scenario E: build LocalNmtWorkerClient options for production startup.
 * Local fast-path fallback is enabled by default; NEWTYPE_NMT_ENABLED=0 turns
 * the local provider off. Model/tokenizer paths and tuning are optional — the
 * lazy client reports deterministic model-path-missing/model-not-found reasons.
 */
export function localNmtWorkerOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): NmtWorkerOptions | null {
  const enabledRaw = env.NEWTYPE_NMT_ENABLED;
  if (typeof enabledRaw === 'string' && ['0', 'false', 'off', 'no', 'disabled'].includes(enabledRaw.trim().toLowerCase())) {
    return null;
  }
  const readString = (...names: string[]): string | undefined => {
    for (const name of names) {
      const raw = env[name];
      if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
    }
    return undefined;
  };
  const readInteger = (name: string): number | undefined => {
    const raw = env[name];
    if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed)) {
      throw invalidConfig(name + ' must be an integer');
    }
    return parsed;
  };
  const modelPath = readString('NEWTYPE_NMT_MODEL_PATH', 'NEWTYPE_NMT_MODEL');
  const tokenizerPath = readString('NEWTYPE_NMT_TOKENIZER_PATH', 'NEWTYPE_NMT_TOKENIZER');
  const modelId = readString('NEWTYPE_NMT_MODEL_ID');
  const quantization = readString('NEWTYPE_NMT_QUANTIZATION');
  const computeType = readString('NEWTYPE_NMT_COMPUTE_TYPE');
  const device = readString('NEWTYPE_NMT_DEVICE');
  const intraThreads = readInteger('NEWTYPE_NMT_INTRA_THREADS');
  const interThreads = readInteger('NEWTYPE_NMT_INTER_THREADS');
  const timeoutMs = readInteger('NEWTYPE_NMT_TIMEOUT_MS');
  const pythonExe = readString('NEWTYPE_NMT_PYTHON');
  const workerScriptPath = readString('NEWTYPE_NMT_WORKER_SCRIPT', 'NEWTYPE_NMT_WORKER_SCRIPT_PATH');
  const stopGraceMs = readInteger('NEWTYPE_NMT_STOP_GRACE_MS');
  return {
    ...(modelPath !== undefined ? { modelPath } : {}),
    ...(tokenizerPath !== undefined ? { tokenizerPath } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(quantization !== undefined ? { quantization } : {}),
    ...(computeType !== undefined ? { computeType } : {}),
    ...(device !== undefined ? { device } : {}),
    ...(intraThreads !== undefined ? { intraThreads } : {}),
    ...(interThreads !== undefined ? { interThreads } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(pythonExe !== undefined ? { pythonExe } : {}),
    ...(workerScriptPath !== undefined ? { workerScriptPath } : {}),
    ...(stopGraceMs !== undefined ? { stopGraceMs } : {}),
  };
}

export interface LocalNmtTransformAdapterOptions {
  readonly client: LocalNmtWorkerClient;
  readonly cache?: TransformCachePort;
  readonly timeoutMs?: number;
  readonly monotonicNow?: () => number;
}

export interface LocalNmtTransformResult extends TransformTranslationResult {
  readonly backend: NmtBackendKind;
  readonly fallbackReason?: string;
  readonly quantization: NmtQuantization;
  readonly modelId: string;
}

/**
 * transform_cache-aware facade for the local CTranslate2 client.
 *
 * TransformTranslationPipeline owns the content-addressed key (providerId
 * identifies this local model+quantization), LRU/TTL lookup, store metadata,
 * invalidation and latency stats. Mock-fallback results are evicted after the
 * call so a later real model install at the same path cannot be masked by a
 * cached mock for the whole TTL. Remote BYOK providers remain separate objects
 * and separate providerIds; this adapter never calls them.
 */
export class LocalNmtTransformAdapter {
  readonly client: LocalNmtWorkerClient;
  readonly cache: TransformCachePort;
  readonly pipeline: TransformTranslationPipeline;

  constructor(options: LocalNmtTransformAdapterOptions) {
    if (options === null || typeof options !== 'object' || options.client === undefined) {
      throw invalidConfig('LocalNmtTransformAdapter requires a LocalNmtWorkerClient');
    }
    this.client = options.client;
    this.cache = options.cache ?? new TransformCache();
    const pipelineOptions: TransformTranslationPipelineOptions = {
      provider: options.client,
      cache: this.cache,
      timeoutMs: options.timeoutMs ?? options.client.config.timeoutMs,
      ...(options.monotonicNow !== undefined ? { monotonicNow: options.monotonicNow } : {}),
    };
    this.pipeline = new TransformTranslationPipeline(pipelineOptions);
  }

  get providerId(): string {
    return this.client.id;
  }

  async translate(input: TransformTranslationRequest): Promise<LocalNmtTransformResult> {
    const result = await this.pipeline.translate(input);
    const classification = classifyNmtProviderModel(result.providerModel);
    if (classification.backend === 'mock-fallback') {
      // A mock is not a translation. Do not let it satisfy the TTL for real runs.
      try {
        this.cache.invalidate({ cacheKey: result.cacheKey });
      } catch {
        // cache invalidation is best-effort here; the result is already flagged
      }
    }
    return {
      ...result,
      backend: classification.backend,
      ...(classification.fallbackReason !== undefined ? { fallbackReason: classification.fallbackReason } : {}),
      quantization: this.client.config.quantization,
      modelId: this.client.config.modelId,
    };
  }

  getStats(): ReturnType<TransformTranslationPipeline['getStats']> {
    return this.pipeline.getStats();
  }

  /** Parity with TransformTranslationPipeline for runtime consumers. */
  get stats(): ReturnType<TransformTranslationPipeline['getStats']> {
    return this.pipeline.stats;
  }

  invalidateCache(filter: TransformCacheInvalidationFilter = {}): number {
    return this.pipeline.invalidateCache(filter);
  }

  clearCache(resetStats = true): void {
    this.pipeline.clearCache(resetStats);
  }

  async dispose(): Promise<void> {
    await this.pipeline.dispose();
  }
}

export function createLocalNmtTransformAdapter(options: LocalNmtTransformAdapterOptions): LocalNmtTransformAdapter {
  return new LocalNmtTransformAdapter(options);
}
