/**
 * EN/JA overlay translation pipeline (#323).
 *
 * A configured NMT/translation provider is called only on a transform_cache
 * miss. Provider absence is a hard error: this module never substitutes the
 * source text, a placeholder or any fake fallback string. Cache hits bypass the
 * provider and report real lookup latency. The pipeline returns validated text
 * plus cache/provider latency metrics and a consistency report; the runtime
 * feeds that text through TransformInterlayerSession enter -> delta -> ready.
 */

import { performance } from 'node:perf_hooks';
import {
  TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS,
  TRANSFORM_TRANSLATION_MAX_CHARS,
  auditTransformTranslationConsistency,
  resolveTransformLocaleProfile,
  sanitizeTransformText,
  type TransformInterlayerSession,
  type TransformInterlayerSessionOptions,
  type TransformInterlayerTarget,
  type TransformLocaleKey,
  type TransformTranslationConsistencyReport,
} from './transform-interlayer.js';
import type { PaintOp } from './types.js';
import {
  TransformCache,
  type TransformCacheInvalidationFilter,
  type TransformCacheKey,
  type TransformCachePort,
  type TransformCacheStats,
} from './transform-cache.js';

export const TRANSFORM_TRANSLATION_DEFAULT_TIMEOUT_MS = 15_000;
export const TRANSFORM_TRANSLATION_MAX_TIMEOUT_MS = 120_000;

export type TransformTranslationErrorCode =
  | 'TRANSFORM_TRANSLATION_PROVIDER_UNCONFIGURED'
  | 'TRANSFORM_TRANSLATION_PROVIDER_FAILED'
  | 'TRANSFORM_TRANSLATION_PROVIDER_TIMEOUT'
  | 'TRANSFORM_TRANSLATION_CANCELLED'
  | 'TRANSFORM_TRANSLATION_INVALID_OUTPUT'
  | 'TRANSFORM_TRANSLATION_INVALID_REQUEST'
  | 'TRANSFORM_TRANSLATION_SURFACE_EXCLUDED';

/** Structured fail-loud error for overlay translation. */
export class TransformTranslationError extends Error {
  readonly code: TransformTranslationErrorCode;

  constructor(code: TransformTranslationErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'TransformTranslationError';
    this.code = code;
  }
}

export interface TransformTranslationProviderRequest {
  readonly text: string;
  readonly sourceLocale: TransformLocaleKey;
  readonly targetLocale: TransformLocaleKey;
  readonly policyId: string;
  readonly signal: AbortSignal;
}

export interface TransformTranslationProviderResult {
  readonly translatedText: string;
  readonly model?: string;
  readonly depthUsed?: number;
  /** #342: optional local NMT metadata (validated/pass-through when present). */
  readonly backend?: string;
  readonly fallbackReason?: string;
  readonly quantization?: string;
  readonly modelId?: string;
}

/** Injectable local NMT/translation provider contract. */
export interface TransformTranslationProvider {
  readonly id?: string;
  preflight?(signal: AbortSignal): Promise<void> | void;
  translate(request: TransformTranslationProviderRequest): Promise<string | TransformTranslationProviderResult>;
  /**
   * Scenario F BYOK teardown: release provider/model handles on runtime.stop().
   * Optional and awaited at most once per stop(); errors never block stop().
   */
  dispose?(): Promise<void> | void;
}

export interface TransformTranslationPipelineOptions {
  readonly provider?: TransformTranslationProvider;
  readonly cache?: TransformCachePort;
  readonly timeoutMs?: number;
  /** Monotonic clock used for provider/total latency; defaults to performance.now. */
  readonly monotonicNow?: () => number;
}

export interface TransformTranslationRequest {
  readonly text: string;
  readonly sourceLocale: string;
  readonly targetLocale: string;
  readonly policyId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface TransformTranslationLatencyStats {
  readonly cacheHit: boolean;
  readonly providerCalled: boolean;
  readonly cacheLookupLatencyMs: number;
  readonly providerLatencyMs: number;
  readonly totalLatencyMs: number;
}

export interface TransformTranslationResult {
  readonly sourceText: string;
  readonly translatedText: string;
  readonly normalizedTextHash: string;
  readonly cacheKey: string;
  readonly sourceLocale: TransformLocaleKey;
  readonly targetLocale: TransformLocaleKey;
  readonly policyId: string;
  readonly providerId: string;
  readonly cacheHit: boolean;
  readonly providerCalled: boolean;
  readonly cacheLookupLatencyMs: number;
  readonly providerLatencyMs: number;
  readonly totalLatencyMs: number;
  readonly providerModel?: string;
  readonly depthUsed?: number;
  /** #342: optional local NMT metadata supplied by LocalNmtTransformAdapter. */
  readonly backend?: string;
  readonly fallbackReason?: string;
  readonly quantization?: string;
  readonly modelId?: string;
  readonly consistency: TransformTranslationConsistencyReport;
  readonly cacheStats: TransformCacheStats;
}

export interface TransformOverlayTranslationRequest {
  readonly target: TransformInterlayerTarget;
  readonly text: string;
  readonly sourceLocale: string;
  /** Optional when the runtime language policy is enabled. */
  readonly targetLocale?: string;
  readonly policyId?: string;
  /** Defaults to text; used by the global language policy exclusion gate. */
  readonly surfaceKind?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly sessionOptions?: Omit<TransformInterlayerSessionOptions, 'target' | 'remapLocale' | 'registry'>;
}

export interface TransformOverlayTranslationResult extends TransformTranslationResult {
  readonly session: TransformInterlayerSession;
  readonly ops: readonly PaintOp[];
}

export interface TransformTranslationPipelineStats {
  readonly requests: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly providerCalls: number;
  readonly providerSuccesses: number;
  readonly providerFailures: number;
  readonly providerTimeouts: number;
  readonly providerCancelled: number;
  readonly totalProviderLatencyMs: number;
  readonly averageProviderLatencyMs: number;
  readonly lastRequest: TransformTranslationLatencyStats | null;
  readonly cache: TransformCacheStats;
}

interface NormalizedProviderOutput {
  readonly translatedText: string;
  readonly providerModel?: string;
  readonly depthUsed?: number;
  readonly backend?: string;
  readonly fallbackReason?: string;
  readonly quantization?: string;
  readonly modelId?: string;
}

function normalizeTranslationLocale(locale: unknown, field: string): TransformLocaleKey {
  if (typeof locale !== 'string' || locale.trim().length === 0) {
    throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', field + ' must be a non-empty locale string');
  }
  const profile = resolveTransformLocaleProfile(locale);
  if (profile.fallback) {
    throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', field + ' is not a supported EN/JA/ZH locale: ' + locale);
  }
  return profile.locale;
}

function normalizePolicyId(value: unknown): string {
  if (value === undefined) return 'default';
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 128 || /[\u0000-\u001F\u007F]/.test(value)) {
    throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', 'translation policyId must be a bounded non-empty string');
  }
  return value.trim();
}

function normalizeProviderId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 128 || /[\u0000-\u001F\u007F]/.test(value)) {
    return 'default';
  }
  return value.trim();
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeProviderOutput(raw: unknown): NormalizedProviderOutput {
  let translated: unknown;
  let model: unknown;
  let depthUsed: unknown;
  let backend: unknown;
  let fallbackReason: unknown;
  let quantization: unknown;
  let modelId: unknown;
  if (typeof raw === 'string') {
    translated = raw;
  } else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    translated = record.translatedText;
    model = record.model;
    depthUsed = record.depthUsed;
    backend = record.backend;
    fallbackReason = record.fallbackReason;
    quantization = record.quantization;
    modelId = record.modelId;
  } else {
    throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_OUTPUT', 'translation provider returned a non-string, non-object output');
  }
  if (typeof translated !== 'string' || translated.trim().length === 0) {
    throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_OUTPUT', 'translation provider returned empty translatedText');
  }
  if (translated.length > TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS) {
    throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_OUTPUT', 'translation provider output exceeds the bounded content length');
  }
  const sanitized = sanitizeTransformText(translated, TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS);
  if (sanitized.truncated || sanitized.invalidUnicode || sanitized.controlsRemoved || sanitized.text.trim().length === 0) {
    throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_OUTPUT', 'translation provider output contains unsafe or unbounded text');
  }
  const boundedLabel = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value.trim() : undefined;
  const boundedBackend = boundedLabel(backend, 64);
  const boundedFallbackReason = boundedLabel(fallbackReason, 128);
  const boundedQuantization = boundedLabel(quantization, 64);
  const boundedModelId = boundedLabel(modelId, 256);
  return {
    translatedText: sanitized.text,
    ...(typeof model === 'string' && model.trim().length > 0 && model.length <= 256 ? { providerModel: model.trim() } : {}),
    ...(typeof depthUsed === 'number' && Number.isFinite(depthUsed) && depthUsed >= 0 ? { depthUsed } : {}),
    ...(boundedBackend !== undefined ? { backend: boundedBackend } : {}),
    ...(boundedFallbackReason !== undefined ? { fallbackReason: boundedFallbackReason } : {}),
    ...(boundedQuantization !== undefined ? { quantization: boundedQuantization } : {}),
    ...(boundedModelId !== undefined ? { modelId: boundedModelId } : {}),
  };
}

/**
 * Provider-backed translation with content-addressed fast-path cache, bounded
 * timeout, cancellation, validated output, and real latency stats.
 */
export class TransformTranslationPipeline {
  readonly cache: TransformCachePort;
  readonly timeoutMs: number;
  readonly providerId: string;
  private readonly provider: TransformTranslationProvider | undefined;
  private readonly monotonicNow: () => number;
  /** In-flight provider AbortControllers, aborted on Scenario F dispose(). */
  private readonly activeControllers = new Set<AbortController>();
  private requests = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private providerCalls = 0;
  private providerSuccesses = 0;
  private providerFailures = 0;
  private providerTimeouts = 0;
  private providerCancelled = 0;
  private totalProviderLatencyMs = 0;
  private lastRequest: TransformTranslationLatencyStats | null = null;

  constructor(options: TransformTranslationPipelineOptions = {}) {
    this.provider = options.provider;
    if (this.provider !== undefined && typeof this.provider.translate !== 'function') {
      throw new TransformTranslationError('TRANSFORM_TRANSLATION_PROVIDER_UNCONFIGURED', 'translation provider must implement translate()');
    }
    this.cache = options.cache ?? new TransformCache();
    const timeoutMs = options.timeoutMs ?? TRANSFORM_TRANSLATION_DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > TRANSFORM_TRANSLATION_MAX_TIMEOUT_MS) {
      throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', 'translation timeoutMs is outside the bounded positive integer range');
    }
    this.timeoutMs = timeoutMs;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.providerId = normalizeProviderId(this.provider?.id);
  }

  getStats(): TransformTranslationPipelineStats {
    return {
      requests: this.requests,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      providerCalls: this.providerCalls,
      providerSuccesses: this.providerSuccesses,
      providerFailures: this.providerFailures,
      providerTimeouts: this.providerTimeouts,
      providerCancelled: this.providerCancelled,
      totalProviderLatencyMs: this.totalProviderLatencyMs,
      averageProviderLatencyMs: this.providerCalls === 0 ? 0 : this.totalProviderLatencyMs / this.providerCalls,
      lastRequest: this.lastRequest,
      cache: this.cache.getStats(),
    };
  }

  get stats(): TransformTranslationPipelineStats {
    return this.getStats();
  }

  /** Selective transform_cache invalidation (e.g. policy revoked or model changed). */
  invalidateCache(filter: TransformCacheInvalidationFilter = {}): number {
    return this.cache.invalidate(filter);
  }

  /** Wipe the whole transform cache (local "clear cache" opt-in). */
  clearCache(resetStats = true): void {
    this.cache.clear(resetStats);
  }

  /**
   * Scenario F BYOK clean stop: abort every in-flight provider call and await
   * the optional provider dispose hook. The cache is intentionally NOT wiped
   * here — durable caches are the point of the SQLite backend; explicit wipes
   * go through clearCache()/invalidateCache(). Errors never block stop().
   */
  async dispose(): Promise<void> {
    for (const controller of [...this.activeControllers]) {
      try { controller.abort(new Error('transform translation pipeline disposed')); } catch { /* idempotent */ }
    }
    this.activeControllers.clear();
    const provider = this.provider;
    if (typeof provider?.dispose === 'function') {
      try { await provider.dispose(); } catch { /* teardown must not block runtime.stop() */ }
    }
  }

  private recordLatency(stats: TransformTranslationLatencyStats): void {
    this.lastRequest = stats;
  }

  async translate(input: TransformTranslationRequest): Promise<TransformTranslationResult> {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', 'translation request must be an object');
    }
    if (typeof input.text !== 'string') {
      throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', 'translation text must be a string');
    }
    const sanitizedSource = sanitizeTransformText(input.text, TRANSFORM_TRANSLATION_MAX_CHARS);
    if (sanitizedSource.truncated || sanitizedSource.invalidUnicode || sanitizedSource.controlsRemoved
      || sanitizedSource.text.trim().length === 0) {
      throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', 'translation text is empty, unsafe, malformed or over the bounded length');
    }
    const sourceLocale = normalizeTranslationLocale(input.sourceLocale, 'sourceLocale');
    const targetLocale = normalizeTranslationLocale(input.targetLocale, 'targetLocale');
    const policyId = normalizePolicyId(input.policyId);
    const timeoutMs = input.timeoutMs ?? this.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > TRANSFORM_TRANSLATION_MAX_TIMEOUT_MS) {
      throw new TransformTranslationError('TRANSFORM_TRANSLATION_INVALID_REQUEST', 'translation timeoutMs is outside the bounded positive integer range');
    }
    const signal = input.signal;
    if (signal?.aborted) {
      throw new TransformTranslationError('TRANSFORM_TRANSLATION_CANCELLED', 'translation request was cancelled before start');
    }
    const totalStarted = this.monotonicNow();
    this.requests += 1;
    const lookup = this.cache.lookup({
      text: sanitizedSource.text,
      sourceLocale,
      targetLocale,
      policyId,
      providerId: this.providerId,
    });
    if (lookup.hit && lookup.entry !== null) {
      this.cacheHits += 1;
      const totalLatencyMs = Math.max(0, this.monotonicNow() - totalStarted);
      const stats: TransformTranslationLatencyStats = {
        cacheHit: true,
        providerCalled: false,
        cacheLookupLatencyMs: lookup.latencyMs,
        providerLatencyMs: 0,
        totalLatencyMs,
      };
      this.recordLatency(stats);
      return this.buildResult(sanitizedSource.text, lookup.entry.translatedText, lookup.key, {
        cacheHit: true,
        providerCalled: false,
        cacheLookupLatencyMs: lookup.latencyMs,
        providerLatencyMs: 0,
        totalLatencyMs,
        ...(lookup.entry.providerModel !== undefined ? { providerModel: lookup.entry.providerModel } : {}),
        ...(lookup.entry.depthUsed !== undefined ? { depthUsed: lookup.entry.depthUsed } : {}),
      });
    }
    this.cacheMisses += 1;
    const provider = this.provider;
    if (provider === undefined) {
      const totalLatencyMs = Math.max(0, this.monotonicNow() - totalStarted);
      this.recordLatency({
        cacheHit: false,
        providerCalled: false,
        cacheLookupLatencyMs: lookup.latencyMs,
        providerLatencyMs: 0,
        totalLatencyMs,
      });
      throw new TransformTranslationError(
        'TRANSFORM_TRANSLATION_PROVIDER_UNCONFIGURED',
        'no NMT/translation provider is configured for transform_cache miss; refusing to return a fake fallback string',
      );
    }

    const providerStarted = this.monotonicNow();
    this.providerCalls += 1;
    const controller = new AbortController();
    this.activeControllers.add(controller);
    let timedOut = false;
    const timer: unknown = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('translation provider timed out after ' + timeoutMs + 'ms'));
    }, timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let providerOutput: NormalizedProviderOutput;
    let providerAbortListener: (() => void) | undefined;
    const providerAborted = new Promise<never>((_resolve, reject) => {
      providerAbortListener = () => {
        const reason = controller.signal.reason;
        reject(reason instanceof Error ? reason : new Error('translation provider was aborted'));
      };
      if (controller.signal.aborted) providerAbortListener();
      else controller.signal.addEventListener('abort', providerAbortListener, { once: true });
    });
    void providerAborted.catch(() => {});
    try {
      if (typeof provider.preflight === 'function') {
        await Promise.race([Promise.resolve(provider.preflight(controller.signal)), providerAborted]);
      }
      const raw = await Promise.race([
        provider.translate({
          text: sanitizedSource.text,
          sourceLocale,
          targetLocale,
          policyId,
          signal: controller.signal,
        }),
        providerAborted,
      ]);
      if (timedOut) {
        throw new TransformTranslationError('TRANSFORM_TRANSLATION_PROVIDER_TIMEOUT', 'translation provider timed out after ' + timeoutMs + 'ms');
      }
      if (signal?.aborted) {
        throw new TransformTranslationError('TRANSFORM_TRANSLATION_CANCELLED', 'translation request was cancelled');
      }
      providerOutput = normalizeProviderOutput(raw);
    } catch (error) {
      const providerLatencyMs = Math.max(0, this.monotonicNow() - providerStarted);
      let mapped: TransformTranslationError;
      if (timedOut) {
        mapped = new TransformTranslationError('TRANSFORM_TRANSLATION_PROVIDER_TIMEOUT', 'translation provider timed out after ' + timeoutMs + 'ms', error);
      } else if (signal?.aborted) {
        mapped = new TransformTranslationError('TRANSFORM_TRANSLATION_CANCELLED', 'translation request was cancelled', error);
      } else if (error instanceof TransformTranslationError) {
        mapped = error;
      } else {
        mapped = new TransformTranslationError(
          'TRANSFORM_TRANSLATION_PROVIDER_FAILED',
          'translation provider failed: ' + (error instanceof Error ? error.message : String(error)),
          error,
        );
      }
      this.providerFailures += 1;
      if (mapped.code === 'TRANSFORM_TRANSLATION_PROVIDER_TIMEOUT') this.providerTimeouts += 1;
      if (mapped.code === 'TRANSFORM_TRANSLATION_CANCELLED') this.providerCancelled += 1;
      this.totalProviderLatencyMs += providerLatencyMs;
      this.recordLatency({
        cacheHit: false,
        providerCalled: true,
        cacheLookupLatencyMs: lookup.latencyMs,
        providerLatencyMs,
        totalLatencyMs: Math.max(0, this.monotonicNow() - totalStarted),
      });
      throw mapped;
    } finally {
      clearTimeout(timer as ReturnType<typeof setTimeout>);
      this.activeControllers.delete(controller);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (providerAbortListener) controller.signal.removeEventListener('abort', providerAbortListener);
    }
    const providerLatencyMs = Math.max(0, this.monotonicNow() - providerStarted);
    this.providerSuccesses += 1;
    this.totalProviderLatencyMs += providerLatencyMs;
    // #342 Scenario E: an explicitly labelled mock fallback is never a real
    // translation; do not let it occupy the TTL cache and mask a later model install.
    if (providerOutput.providerModel?.startsWith('mock-fallback:') !== true) {
      this.cache.store(lookup.key, providerOutput.translatedText, {
        ...(providerOutput.providerModel !== undefined ? { providerModel: providerOutput.providerModel } : {}),
        ...(providerOutput.depthUsed !== undefined ? { depthUsed: providerOutput.depthUsed } : {}),
      });
    }
    const totalLatencyMs = Math.max(0, this.monotonicNow() - totalStarted);
    this.recordLatency({
      cacheHit: false,
      providerCalled: true,
      cacheLookupLatencyMs: lookup.latencyMs,
      providerLatencyMs,
      totalLatencyMs,
    });
    return this.buildResult(sanitizedSource.text, providerOutput.translatedText, lookup.key, {
      cacheHit: false,
      providerCalled: true,
      cacheLookupLatencyMs: lookup.latencyMs,
      providerLatencyMs,
      totalLatencyMs,
      ...(providerOutput.providerModel !== undefined ? { providerModel: providerOutput.providerModel } : {}),
      ...(providerOutput.depthUsed !== undefined ? { depthUsed: providerOutput.depthUsed } : {}),
      ...(providerOutput.backend !== undefined ? { backend: providerOutput.backend } : {}),
      ...(providerOutput.fallbackReason !== undefined ? { fallbackReason: providerOutput.fallbackReason } : {}),
      ...(providerOutput.quantization !== undefined ? { quantization: providerOutput.quantization } : {}),
      ...(providerOutput.modelId !== undefined ? { modelId: providerOutput.modelId } : {}),
    });
  }

  private buildResult(
    sourceText: string,
    translatedText: string,
    key: TransformCacheKey,
    metrics: TransformTranslationLatencyStats & {
      readonly providerModel?: string;
      readonly depthUsed?: number;
      readonly backend?: string;
      readonly fallbackReason?: string;
      readonly quantization?: string;
      readonly modelId?: string;
    },
  ): TransformTranslationResult {
    const consistency = auditTransformTranslationConsistency(sourceText, translatedText, { autoProperNouns: false });
    return {
      sourceText,
      translatedText,
      normalizedTextHash: key.normalizedTextHash,
      cacheKey: key.cacheKey,
      sourceLocale: key.sourceLocale,
      targetLocale: key.targetLocale,
      policyId: key.policyId,
      providerId: key.providerId,
      cacheHit: metrics.cacheHit,
      providerCalled: metrics.providerCalled,
      cacheLookupLatencyMs: metrics.cacheLookupLatencyMs,
      providerLatencyMs: metrics.providerLatencyMs,
      totalLatencyMs: metrics.totalLatencyMs,
      ...(metrics.providerModel !== undefined ? { providerModel: metrics.providerModel } : {}),
      ...(metrics.depthUsed !== undefined ? { depthUsed: metrics.depthUsed } : {}),
      ...(metrics.backend !== undefined ? { backend: metrics.backend } : {}),
      ...(metrics.fallbackReason !== undefined ? { fallbackReason: metrics.fallbackReason } : {}),
      ...(metrics.quantization !== undefined ? { quantization: metrics.quantization } : {}),
      ...(metrics.modelId !== undefined ? { modelId: metrics.modelId } : {}),
      consistency,
      cacheStats: this.cache.getStats(),
    };
  }
}
