import { connect as connectNet } from 'node:net';
import type { Duplex } from 'node:stream';
import { computePosition, offset, shift, type Placement, type Platform } from './vendor/floating-ui.core.mjs';
import type { NewtypeRuntime, RuntimeActionDriver } from './bridge.js';
import type { ActionOp, ChildSessionControlResult, ChildSessionLaunchOptIn, ChildSessionStatus, InputNackEvent, MaskContour, PaintImageSource, PaintOp, Rect, ReversibleAction, SceneCandidate, SpatialPaintSemantics, SpotlightFreeMargin, UiEvent } from './types.js';
import type { BackdropSynthesisResult, PaintBackgroundState, PaintBackgroundStatus } from './types.js';
import { normalizeTransformLocaleTag } from './transform-interlayer.js';
import { adaptInlineMaskTextPaintOp } from './inline-mask-text-typeset.js';
import {
  isValidSrgbRgb,
  selectOpticalBlendPolicy,
  type ApcaInkTokens,
} from './optical-blend-policy.js';
import { INTERACTIVE_SOFT_DEGRADE_MS, type BackgroundJobSnapshot } from './sla-budget.js';
import {
  AMBIENT_TYPING_IPC_METHODS,
  buildSetAmbientTypingEnabledParams,
  buildSetAmbientTypingFocusParams,
  normalizeAmbientTypingStatus,
  type AmbientTypingStatus,
} from './ambient-typing-wire.js';
import type { ChildSessionBridge } from './mcp-transport.js';
import type { DocumentVectorsRequest } from './document-vectors-client.js';
import type { PdfVectorPageSource } from './pdf-vector-adapter.js';
import { ExternalGazeStreamAdapter } from './attention.js';
import type { Point } from './types.js';
import type { SpatialInkStrokeIdentity, SpatialInkStrokeSample } from './one-euro-filter.js';
import { clearSharedMemoryMappingCache, mask8BoundsFromSharedPayload, mask8RleFromSharedPayload, openValidatedWindowsSharedMemory } from './shared-memory.js';
// Re-import every protocol type the client implementation references.
import {
  LAYER1_PIPE_NAME,
  captureStreamEventFrameSeq,
  orderCaptureStreamEventsByPriority,
  qpcStageSpansFromObserveResult,
} from './native-layer1.js';
import type {
  NativeAiStatus,
  NativeAsrWordEvent,
  NativeCaptureFrameMeta,
  NativeCaptureStreamEvent,
  NativeCaptureStreamPoll,
  NativeDesktopElement,
  NativeGazeCalibration,
  NativeGazeCalibrationPoint,
  NativeGazeSample,
  NativeHotkeyEvent,
  NativeInputGapResult,
  NativeObserveRequest,
  NativeObserveResult,
  NativeOcrWord,
  NativePointerSample,
  NativeLowResSegmentResult,
  NativeSegmentationMaskRle,
  NativeSegmentPointResult,
  NativeSegmentPointSharedResult,
  NativeSharedMemoryDescriptor,
  NativeTextSelectionInfo,
  NativeUiaNode,
  NativeVisualSample,
  NativeVisualSampleRequest,
  NativeWindowInfo,
  DocumentTextResult,
  Layer1Rpc,
} from './native-layer1.js';

const PAINT_LOCALE_KEYS = ['targetLocale', 'remapLocale'] as const;

/**
 * Canonicalize an EN/JA/ZH paint locale into the exact BCP 47 profile consumed
 * by PR #233's L0 DirectWrite cache (`en-US` / `ja-JP` / `zh-CN` / `zh-TW`).
 * Unknown, unsupported, empty or non-string metadata fails open to undefined
 * and never throws.
 */
export function normalizePaintLocaleTag(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const canonical = normalizeTransformLocaleTag(value);
  if (canonical === undefined) return undefined;
  try {
    const parsed = new Intl.Locale(canonical);
    const language = parsed.language.toLowerCase();
    if (language === 'en') return 'en-US';
    if (language === 'ja') return 'ja-JP';
    if (language === 'zh') {
      const script = parsed.script?.toLowerCase();
      const region = parsed.region?.toUpperCase();
      return script === 'hant' || region === 'TW' || region === 'HK' || region === 'MO'
        ? 'zh-TW'
        : 'zh-CN';
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Normalize only optional paint locale metadata before it reaches native
 * L0 DirectWrite. Ops without semantics/locale parameters are returned by
 * reference (zero extra serialization for default/no-translation paints).
 * Invalid/empty locale keys are removed fail-open while preserving unrelated
 * semantics parameters; the input op is never mutated or thrown from.
 */
export function normalizePaintLocaleMetadata(op: PaintOp): PaintOp {
  try {
    const semantics = (op as { semantics?: SpatialPaintSemantics }).semantics;
    if (!semantics || typeof semantics !== 'object') return op;
    const parameters = semantics.parameters;
    if (!parameters || typeof parameters !== 'object') return op;
    if (!Object.prototype.hasOwnProperty.call(parameters, 'targetLocale')
      && !Object.prototype.hasOwnProperty.call(parameters, 'remapLocale')) {
      return op;
    }
    const nextParameters: Record<string, number | string | boolean> = { ...parameters };
    let changed = false;
    for (const key of PAINT_LOCALE_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(nextParameters, key)) continue;
      const normalized = normalizePaintLocaleTag(nextParameters[key]);
      if (normalized === undefined) {
        delete nextParameters[key];
        changed = true;
      } else if (normalized !== nextParameters[key]) {
        nextParameters[key] = normalized;
        changed = true;
      }
    }
    if (!changed) return op;
    const { parameters: _originalParameters, ...restSemantics } = semantics;
    const nextSemantics = Object.keys(nextParameters).length === 0
      ? restSemantics
      : { ...restSemantics, parameters: nextParameters };
    return { ...op, semantics: nextSemantics } as PaintOp;
  } catch {
    return op;
  }
}

/** Optional background sample plus policy overrides for optical token derivation. */
export interface PaintOpticalContext {
  readonly backgroundRgb?: unknown;
  /** Optional background opacity metadata; anything other than explicitly opaque fails closed. */
  readonly backgroundAlpha?: unknown;
  readonly backgroundOpacity?: unknown;
  readonly inkRgb?: unknown;
  readonly targetLc?: number;
  readonly maxScrimAlpha?: number;
  readonly reducedMotion?: boolean;
  readonly forcedColors?: boolean;
}

export type PaintOpWithOpticalTokens = PaintOp & Partial<ApcaInkTokens>;

/**
 * Derive the APCA host optical tokens from one explicit background sample.
 * Missing or invalid samples return null so callers can keep the exact original
 * payload reference without allocating anything.
 */
export function deriveHostOpticalTheme(
  backgroundRgb: unknown,
  options: Omit<PaintOpticalContext, 'backgroundRgb'> = {},
): ApcaInkTokens | null {
  if (backgroundRgb === undefined || backgroundRgb === null) return null;
  const policy = selectOpticalBlendPolicy({ ...options, backgroundRgb });
  return policy.ok ? policy.tokens : null;
}

/**
 * Normalize optional optical tokens on a paint payload. A caller background can
 * ride `style.backgroundRgb` (the documented host-background input) or an
 * explicit `hostBgRgb`; an observation context may supply `backgroundRgb`.
 * With no valid background the exact input reference is returned (zero work).
 */
export function normalizePaintOpticalMetadata(
  op: PaintOp,
  context?: PaintOpticalContext,
): PaintOpWithOpticalTokens {
  const candidate = op as PaintOp & Partial<ApcaInkTokens> & {
    readonly hostBgRgb?: unknown;
    readonly backgroundAlpha?: unknown;
    readonly backgroundOpacity?: unknown;
    readonly style?: { readonly backgroundRgb?: unknown; readonly backgroundAlpha?: unknown; readonly backgroundOpacity?: unknown };
  };
  if (candidate.hostOpticalBlendMode !== undefined) return op;
  const backgroundRgb = candidate.hostBgRgb ?? candidate.style?.backgroundRgb ?? context?.backgroundRgb;
  if (backgroundRgb === undefined || backgroundRgb === null) return op;
  const { backgroundRgb: _contextBackground, ...contextOptions } = context ?? {};
  const candidateAlpha = candidate.backgroundAlpha ?? candidate.style?.backgroundAlpha;
  const candidateOpacity = candidate.backgroundOpacity ?? candidate.style?.backgroundOpacity;
  const options: PaintOpticalContext = {
    ...contextOptions,
    ...(candidateAlpha !== undefined ? { backgroundAlpha: candidateAlpha } : {}),
    ...(candidateOpacity !== undefined ? { backgroundOpacity: candidateOpacity } : {}),
  };
  const tokens = deriveHostOpticalTheme(backgroundRgb, options);
  if (tokens === null) return op;
  return { ...op, ...tokens };
}

/**
 * Normalize one layout_sync theme patch: only a patch carrying a valid background
 * gains the derived APCA tokens; absent/invalid samples return the original.
 */
export function normalizeLayoutSyncOpticalPatch<T>(patch: T, context?: PaintOpticalContext): T {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const raw = patch as Record<string, unknown>;
  if (raw.hostOpticalBlendMode !== undefined) return patch;
  const backgroundRgb = raw.hostBgRgb ?? context?.backgroundRgb;
  if (backgroundRgb === undefined || backgroundRgb === null) return patch;
  const { backgroundRgb: _contextBackground, ...contextOptions } = context ?? {};
  const options: PaintOpticalContext = {
    ...contextOptions,
    ...(raw.backgroundAlpha !== undefined ? { backgroundAlpha: raw.backgroundAlpha } : {}),
    ...(raw.backgroundOpacity !== undefined ? { backgroundOpacity: raw.backgroundOpacity } : {}),
  };
  const tokens = deriveHostOpticalTheme(backgroundRgb, options);
  if (tokens === null) return patch;
  return { ...raw, ...tokens } as T;
}

/** Normalize every patch in a layout_sync envelope; no background leaves it untouched by reference. */
export function normalizeLayoutSyncOpticalPayload<T>(payload: T, context?: PaintOpticalContext): T {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const raw = payload as Record<string, unknown>;
  if (!Array.isArray(raw.patches)) return payload;
  let changed = false;
  const patches = raw.patches.map((patch) => {
    const next = normalizeLayoutSyncOpticalPatch(patch, context);
    if (next !== patch) changed = true;
    return next;
  });
  return changed ? ({ ...raw, patches } as T) : payload;
}

/** #237/#264: metadata field names accepted by host.js normalizeBackgroundStatus. */
const PAINT_BACKGROUND_SOURCE_KEYS = ['degraded', 'backgroundJob', 'background_job'] as const;
const PAINT_BACKGROUND_LABEL_MAX_CHARS = 80;
const PAINT_BACKGROUND_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function normalizePaintBackgroundState(value: unknown): PaintBackgroundState | '' {
  if (typeof value !== 'string') return '';
  const state = value.trim().toLowerCase();
  return state === 'background' || state === 'degraded' ? state : '';
}

function normalizePaintBackgroundLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let text = value;
  if (typeof text.normalize === 'function') text = text.normalize('NFC');
  text = text.replace(PAINT_BACKGROUND_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > PAINT_BACKGROUND_LABEL_MAX_CHARS
    ? text.slice(0, PAINT_BACKGROUND_LABEL_MAX_CHARS - 1) + '…'
    : text;
}

function normalizePaintBackgroundEtaMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * #237/#264: normalize degraded / backgroundJob / background_job metadata exactly
 * like host.js normalizeBackgroundStatus. Accepted sources (in precedence order)
 * are boolean, state string or { state?, status?, label/message/title, etaMs/eta_ms }.
 * Missing/false/invalid metadata returns null (fail-closed, never throws).
 */
export function normalizePaintBackgroundStatus(paint: unknown): PaintBackgroundStatus | null {
  try {
    if (paint === null || typeof paint !== 'object' || Array.isArray(paint)) return null;
    const record = paint as Record<string, unknown>;
    let state: PaintBackgroundState | '' = '';
    let source: string | null = null;
    let labelValue: unknown;
    let etaValue: unknown;
    for (const key of PAINT_BACKGROUND_SOURCE_KEYS) {
      const candidate = record[key];
      if (candidate === undefined || candidate === null || candidate === false) continue;
      if (candidate === true) {
        state = key === 'degraded' ? 'degraded' : 'background';
        source = key;
        break;
      }
      if (typeof candidate === 'string') {
        state = normalizePaintBackgroundState(candidate);
        if (state) { source = key; break; }
        continue;
      }
      if (typeof candidate === 'object' && !Array.isArray(candidate)) {
        const obj = candidate as Record<string, unknown>;
        const rawState = obj.state ?? obj.status;
        if (rawState !== undefined) {
          state = normalizePaintBackgroundState(rawState);
          if (!state) continue;
        } else {
          state = key === 'degraded' ? 'degraded' : 'background';
        }
        source = key;
        labelValue = obj.label ?? obj.message ?? obj.title;
        etaValue = obj.etaMs ?? obj.eta_ms;
        break;
      }
    }
    if (source === null || state === '') return null;
    // A later metadata object may still supply label/eta when the winning source
    // was a boolean or had blanks (host.js parity).
    if (labelValue === undefined || etaValue === undefined) {
      for (const key of PAINT_BACKGROUND_SOURCE_KEYS) {
        const candidate = record[key];
        if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
        const obj = candidate as Record<string, unknown>;
        if (labelValue === undefined) labelValue = obj.label ?? obj.message ?? obj.title;
        if (etaValue === undefined) etaValue = obj.etaMs ?? obj.eta_ms;
      }
    }
    const label = normalizePaintBackgroundLabel(labelValue);
    const etaMs = normalizePaintBackgroundEtaMs(etaValue);
    return {
      state,
      ...(label !== undefined ? { label } : {}),
      ...(etaMs !== undefined ? { etaMs } : {}),
    };
  } catch {
    return null;
  }
}

/** Context-derived hint inputs: pure helper, never touches runtime state. */
export interface PaintBackgroundContext {
  /** Elapsed time of the heavy task; at/after softDegradeMs yields degraded. */
  readonly elapsedMs?: number;
  /** slaGuard.softDegradeMs threshold; defaults INTERACTIVE_SOFT_DEGRADE_MS (8000). */
  readonly softDegradeMs?: number;
  /** True when the paint is associated with a still-running background job. */
  readonly backgroundJob?: boolean;
  /** Optional label supplied by the background job. */
  readonly label?: string;
  /** Optional ETA (ms) supplied by the background job. */
  readonly etaMs?: number;
}

function isCanonicalPaintBackgroundStatus(value: unknown, status: PaintBackgroundStatus): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'state' && key !== 'label' && key !== 'etaMs') return false;
  }
  return record.state === status.state
    && record.label === status.label
    && record.etaMs === status.etaMs;
}

/**
 * #237/#264: normalize optional degraded/backgroundJob metadata on a paint payload.
 * - No metadata and no qualifying context (<softDegradeMs, no background job):
 *   returns the exact input reference without allocating.
 * - Explicit metadata is normalized (alias background_job -> canonical field);
 *   invalid metadata is stripped fail-closed without throwing.
 * - Context with elapsedMs >= softDegradeMs or backgroundJob=true attaches the
 *   canonical hint shape host.js consumes: { state, label?, etaMs? }.
 */
export function normalizePaintBackgroundMetadata(
  op: PaintOp,
  context?: PaintBackgroundContext,
): PaintOp {
  if (op === null || typeof op !== 'object') return op;
  const record = op as unknown as Record<string, unknown>;
  let hasMeaningfulMetadata = false;
  for (const key of PAINT_BACKGROUND_SOURCE_KEYS) {
    const value = record[key];
    if (value !== undefined && value !== null && value !== false) { hasMeaningfulMetadata = true; break; }
  }
  if (hasMeaningfulMetadata) {
    const status = normalizePaintBackgroundStatus(record);
    const rest: Record<string, unknown> = { ...record };
    delete rest.degraded;
    delete rest.backgroundJob;
    delete rest.background_job;
    if (status === null) return rest as unknown as PaintOp;
    const canonicalField = status.state === 'degraded' ? 'degraded' : 'backgroundJob';
    if (rest[canonicalField] === undefined) {
      const otherPresent = PAINT_BACKGROUND_SOURCE_KEYS.some((key) => key !== canonicalField && record[key] !== undefined);
      if (!otherPresent && isCanonicalPaintBackgroundStatus(record[canonicalField], status)) return op;
    }
    return { ...rest, [canonicalField]: status } as unknown as PaintOp;
  }
  if (context === undefined) return op;
  const threshold = typeof context.softDegradeMs === 'number'
    && Number.isFinite(context.softDegradeMs) && context.softDegradeMs >= 0
    ? context.softDegradeMs
    : INTERACTIVE_SOFT_DEGRADE_MS;
  const elapsed = typeof context.elapsedMs === 'number' && Number.isFinite(context.elapsedMs)
    ? context.elapsedMs
    : undefined;
  const degraded = elapsed !== undefined && elapsed >= threshold;
  const hasBackgroundJob = context.backgroundJob === true;
  if (!degraded && !hasBackgroundJob) return op;
  const state: PaintBackgroundState = degraded ? 'degraded' : 'background';
  const label = normalizePaintBackgroundLabel(context.label);
  const etaMs = normalizePaintBackgroundEtaMs(context.etaMs);
  const status: PaintBackgroundStatus = {
    state,
    ...(label !== undefined ? { label } : {}),
    ...(etaMs !== undefined ? { etaMs } : {}),
  };
  return { ...op, [degraded ? 'degraded' : 'backgroundJob']: status } as PaintOp;
}

export class Layer1RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'Layer1RpcError';
  }
}

/**
 * ADR-4b source-window attribution: only a finite positive integer is a real HWND.
 * Unknown/invalid values are omitted from the wire so Rust keeps treating them as 0.
 */
function validSourceHwnd(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

/** ADR-15d: bounded, cumulative capture-stream consumption summary for diagnostics. */
export interface CaptureStreamSummary {
  /** Highest sequence observed (frame/diff frameSeq or padding nextSeq). */
  readonly lastSeq: number;
  /** Cumulative event counts consumed by this connector. */
  readonly kindCounts: Readonly<{ frame: number; diff: number; padding: number }>;
}

function emptyCaptureStreamSummary(): CaptureStreamSummary {
  return { lastSeq: 0, kindCounts: { frame: 0, diff: 0, padding: 0 } };
}

function sourceHwndFromMetadata(value: bigint | undefined): number | undefined {
  if (value === undefined || value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return validSourceHwnd(Number(value));
}

function sourceHwndParam(sourceHwnd: number | undefined): { sourceHwnd?: number } {
  const hwnd = validSourceHwnd(sourceHwnd);
  return hwnd === undefined ? {} : { sourceHwnd: hwnd };
}

/**
 * ADR-7 portal failure visibility: portal refreshes retry every 100-500ms, so a transient
 * capture failure (occluded source, focus change) must not flood stderr. Warn at most once
 * per portal per window; stale throttle entries are pruned when a warning is emitted.
 */
export const PORTAL_CAPTURE_FAILURE_WARN_INTERVAL_MS = 30_000;

/** ADR-12: hard cap for the per-portal refresh timestamp table (currently active ids only). */
export const PORTAL_REFRESH_STATE_MAX = 128;

/** Round69: deictic duplicate suppression window (streaming onset revisions). */
export const RECENT_DEICTIC_DEDUP_WINDOW_MS = 400;
/** Round69: stale per-phrase dedup timestamps expire after this event-time span. */
export const RECENT_DEICTIC_TTL_MS = 5_000;
/** Round69: hard cap for the per-phrase deictic dedup table. */
export const RECENT_DEICTIC_PHRASE_MAX = 32;
/** Round69: hard caps for the other per-hwnd advisory caches. */
export const WINDOW_INFO_HOT_CACHE_MAX = 32;
export const STABLE_HOST_KEYS_MAX = 128;

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export interface WindowsLayer1IpcClientOptions {
  readonly pipePath?: string;
  readonly timeoutMs?: number;
  /** Injectable for tests and nonstandard hosts; production uses Node's named-pipe capable net.connect. */
  readonly connectTransport?: () => Duplex;
}

/** One physical monitor as reported by the daemon's `layer1.monitors` (issue #106/#116). */
export interface NativeMonitorInfo {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Taskbar-safe work area in the same physical-pixel virtual-desktop space. */
  readonly rcWork?: Rect;
  readonly primary: boolean;
  readonly dpiX?: number;
  readonly dpiY?: number;
  readonly scale?: number;
}

/** Virtual desktop topology spanning every monitor (negative origins possible). */
export interface NativeMonitorTopology {
  readonly virtualOriginX: number;
  readonly virtualOriginY: number;
  readonly virtualWidth: number;
  readonly virtualHeight: number;
  readonly monitors: readonly NativeMonitorInfo[];
}

/**
 * newline-delimited JSON-RPC client for the Rust `win-layer1` daemon.
 * On Windows the default path is the local named pipe `\\.\pipe\newtype-layer1-v2`.
 */
export class WindowsLayer1IpcClient implements Layer1Rpc {
  private readonly pipePath: string;
  private readonly timeoutMs: number;
  private readonly connectTransport: (() => Duplex) | undefined;
  private stream: Duplex | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(options: WindowsLayer1IpcClientOptions = {}) {
    this.pipePath = options.pipePath ?? LAYER1_PIPE_NAME;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.connectTransport = options.connectTransport;
  }

  /** Register an externally spawned helper process with the daemon's connection-scoped
   * Job Object: when this IPC connection drops (runtime crash/restart/exit), the kernel
   * terminates the tracked process in the same instant — no zombie helpers (issue #68). */
  async trackProcess(pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) {
      throw new Layer1RpcError(-32602, `layer1.trackProcess requires a positive uint32 pid, got ${pid}`);
    }
    if (pid === process.pid) {
      throw new Layer1RpcError(-32602, 'refusing to track the runtime process itself');
    }
    await this.call('layer1.trackProcess', { pid });
  }

  async observe(req: NativeObserveRequest = {}): Promise<NativeObserveResult> {
    return (await this.call('layer1.observe', req)) as NativeObserveResult;
  }

  /** Occlusion-immune per-window capture (issue #90): frames from the window's
   * own DWM surface — visible even when fully covered on the main desktop. */
  async captureWindow(hwnd: number): Promise<{
    shared: unknown;
    capturedAtMs: number;
  }> {
    return (await this.call('layer1.capture.window', { hwnd })) as {
      shared: unknown;
      capturedAtMs: number;
    };
  }

  /** Child Session environment probe (issue #90 PoC). */
  async childSessionProbe(): Promise<unknown> {
    return this.call('layer1.childSession.probe', {});
  }

  /** Round61: authoritative owned-lifecycle status (read-only, lazy daemon state). */
  async childSessionBackendStatus(): Promise<ChildSessionStatus> {
    return (await this.call('layer1.childSession.backendStatus', {})) as ChildSessionStatus;
  }

  /** Round61: internal opt-in launch RPC; gate failures arrive as JSON-RPC errors with data.code. */
  async childSessionRequestLaunch(optIn: ChildSessionLaunchOptIn): Promise<ChildSessionControlResult> {
    return (await this.call('layer1.childSession.requestLaunch', {
      childSession: optIn.childSession === true,
      acceptUnverifiedSku: optIn.acceptUnverifiedSku === true,
    })) as ChildSessionControlResult;
  }

  /** Round61: internal fail-closed stop RPC (idempotent). */
  async childSessionStop(params: { readonly reason?: string } = {}): Promise<ChildSessionControlResult> {
    return (await this.call('layer1.childSession.stop', params)) as ChildSessionControlResult;
  }

  /** Gaze-prewarm (issue #89 P2): encoder pass runs at fixation time so the
   * actual segment request hits the embedding cache (<5ms decode-only). */
  async aiPrewarm(roi?: { x: number; y: number; width: number; height: number }): Promise<void> {
    await this.call('layer1.ai.prewarm', roi ? { roi } : {});
  }

  /** PDF text-layer direct read (issue #89 P2): exact text without OCR. */
  async documentText(params: { path?: string; uri?: string; pages?: number[] }): Promise<DocumentTextResult> {
    return (await this.call('layer1.documentText', params)) as DocumentTextResult;
  }

  /**
   * #374 follow-up: PDF source vector stream for one page from the native
   * pdfium producer (layer1.documentVectors). The result is the raw
   * PdfVectorPageSource JSON; DocumentVectorsClient validates requests,
   * enforces budgets and feeds it to PdfVectorStreamAdapter.
   */
  async documentVectors(params: DocumentVectorsRequest): Promise<PdfVectorPageSource> {
    return (await this.call('layer1.documentVectors', params)) as PdfVectorPageSource;
  }

  async windowInfo(hwnd: number): Promise<NativeWindowInfo> {
    return (await this.call('layer1.windowInfo', { hwnd })) as NativeWindowInfo;
  }

  async paint(op: PaintOp): Promise<void> {
    await this.call(
      'layer1.paint',
      normalizePaintBackgroundMetadata(normalizePaintOpticalMetadata(normalizePaintLocaleMetadata(op))),
    );
  }

  async prepareAction(action: ActionOp): Promise<string> {
    const result = (await this.call('layer1.act.prepare', action)) as { token?: unknown };
    if (typeof result?.token !== 'string' || result.token.length === 0) {
      throw new Layer1RpcError(-32000, 'layer1.act.prepare returned no token');
    }
    return result.token;
  }

  async previewAction(token: string): Promise<void> {
    await this.call('layer1.act.preview', { token });
  }

  async commitAction(token: string): Promise<void> {
    await this.call('layer1.act.commit', { token });
  }

  async rollbackAction(token: string): Promise<void> {
    await this.call('layer1.act.rollback', { token });
  }

  /** Monotonic physical-input sequence used for pipeline preemption (issue #114 Phase 2). */
  async inputSequence(): Promise<{ readonly sequence: number }> {
    const result = (await this.call('layer1.inputSequence', {})) as { sequence?: unknown };
    if (typeof result?.sequence !== 'number' || !Number.isFinite(result.sequence)) {
      throw new Layer1RpcError(-32000, 'layer1.inputSequence returned no numeric sequence');
    }
    return { sequence: result.sequence };
  }

  /** Controlled-foreground quiet-window check before a foreground action (issue #114 Phase 2). */
  async inputGap(params: { quietForMs?: number; maxWaitMs?: number } = {}): Promise<NativeInputGapResult> {
    return (await this.call('layer1.inputGap', params)) as NativeInputGapResult;
  }

  async aiStatus(): Promise<NativeAiStatus> {
    return (await this.call('layer1.ai.status', {})) as NativeAiStatus;
  }

  /** Live capture-visibility toggle; invalid input/transport failures fail closed to null. */
  async setOverlayCaptureVisible(enabled: unknown): Promise<boolean | null> {
    if (typeof enabled !== 'boolean') return null;
    try {
      const result = await this.call('layer1.overlayCaptureVisible.setEnabled', { enabled });
      return result !== null && typeof result === 'object' && typeof (result as { enabled?: unknown }).enabled === 'boolean'
        ? (result as { enabled: boolean }).enabled
        : null;
    } catch { return null; }
  }

  async getOverlayCaptureVisible(): Promise<boolean | null> {
    try {
      const result = await this.call('layer1.overlayCaptureVisible.status', {});
      return result !== null && typeof result === 'object' && typeof (result as { enabled?: unknown }).enabled === 'boolean'
        ? (result as { enabled: boolean }).enabled
        : null;
    } catch { return null; }
  }

  /** Ground-truth monitor topology for multi-monitor coordinate clipping (issue #106/#116). */
  async monitors(): Promise<NativeMonitorTopology> {
    return (await this.call('layer1.monitors', {})) as NativeMonitorTopology;
  }

  /**
   * #237/#268: read the native ambient typing control-plane status over the existing
   * NDJSON pipe. Returns null when the daemon is unreachable or the response is
   * malformed (fail-closed, never rejects with an uncaught error).
   */
  async getAmbientTypingStatus(): Promise<AmbientTypingStatus | null> {
    try {
      return normalizeAmbientTypingStatus(
        await this.call(AMBIENT_TYPING_IPC_METHODS.status, {}),
      );
    } catch {
      return null;
    }
  }

  /**
   * #237/#268: enable/disable the native ambient typing gate. Invalid arguments
   * fail closed to null without issuing an RPC; transport/parse failures also
   * resolve null instead of throwing.
   */
  async setAmbientTypingEnabled(enabled: unknown): Promise<AmbientTypingStatus | null> {
    const params = buildSetAmbientTypingEnabledParams(enabled);
    if (params === null) return null;
    try {
      return normalizeAmbientTypingStatus(
        await this.call(AMBIENT_TYPING_IPC_METHODS.setEnabled, params),
      );
    } catch {
      return null;
    }
  }

  /**
   * #237/#268: report the latest focus summary to the native ambient typing gate.
   * Malformed focus input fails closed to null before any RPC; unreachable or
   * malformed responses resolve null.
   */
  async setAmbientTypingFocus(focus: unknown): Promise<AmbientTypingStatus | null> {
    const params = buildSetAmbientTypingFocusParams(focus);
    if (params === null) return null;
    try {
      return normalizeAmbientTypingStatus(
        await this.call(AMBIENT_TYPING_IPC_METHODS.setFocus, params),
      );
    } catch {
      return null;
    }
  }


  async segmentPoint(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeSegmentPointResult> {
    const result = (await this.call('layer1.ai.segment', {
      x,
      y,
      ...(threshold !== undefined ? { threshold } : {}),
      ...(roi ? { roi } : {}),
      ...sourceHwndParam(sourceHwnd),
    })) as { mask?: NativeSegmentationMaskRle; contours?: unknown };
    if (!result.mask) throw new Layer1RpcError(-32000, 'layer1.ai.segment returned no mask');
    // Issue #89 P2.3: attach only validated contours; malformed entries are dropped
    // individually so the mask remains usable even if one contour is corrupt.
    return { ...result.mask, contours: parseMaskContours(result.contours) };
  }

  async segmentPointShared(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeSegmentPointSharedResult> {
    const result = (await this.call('layer1.ai.segmentShared', {
      x,
      y,
      ...(threshold !== undefined ? { threshold } : {}),
      ...(roi ? { roi } : {}),
      ...sourceHwndParam(sourceHwnd),
    })) as Omit<NativeSegmentPointSharedResult, 'contours'> & { contours?: unknown };
    return { ...result, contours: parseMaskContours(result.contours) };
  }

  /** Issue #149 fast path: low-res contours/tight bbox without a 4K mask. */
  async segmentPointLowRes(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeLowResSegmentResult> {
    const result = (await this.call('layer1.ai.segment', {
      x,
      y,
      ...(threshold !== undefined ? { threshold } : {}),
      ...(roi ? { roi } : {}),
      contoursOnly: true,
      ...sourceHwndParam(sourceHwnd),
    })) as Omit<NativeLowResSegmentResult, 'contours'> & { contours?: unknown };
    return { ...result, contours: parseMaskContours(result.contours) };
  }

  /** Issue #149 shared-channel fast path; returns contours only (no shared mask blob). */
  async segmentPointSharedLowRes(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeLowResSegmentResult> {
    const result = (await this.call('layer1.ai.segmentShared', {
      x,
      y,
      ...(threshold !== undefined ? { threshold } : {}),
      ...(roi ? { roi } : {}),
      contoursOnly: true,
      ...sourceHwndParam(sourceHwnd),
    })) as Omit<NativeLowResSegmentResult, 'contours'> & { contours?: unknown };
    return { ...result, contours: parseMaskContours(result.contours) };
  }

  async captureRoi(roi: Rect, sourceHwnd?: number): Promise<NativeSharedMemoryDescriptor> {
    const result = (await this.call('layer1.capture.roi', { roi, ...sourceHwndParam(sourceHwnd) })) as {
      shared?: NativeSharedMemoryDescriptor;
    };
    if (!result.shared) throw new Layer1RpcError(-32000, 'layer1.capture.roi returned no shared-memory descriptor');
    return result.shared;
  }

  /** #374 P-4: run the native clean-backdrop synthesis on an already captured ROI. */
  async synthesizeBackdrop(
    image: PaintImageSource,
    bbox: Rect,
    textureTile: boolean,
  ): Promise<BackdropSynthesisResult> {
    const raw = (await this.call('layer1.backdrop.synthesize', { image, bbox, textureTile })) as Omit<BackdropSynthesisResult, 'shared'> & { shared?: NativeSharedMemoryDescriptor };
    const { shared: rawShared, ...meta } = raw;
    if (rawShared === undefined) return { ...meta };
    if (rawShared.format !== 'bgra8') throw new Error(`unsupported backdrop synthesis patch format: ${rawShared.format}`);
    const shared: PaintImageSource = { ...rawShared, format: 'bgra8' };
    return { ...meta, shared };
  }

  /** Metadata-only capture stream drain (mirrors `layer1.captureStream.poll`; never pixels). */
  async captureStreamPoll(maxEvents = 64): Promise<NativeCaptureStreamPoll> {
    return (await this.call('layer1.captureStream.poll', { maxEvents })) as NativeCaptureStreamPoll;
  }

  async detectElements(roi?: Rect): Promise<readonly NativeDesktopElement[]> {
    const result = (await this.call('layer1.ai.detectElements', roi ? { roi } : {})) as {
      elements?: readonly NativeDesktopElement[];
    };
    return result.elements ?? [];
  }

  async shutdown(): Promise<void> {
    await this.call('layer1.shutdown', {});
  }

  close(): void {
    this.failAll(new Error('layer1 IPC client closed'));
    this.stream?.destroy();
    this.stream = null;
  }

  private transport(): Duplex {
    if (this.stream && !this.stream.destroyed) return this.stream;
    const stream = this.connectTransport ? this.connectTransport() : connectNet(this.pipePath);
    this.stream = stream;
    this.buffer = '';
    stream.on('data', (chunk: Buffer | string) => this.onData(chunk));
    stream.on('error', (err) => this.failAll(err instanceof Error ? err : new Error(String(err))));
    stream.on('close', () => this.failAll(new Error('layer1 IPC connection closed')));
    return stream;
  }

  private async call(method: string, params: unknown): Promise<unknown> {
    const stream = this.transport();
    const id = this.nextId;
    this.nextId += 1;
    const request = { jsonrpc: '2.0', id, method, params };
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Layer1RpcError(-32001, `Timed out waiting for ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    stream.write(`${JSON.stringify(request)}\n`, (err) => {
      if (!err) return;
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(err);
      }
    });
    const result = await response;
    return result;
  }

  private onData(chunk: Buffer | string): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(
          new Layer1RpcError(
            typeof message.error.code === 'number' ? message.error.code : -32000,
            typeof message.error.message === 'string' ? message.error.message : 'layer1 RPC error',
            message.error.data,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/** Adapt one runtime ActionOp into the daemon's remote prepare/preview/commit/rollback lifecycle. */
export function createLayer1Action(op: ActionOp, client: Layer1Rpc): ReversibleAction {
  let token: string | null = null;
  const requireToken = (): string => {
    if (!token) throw new Error(`Layer1 action "${op.id}" has not been prepared`);
    return token;
  };
  return {
    op,
    prepare: async () => {
      token = await client.prepareAction(op);
    },
    preview: async () => {
      await client.previewAction(requireToken());
    },
    commit: async () => {
      await client.commitAction(requireToken());
    },
    rollback: async () => {
      await client.rollbackAction(requireToken());
    },
  };
}

/** RuntimeActionDriver backed by the daemon's prepared-action token lifecycle. */
export class Layer1RuntimeActionDriver implements RuntimeActionDriver {
  constructor(private readonly client: Layer1Rpc) {}

  async prepare(op: ActionOp): Promise<string> {
    return this.client.prepareAction(op);
  }

  async preview(_op: ActionOp, state: unknown): Promise<void> {
    await this.client.previewAction(requireTokenState(state));
  }

  async commit(_op: ActionOp, state: unknown): Promise<void> {
    await this.client.commitAction(requireTokenState(state));
  }

  async rollback(_op: ActionOp, state: unknown): Promise<void> {
    await this.client.rollbackAction(requireTokenState(state));
  }
}

/**
 * Round61 Layer1-backed ChildSessionBridge used by the runtime MCP transport.
 * Launch/stop traffic goes only to the internal `layer1.childSession.*` RPCs;
 * `observeState` is a cached O(1) read after any status/launch/stop interaction.
 */
export class Layer1ChildSessionBridge implements ChildSessionBridge {
  private cachedStatus: ChildSessionStatus | undefined;

  constructor(private readonly client: Layer1Rpc) {}

  private remember(status: ChildSessionStatus | undefined): void {
    if (status !== undefined) this.cachedStatus = status;
  }

  private static visible(status: ChildSessionStatus): boolean {
    return status.sessionAttached
      || status.phase === 'launching'
      || status.phase === 'active'
      || status.phase === 'degraded';
  }

  async getStatus(): Promise<ChildSessionStatus> {
    if (typeof this.client.childSessionBackendStatus !== 'function') {
      throw new Layer1RpcError(-32601, 'layer1.childSession.backendStatus is not wired by this daemon');
    }
    const status = await this.client.childSessionBackendStatus();
    this.remember(status);
    return status;
  }

  private mapRpcError(error: unknown, fallback: string): ChildSessionControlResult {
    if (error instanceof Layer1RpcError) {
      const data = error.data && typeof error.data === 'object' ? error.data as { code?: unknown; message?: unknown } : undefined;
      let code = typeof data?.code === 'string' ? data.code : undefined;
      if (code === undefined) {
        const match = /^([a-z][a-z0-9_]*):\s/.exec(error.message);
        if (match?.[1]) code = match[1];
      }
      if (error.code === -32601) code = 'child_session_not_wired';
      return {
        ok: false,
        code: code ?? fallback,
        message: typeof data?.message === 'string' ? data.message : error.message,
      };
    }
    return { ok: false, code: fallback, message: error instanceof Error ? error.message : String(error) };
  }

  async launch(optIn: ChildSessionLaunchOptIn): Promise<ChildSessionControlResult> {
    if (typeof this.client.childSessionRequestLaunch !== 'function') {
      return { ok: false, code: 'child_session_not_wired', message: 'layer1.childSession.requestLaunch is not wired by this daemon' };
    }
    try {
      const result = await this.client.childSessionRequestLaunch({
        childSession: optIn.childSession === true,
        acceptUnverifiedSku: optIn.acceptUnverifiedSku === true,
      });
      if (result.ok) this.remember(result.status);
      return result;
    } catch (error) {
      return this.mapRpcError(error, 'child_session_launch_failed');
    }
  }

  async stop(request?: { readonly reason?: string }): Promise<ChildSessionControlResult> {
    if (typeof this.client.childSessionStop !== 'function') {
      return { ok: false, code: 'child_session_not_wired', message: 'layer1.childSession.stop is not wired by this daemon' };
    }
    try {
      const result = await this.client.childSessionStop(request?.reason !== undefined ? { reason: request.reason } : {});
      this.remember(result.status);
      return result;
    } catch (error) {
      return this.mapRpcError(error, 'child_session_stop_failed');
    }
  }

  async observeState(): Promise<ChildSessionStatus | undefined> {
    if (this.cachedStatus === undefined) return undefined;
    // A launch/active/degraded status can advance asynchronously via the daemon
    // supervisor. Refresh only while there is a live transition/session, then omit
    // all idle/terminal state (zero repeated observe token cost).
    if (this.cachedStatus.phase === 'launching' || this.cachedStatus.phase === 'active' || this.cachedStatus.phase === 'degraded') {
      try {
        await this.getStatus();
      } catch {
        // Keep the last cached snapshot for this read-only observation.
      }
    }
    return Layer1ChildSessionBridge.visible(this.cachedStatus) ? this.cachedStatus : undefined;
  }
}

function requireTokenState(state: unknown): string {
  if (typeof state !== 'string' || state.length === 0) {
    throw new Error('Layer1 action driver state is not a prepared-action token');
  }
  return state;
}

/** Convert native OCR/UIA observations into zero-scenario SceneCandidate inputs for attention fusion. */
export function layer1SceneCandidates(native: NativeObserveResult, maxCandidates = 512): SceneCandidate[] {
  const candidates: SceneCandidate[] = [];
  const pushUia = (node: NativeUiaNode, path: string): void => {
    if (candidates.length >= maxCandidates) return;
    const label = node.name || node.automationId || node.className || node.controlType;
    if (!node.offscreen && node.rect.width > 0 && node.rect.height > 0 && label) {
      const runtimeKey = node.runtimeId?.length ? node.runtimeId.join('.') : path;
      candidates.push({
        id: `uia:${node.processId}:${runtimeKey}`,
        kind: `uia.${node.controlType || 'element'}`,
        label,
        box: node.rect,
        ...(node.name ? { text: node.name } : {}),
      });
    }
    node.children.forEach((child, index) => pushUia(child, `${path}.${index}`));
  };
  native.uia.forEach((node, index) => pushUia(node, `${node.processId}:${index}`));
  native.ocrWords.forEach((word) => {
    if (candidates.length >= maxCandidates || !word.text.trim()) return;
    candidates.push({
      id: `ocr:${word.text}:${Math.round((word.rect.x + word.rect.width / 2) / 16)}:${Math.round((word.rect.y + word.rect.height / 2) / 16)}`,
      kind: 'ocr.word',
      label: word.text,
      box: word.rect,
      text: word.text,
    });
  });
  return candidates;
}

export function segmentationMaskBounds(mask: NativeSegmentationMaskRle): Rect | null {
  let index = 0;
  let foreground = false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const count of mask.counts) {
    if (foreground) {
      for (let n = 0; n < count; n += 1) {
        const position = index + n;
        const x = position % mask.width;
        const y = Math.floor(position / mask.width);
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
    index += count;
    foreground = !foreground;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    x: minX + (mask.originX ?? 0),
    y: minY + (mask.originY ?? 0),
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}

/**
 * Validate one Marching Squares halo contour from native segmentation (issue #89 P2.3).
 * The wire contract is `{points: [x0,y0,x1,y1,...], areaPixels}` in screen-space physical
 * pixels. A contour needs a nonempty even-length finite point list (at least two
 * vertices) and a finite nonnegative area; anything malformed is dropped rather than
 * poisoning the rest of the halo.
 */
export function parseMaskContour(value: unknown): MaskContour | null {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as { points?: unknown; areaPixels?: unknown; svgPath?: unknown }
    : null;
  if (!record || !Array.isArray(record.points)) return null;
  const rawPoints = record.points;
  if (rawPoints.length < 4 || rawPoints.length % 2 !== 0) return null;
  const points = new Array<number>(rawPoints.length);
  for (let index = 0; index < rawPoints.length; index += 1) {
    const coordinate = rawPoints[index];
    if (typeof coordinate !== 'number' || !Number.isFinite(coordinate)) return null;
    points[index] = coordinate;
  }
  const areaPixels = record.areaPixels;
  if (typeof areaPixels !== 'number' || !Number.isFinite(areaPixels) || areaPixels < 0) return null;
  // Optional smooth SVG path is additive; keep it only when it is a sane non-empty string.
  const svgPath = typeof record.svgPath === 'string' && record.svgPath.length > 0 && record.svgPath.length <= 262_144
    ? record.svgPath
    : undefined;
  return { points, areaPixels, ...(svgPath !== undefined ? { svgPath } : {}) };
}

/** Parse a wire contour array, silently dropping entries that fail `parseMaskContour`. */
export function parseMaskContours(value: unknown): MaskContour[] {
  if (!Array.isArray(value)) return [];
  const contours: MaskContour[] = [];
  for (const entry of value) {
    const parsed = parseMaskContour(entry);
    if (parsed) contours.push(parsed);
  }
  return contours;
}

export type RgbTuple = readonly [number, number, number];

function mixRgb(from: RgbTuple, toward: RgbTuple, amount: number): [number, number, number] {
    return [
        Math.round(from[0] * (1 - amount) + toward[0] * amount),
        Math.round(from[1] * (1 - amount) + toward[1] * amount),
        Math.round(from[2] * (1 - amount) + toward[2] * amount),
    ];
}

function relativeLuminance(rgb: RgbTuple): number {
    const channel = (value: number) => {
        const linear = value / 255;
        return linear <= 0.03928 ? linear / 12.92 : ((linear + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function contrastRatio(a: RgbTuple, b: RgbTuple): number {
    const first = relativeLuminance(a);
    const second = relativeLuminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/**
 * Derive an ink surface from the measured host page rather than using a fixed floating-card
 * color. A modest neutral blend preserves paper hue/brightness while making repeated
 * annotations visually consistent; text is then chosen by WCAG contrast against that surface.
 */
/**
 * Choose the least content-covered placement around an anchor rect. Floating UI computes
 * viewport-safe geometry for the four natural anchor placements; the remaining content-overlap
 * score is spatial knowledge Floating UI deliberately does not own. Content boxes come from
 * UIA/OCR spatial objects (overlay-source objects are ignored so our own ink does not repel
 * new annotations).
 */
export async function chooseWhitespaceRect(
  anchor: Rect,
  size: { readonly width: number; readonly height: number },
  contentBoxes: readonly Rect[],
  screen: { readonly width: number; readonly height: number; readonly originX?: number; readonly originY?: number },
  gap = 8,
): Promise<Rect> {
  const reference = {
    newtypeVirtual: true,
    width: anchor.width,
    height: anchor.height,
    rect: { x: anchor.x, y: anchor.y, width: anchor.width, height: anchor.height },
  };
  const floating = {
    newtypeVirtual: true,
    width: size.width,
    height: size.height,
  };
  const platform: Platform = {
    getElementRects: () => ({
      reference: reference.rect,
      floating: { x: 0, y: 0, width: size.width, height: size.height },
    }),
    getClippingRect: () => ({
      x: screen.originX ?? 0,
      y: screen.originY ?? 0,
      width: Math.max(0, screen.width),
      height: Math.max(0, screen.height),
    }),
    getDimensions: (element) => ({
      width: typeof element?.width === 'number' ? element.width : 0,
      height: typeof element?.height === 'number' ? element.height : 0,
    }),
    isElement: (value) => Boolean(value && typeof value === 'object' && (value as { newtypeVirtual?: boolean }).newtypeVirtual),
  };
  const placements: readonly Placement[] = ['right', 'left', 'bottom', 'top'];
  const overlapArea = (rect: Rect): number => {
    let total = 0;
    for (const box of [anchor, ...contentBoxes]) {
      const w = Math.min(rect.x + rect.width, box.x + box.width) - Math.max(rect.x, box.x);
      const h = Math.min(rect.y + rect.height, box.y + box.height) - Math.max(rect.y, box.y);
      if (w > 0 && h > 0) total += w * h;
    }
    return total;
  };
  const viewportKnown = screen.width > 0 && screen.height > 0;
  const positioned = await Promise.all(placements.map(async (placement, order) => {
    const { x, y } = await computePosition(reference, floating, {
      platform,
      placement,
      middleware: viewportKnown ? [offset(gap), shift({ crossAxis: true })] : [offset(gap)],
    });
    const rect = {
      x: Math.round(x),
      y: Math.round(y),
      width: size.width,
      height: size.height,
    };
    return { rect, score: overlapArea(rect), order };
  }));
  positioned.sort((a, b) => a.score - b.score || a.order - b.order);
  return positioned[0]?.rect ?? {
    x: Math.round(anchor.x),
    y: Math.round(anchor.y),
    width: size.width,
    height: size.height,
  };
}

export interface AutoPlacementRequest {
  /** Existing explicit rect (if any) is a preference anchor, never immutable. */
  readonly preferredRect?: Rect;
  readonly anchorRect?: Rect;
  readonly size: { readonly width: number; readonly height: number };
  readonly screen?: Rect;
  readonly freeMargins?: readonly SpotlightFreeMargin[];
  readonly occupiedRects: readonly Rect[];
  readonly gap?: number;
}

export interface AutoPlacementChoice {
  readonly rect: Rect;
  readonly source: 'free-margin' | 'whitespace' | 'fallback-corner';
  readonly overlapArea: number;
}

function rectOverlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function clampAutoRect(rect: Rect, screen: Rect | undefined, padding: number): Rect {
  if (!screen) return rect;
  const x = Math.max(screen.x + padding, Math.min(rect.x, screen.x + Math.max(0, screen.width - rect.width - padding)));
  const y = Math.max(screen.y + padding, Math.min(rect.y, screen.y + Math.max(0, screen.height - rect.height - padding)));
  return { x: Math.round(x), y: Math.round(y), width: rect.width, height: rect.height };
}

/**
 * Choose a full-screen empty-space placement for opt-in newtype.paint placement="auto".
 * Free margins from computeFreeMargins come first; chooseWhitespaceRect explores the four
 * sides of the preferred anchor; four screen corners are the final bounded fallback.
 * Active overlays and occupied window/content rects all participate in the overlap score.
 */
export async function chooseAutoPlacementRect(request: AutoPlacementRequest): Promise<AutoPlacementChoice> {
  const size = { width: Math.max(1, Math.round(request.size.width)), height: Math.max(1, Math.round(request.size.height)) };
  const gap = request.gap ?? 12;
  const padding = 16;
  const occupied = request.occupiedRects.filter((rect) => rect.width > 0 && rect.height > 0);
  const anchor = request.preferredRect ?? request.anchorRect;
  let screen = request.screen && request.screen.width > 0 && request.screen.height > 0 ? request.screen : undefined;
  if (!screen) {
    const boxes = [...occupied, ...(anchor ? [anchor] : [])];
    if (boxes.length > 0) {
      const left = Math.min(...boxes.map((b) => b.x), anchor?.x ?? Infinity);
      const top = Math.min(...boxes.map((b) => b.y), anchor?.y ?? Infinity);
      const right = Math.max(...boxes.map((b) => b.x + b.width), anchor ? anchor.x + anchor.width : -Infinity);
      const bottom = Math.max(...boxes.map((b) => b.y + b.height), anchor ? anchor.y + anchor.height : -Infinity);
      screen = { x: Number.isFinite(left) ? left : 0, y: Number.isFinite(top) ? top : 0, width: Math.max(size.width, right - left), height: Math.max(size.height, bottom - top) };
    } else screen = { x: 0, y: 0, width: 1920, height: 1080 };
  }
  const obstacles = [...occupied, ...(anchor ? [anchor] : [])];
  const overlap = (rect: Rect): number => obstacles.reduce((total, box) => total + rectOverlapArea(rect, box), 0);
  const choices: AutoPlacementChoice[] = [];
  for (const margin of request.freeMargins ?? []) {
    if (margin.width < size.width + padding * 2 || margin.height < size.height) continue;
    const x = margin.side === 'left' ? margin.x + padding : margin.x + margin.width - size.width - padding;
    const y = margin.y + Math.max(padding, Math.min(margin.height - size.height, (anchor ? anchor.y + anchor.height / 2 - size.height / 2 : margin.height / 2 - size.height / 2)));
    const rect = clampAutoRect({ x: Math.round(x), y: Math.round(y), ...size }, screen, padding);
    choices.push({ rect, source: 'free-margin', overlapArea: overlap(rect) });
  }
  const anchorRect = anchor ?? { x: screen.x + screen.width / 2, y: screen.y + screen.height / 2, width: 1, height: 1 };
  const whitespace = await chooseWhitespaceRect(anchorRect, size, obstacles, { width: screen.width, height: screen.height, originX: screen.x, originY: screen.y }, gap);
  choices.push({ rect: whitespace, source: 'whitespace', overlapArea: overlap(whitespace) });
  const corners = [
    { x: screen.x + padding, y: screen.y + padding },
    { x: screen.x + screen.width - size.width - padding, y: screen.y + padding },
    { x: screen.x + padding, y: screen.y + screen.height - size.height - padding },
    { x: screen.x + screen.width - size.width - padding, y: screen.y + screen.height - size.height - padding },
  ];
  for (const corner of corners) {
    const rect = clampAutoRect({ x: corner.x, y: corner.y, ...size }, screen, padding);
    choices.push({ rect, source: 'fallback-corner', overlapArea: overlap(rect) });
  }
  const priority: Record<AutoPlacementChoice['source'], number> = { 'free-margin': 0, whitespace: 1, 'fallback-corner': 2 };
  choices.sort((a, b) => a.overlapArea - b.overlapArea || priority[a.source] - priority[b.source]);
  return choices[0]!;
}

export function adaptiveOverlayStyle(paperRgb: RgbTuple): {
    readonly backgroundRgb: [number, number, number];
    readonly textRgb: [number, number, number];
    readonly accentRgb: [number, number, number];
} {
    const paperLuminance = 0.2126 * paperRgb[0] + 0.7152 * paperRgb[1] + 0.0722 * paperRgb[2];
    const lightSurface = paperLuminance >= 140;
    const backgroundRgb = lightSurface
        ? mixRgb(paperRgb, [248, 246, 238], 0.22)
        : mixRgb(paperRgb, [22, 28, 34], 0.32);
    const darkInk: [number, number, number] = [28, 32, 36];
    const lightInk: [number, number, number] = [242, 244, 238];
    const textRgb = contrastRatio(backgroundRgb, darkInk) >= contrastRatio(backgroundRgb, lightInk) ? darkInk : lightInk;
    const accentRgb: [number, number, number] = lightSurface ? [38, 96, 164] : [118, 184, 255];
    return { backgroundRgb, textRgb, accentRgb };
}

export interface VisualBackgroundSample {
  readonly rect: Rect;
  readonly backgroundRgb: readonly [number, number, number];
  readonly marginRgb: readonly [number, number, number];
  readonly marginWhitespaceRatio: number;
  /** Optional opacity metadata; non-opaque samples are not trusted for optical blending. */
  readonly backgroundAlpha?: number;
  readonly backgroundOpacity?: number;
}

/**
 * Select the nearest centre-overlapping visual sample (within 512px) and return
 * the paper colour it measured: whitespace-margin dominant uses marginRgb, else
 * backgroundRgb. Absent samples return undefined without allocating.
 */
export function selectBackgroundSampleRgb(
  rect: Rect,
  samples: readonly VisualBackgroundSample[],
): RgbTuple | undefined {
  if (!Number.isFinite(rect?.x) || !Number.isFinite(rect?.y)
    || !Number.isFinite(rect?.width) || !Number.isFinite(rect?.height)) return undefined;
  if (!Array.isArray(samples) || samples.length === 0) return undefined;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  let best: VisualBackgroundSample | undefined;
  let bestDistance = Infinity;
  for (const sample of samples) {
    // Missing sample metadata must fail closed: skip the sample instead of
    // throwing or accepting defaulted/RGBA coordinates.
    if (!sample || typeof sample !== 'object') continue;
    const box = sample.rect;
    if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y)
      || !Number.isFinite(box.width) || !Number.isFinite(box.height)) continue;
    const ratio = sample.marginWhitespaceRatio;
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) continue;
    if (!isValidSrgbRgb(sample.backgroundRgb) || !isValidSrgbRgb(sample.marginRgb)) continue;
    let opaque = true;
    for (const key of ['backgroundAlpha', 'backgroundOpacity'] as const) {
      const alpha = sample[key];
      if (alpha !== undefined && alpha !== 1) opaque = false;
    }
    if (!opaque) continue;
    const sx = box.x + box.width / 2;
    const sy = box.y + box.height / 2;
    const distance = Math.hypot(cx - sx, cy - sy);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = sample;
    }
  }
  if (!best || bestDistance > 512) return undefined;
  return best.marginWhitespaceRatio > 0.35 ? best.marginRgb : best.backgroundRgb;
}

function roiAroundPoint(
  point: { readonly x: number; readonly y: number },
  screenWidth = 0,
  screenHeight = 0,
  size = 512,
  originX = 0,
  originY = 0,
): Rect {
  const bounded = screenWidth > 0 && screenHeight > 0;
  const width = bounded ? Math.min(size, screenWidth) : size;
  const height = bounded ? Math.min(size, screenHeight) : size;
  if (!bounded) {
    // No desktop bounds yet: still center on the point. Clamping to [0, ...] would
    // collapse every negative-origin/unknown-origin ROI onto the primary top-left.
    return {
      x: Math.round(point.x - width / 2),
      y: Math.round(point.y - height / 2),
      width,
      height,
    };
  }
  const maxX = originX + Math.max(0, screenWidth - width);
  const maxY = originY + Math.max(0, screenHeight - height);
  return {
    x: Math.max(originX, Math.min(maxX, Math.round(point.x - width / 2))),
    y: Math.max(originY, Math.min(maxY, Math.round(point.y - height / 2))),
    width,
    height,
  };
}

/** `spatialInk.activated` page event consumed by the runtime ROI prewarm (issue #96). */
export interface SpatialInkActivation {
  readonly id: string;
  /** Page-space physical coordinates (virtual-desktop origin subtracted). */
  readonly x: number;
  readonly y: number;
  readonly tsMs?: number;
}

/** Compact warmed context attached to a submitted spatial-ink anchor with zero extra RPCs. */
export interface SpatialInkRoiContext {
  readonly roi: Rect;
  readonly warmedTs: number;
  readonly candidates: readonly SceneCandidate[];
  readonly ocrWords: readonly { readonly text: string; readonly rect: Rect }[];
  readonly visualSample?: NativeVisualSample;
  readonly hostHwnd?: number;
  readonly hostBgRgb?: readonly [number, number, number];
  readonly latencyMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizedRgb(value: unknown): readonly [number, number, number] | undefined {
  // Only an opaque three-channel sRGB sample is usable. A 4th alpha channel or
  // out-of-range component must fail closed, never be clamped into an opaque
  // foreground colour that changes the optical blend decision.
  if (!isValidSrgbRgb(value)) return undefined;
  return [Math.round(value[0]), Math.round(value[1]), Math.round(value[2])];
}

/**
 * Parse one `spatialInk.activated` UI event (issue #96). The host posts the fields under
 * `data` (`{event,id,x,y,tsMs}`); top-level variants carrying the same fields on the
 * UiEvent envelope are tolerated too. Returns null for non-activations and for malformed
 * ids / non-finite coordinates. x/y stay page-space: callers convert with the virtual
 * desktop origin before building the ROI.
 */
export function spatialInkActivationFromEvent(event: UiEvent): SpatialInkActivation | null {
  if (event.action !== 'spatialInk.activated' && event.event !== 'spatialInk.activated') return null;
  const data = asRecord(event.data) ?? {};
  const top = event as unknown as Record<string, unknown>;
  const field = (key: string): unknown => (data[key] !== undefined && data[key] !== null ? data[key] : top[key]);
  const rawId = field('id');
  const id = typeof rawId === 'string'
    ? rawId
    : typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : '';
  const x = finiteNumberOrNull(field('x'));
  const y = finiteNumberOrNull(field('y'));
  if (!id || x === null || y === null) return null;
  const tsMs = finiteNumberOrNull(field('tsMs')) ?? finiteNumberOrNull(event.tsMs);
  return { id, x, y, ...(tsMs !== null ? { tsMs } : {}) };
}

/**
 * Split `spatialInk.activated` prewarm signals out of the public UI-event stream. Every
 * activation (even a malformed one) is filtered so only valid activations are returned
 * and the internal editor lifecycle never becomes model-facing context noise.
 */
export function splitSpatialInkActivationEvents(events: readonly UiEvent[]): {
  readonly activations: readonly SpatialInkActivation[];
  readonly remaining: readonly UiEvent[];
} {
  const activations: SpatialInkActivation[] = [];
  const remaining: UiEvent[] = [];
  for (const event of events) {
    if (event.action !== 'spatialInk.activated' && event.event !== 'spatialInk.activated') {
      remaining.push(event);
      continue;
    }
    const activation = spatialInkActivationFromEvent(event);
    if (activation) activations.push(activation);
  }
  return { activations, remaining };
}

/**
 * 512x512 screen-space ROI for a page-space spatial-ink anchor. The host posts x/y in
 * page space (virtual-desktop origin already subtracted), so restore the origin before
 * centering the ROI and clamp it inside the real virtual desktop.
 */
export function spatialInkRoiAroundAnchor(
  activation: Pick<SpatialInkActivation, 'x' | 'y'>,
  screenWidth = 0,
  screenHeight = 0,
  originX = 0,
  originY = 0,
): Rect {
  return roiAroundPoint(
    { x: activation.x + originX, y: activation.y + originY },
    screenWidth,
    screenHeight,
    512,
    originX,
    originY,
  );
}

/** Build the compact token-bounded ROI context attached to a spatial-ink anchor. */
export function buildSpatialInkRoiContext(
  native: NativeObserveResult,
  roi: Rect,
  startedTs: number,
  nowTs = Date.now(),
): SpatialInkRoiContext {
  const candidates = layer1SceneCandidates(native, 128).slice(0, 16);
  const ocrWords = (native.ocrWords ?? []).slice(0, 16).map((word) => ({ text: word.text, rect: word.rect }));
  const visualSample = native.visualSamples?.[0];
  const hostHwnd = finiteNumberOrNull(native.foregroundWindow?.hwnd);
  const hostBgRgb = visualSample
    ? (normalizedRgb(visualSample.backgroundRgb) ?? normalizedRgb(visualSample.marginRgb))
    : undefined;
  return {
    roi,
    warmedTs: nowTs,
    candidates,
    ocrWords,
    ...(visualSample ? { visualSample } : {}),
    ...(hostHwnd !== null ? { hostHwnd } : {}),
    ...(hostBgRgb ? { hostBgRgb } : {}),
    latencyMs: Math.max(0, Math.round(nowTs - startedTs)),
  };
}

/**
 * Enrich spatialInkPrompt anchors with ready warmed ROI contexts (issue #96). Pure and
 * synchronous: only an already-ready `contextForAnchor` result is attached, so a pending
 * warm can never delay the submit path. Anchors without a ready context are left exactly
 * as posted; host-provided hostHwnd/hostBgRgb win over the warm heuristics.
 */
export function enrichSpatialInkPromptEvent(
  event: UiEvent,
  contextForAnchor: (anchorId: string) => SpatialInkRoiContext | undefined,
): UiEvent {
  if (event.action !== 'spatialInkPrompt' && event.event !== 'spatialInkPrompt') return event;
  const data = asRecord(event.data);
  const rawAnchors = data?.anchors ?? (event as unknown as { anchors?: unknown }).anchors;
  if (!Array.isArray(rawAnchors)) return event;
  let changed = false;
  const anchors = rawAnchors.map((raw) => {
    const anchor = asRecord(raw);
    if (!anchor) return raw;
    const rawId = anchor.id;
    const id = typeof rawId === 'string'
      ? rawId
      : typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : '';
    if (!id) return raw;
    const context = contextForAnchor(id);
    if (!context) return raw;
    const next: Record<string, unknown> = { ...anchor };
    if (next.roiContext === undefined || next.roiContext === null) next.roiContext = context;
    if ((next.hostHwnd === undefined || next.hostHwnd === null) && context.hostHwnd !== undefined) {
      next.hostHwnd = context.hostHwnd;
    }
    if ((next.hostBgRgb === undefined || next.hostBgRgb === null) && context.hostBgRgb !== undefined) {
      next.hostBgRgb = context.hostBgRgb;
    }
    changed = true;
    return next;
  });
  if (!changed) return event;
  return { ...event, data: { ...(data ?? {}), anchors } };
}


/** Derives a reopen-stable semantic host key from a UIA window node.
 * A raw HWND changes every launch, while the window title normally contains the open
 * document/name. This is a heuristic fallback only: callers that know a file hash or URL
 * should still pass `anchor.hostKey`/`documentHash` explicitly.
 */
export function inferStableHostKey(
  node: Pick<NativeUiaNode, 'name' | 'automationId' | 'className' | 'controlType'>,
): string | undefined {
  const clean = (value: string | undefined): string => (value ?? '')
    .replace(/^[*\u2022\s]+/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const title = clean(node.name);
  const automationId = clean(node.automationId);
  const className = clean(node.className) || clean(node.controlType) || 'window';
  const semantic = title || automationId;
  if (!semantic) return undefined;
  return `uia-host:${className}:${semantic}`.slice(0, 240);
}

export interface Layer1RuntimeConnectorOptions {
  /**
   * Automatic reflex ink (L0 glints + cognitive blockage hints). Validation harnesses set
   * this false for deterministic pixel measurements; production leaves it enabled.
   */
  readonly reflexInk?: boolean;
  /** Live webcam gaze ingestion. Validation harnesses disable this so the cursor is the
   *  deterministic attention source; production leaves it enabled. */
  readonly gaze?: boolean;
  readonly pollMs?: number;
  /** Expensive UIA/OCR scene refresh cadence; hotkey/gaze/ASR events still use pollMs. */
  readonly scenePollMs?: number;
  /** Long-poll budget for voice/hotkey events; the daemon normally answers before pollMs. */
  readonly eventWaitMs?: number;
  readonly observe?: NativeObserveRequest;
  readonly maxCandidates?: number;
  /**
   * Automatic "cognitive blockage" hint popups. Default FALSE per issue #66: the
   * hardcoded heuristic misfires during normal reading/thinking, so the detection
   * signal is exposed passively and popups are strictly opt-in.
   */
  readonly cognitiveHints?: boolean;
}

/**
 * Owns the runtime-side connection to the OS Layer 1 daemon:
 * polls WGC/UIA/OCR/hotkey observations into attention/scene state and forwards
 * paint/act primitives over the same local IPC connection.
 */
export class Layer1RuntimeConnector {
  // Background-traffic pipe (issue #93): the daemon serves a pool of concurrent pipe
  // instances, but a single shared connection head-of-line blocks model-facing calls
  // behind the 40ms long-poll, gaze prewarm OCR and portal refreshes. When provided,
  // all background sensing traffic rides this second independent connection while
  // paint/act/windowInfo keep the fast control connection to themselves.
  private bg!: Layer1Rpc;
  /** Set when the connector was given its own background connection, which close() must own. */
  private readonly ownsBackgroundClient: boolean;
  /** Latest ground-truth virtual-desktop bounds for multi-monitor clipping (issue #106/#116). */
  private virtualDesktop: { originX: number; originY: number; width: number; height: number } | null = null;
  private monitorRefreshInFlight = false;
  private lastMonitorRefreshTs = 0;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  /** Round69: invalidates stale poll-chain completions after stop/restart. */
  private pollGeneration = 0;
  /** Round69: joined by any overlapping syncOnce call (manual or poll tick). */
  private syncInFlight: Promise<NativeObserveResult> | null = null;
  private gazeAdapter: ExternalGazeStreamAdapter | null = null;
  private gazeScreenKey: string | null = null;
  private latestVisualSamples: readonly NativeVisualSample[] = [];
  private segmentationInFlight = false;
  private lastSegmentationRefKey = '';
  private readonly recentDeicticEventTsByPhrase = new Map<string, number>();
  private speculativeWarmInFlight = false;
  private lastSpeculativeWarmKey = '';
  private lastSpeculativeWarmTs = 0;
  // Issue #96 spatial ink: ready 512x512 anchor ROI contexts keyed by host anchor id.
  // `tokens` is the per-id generation guard so a slow warm from a superseded or closed
  // activation can never overwrite the newer context.
  private readonly spatialInkRoiCache = new Map<string, SpatialInkRoiContext>();
  private readonly spatialInkWarmTokens = new Map<string, number>();
  private spatialInkWarmGeneration = 0;
  private cognitiveHintUntilTs = 0;
  private cognitiveHintRect: Rect | null = null;
  private cognitiveHintGazeSinceTs = 0;
  private cognitiveHintExpanded = false;
  private lastTraceFrameSeq: number | null = null;
  private pendingAppResponseAt: number | null = null;
  private pendingAppResponseInteractionId: string | null = null;
  private lastCaptureWidth = 0;
  private lastCaptureHeight = 0;
  private lastCaptureStreamEvents: readonly NativeCaptureStreamEvent[] = [];
  private captureStreamSummaryState: CaptureStreamSummary = emptyCaptureStreamSummary();
  private readonly stableHostKeysByHwnd = new Map<number, string>();
  // Hot windowInfo cache (issue #93): every anchored paint used to pay a synchronous
  // cross-process UIA scroll query (30-300ms) before dispatch. The 40ms observe poll
  // already returns the foreground host's full NativeWindowInfo — scroll ratios,
  // documentHash, client geometry — so cache it per hwnd and serve paint-time anchor
  // baselines from memory. 800ms freshness bounds baseline staleness: the native side
  // tracks live scroll deltas afterwards, so only paint-time anchoring needs the value.
  private readonly windowInfoHotCache = new Map<number, { info: NativeWindowInfo; tsMs: number }>();
  private readonly hostClientGeometryByHwnd = new Map<number, { x: number; y: number; width: number; height: number; tsMs: number }>();
  private lastForegroundHostKey: string | null = null;
  private previousPointerLeftDown = false;
  /** Refs #373: tracks foreground host scroll ratios to emit production scroll & scroll_hesitation signals. */
  private foregroundScrollTracker: {
    hwnd: number;
    scrollXRatio: number;
    scrollYRatio: number;
    lastScrollTsMs: number;
    hesitationReported: boolean;
  } | null = null;
  private readonly portalRefreshInFlight = new Set<string>();
  private readonly portalLastRefreshTs = new Map<string, number>();
  /** Last time a portal capture failure was warned about, keyed by portal id. */
  private readonly portalCaptureFailureWarnTs = new Map<string, number>();
  /** Round76: live-mutable copies of startup options for settings hot-apply. */
  private gazeEnabledValue: boolean;
  private reflexInkEnabledValue: boolean;
  private liveSurfaceCapture: {
    readonly id: string;
    readonly interaction: 'drag' | 'slider' | 'reorder';
    readonly offsetX: number;
    readonly offsetY: number;
    latest: PaintOp;
    lastTransientTs: number;
  } | null = null;

  constructor(
    readonly runtime: NewtypeRuntime,
    readonly client: Layer1Rpc,
    private readonly options: Layer1RuntimeConnectorOptions = {},
    backgroundClient?: Layer1Rpc,
  ) {
    this.bg = backgroundClient ?? client;
    this.ownsBackgroundClient = backgroundClient !== undefined && backgroundClient !== client;
    this.gazeEnabledValue = options.gaze !== false;
    this.reflexInkEnabledValue = options.reflexInk !== false;
  }

  /** Round76: live setting for webcam/sidecar gaze ingestion. */
  get gazeEnabled(): boolean {
    return this.gazeEnabledValue;
  }

  /** Round76: live setting for automatic L0 glints/cognitive hints. */
  get reflexInkEnabled(): boolean {
    return this.reflexInkEnabledValue;
  }

  /** Round76: apply gazeEnabled without restarting the connector. */
  setGazeEnabled(enabled: boolean): void {
    this.gazeEnabledValue = enabled !== false;
  }

  /** Round76: apply reflexInkEnabled without restarting the connector. */
  setReflexInkEnabled(enabled: boolean): void {
    this.reflexInkEnabledValue = enabled !== false;
  }

  /**
   * Latest observe capture-stream metadata, ordered viewport-first by the
   * optional frame `priority` hint (generic geometry transform, no pixels).
   */
  get latestCaptureStreamEvents(): readonly NativeCaptureStreamEvent[] {
    return this.lastCaptureStreamEvents;
  }

  /** ADR-15d: production-facing, bounded capture-stream consumption summary. */
  get captureStreamSummary(): CaptureStreamSummary {
    return this.captureStreamSummaryState;
  }

  /**
   * Refresh the real virtual-desktop rectangle from the daemon (issue #106/#116).
   * Multi-monitor layouts can place the virtual origin at negative coordinates, so
   * every ROI/paint clip must use [origin, origin + size] instead of assuming (0, 0).
   * Best-effort and asynchronous: failure falls back to the last known/capture bounds.
   */
  private refreshMonitorTopology(force = false): void {
    if (this.monitorRefreshInFlight) return;
    const now = Date.now();
    if (!force && this.virtualDesktop && now - this.lastMonitorRefreshTs < 10_000) return;
    const rpc = this.bg as Layer1Rpc & { monitors?: () => Promise<NativeMonitorTopology> };
    if (typeof rpc.monitors !== 'function') return;
    this.monitorRefreshInFlight = true;
    this.lastMonitorRefreshTs = now;
    void rpc.monitors().then((topology) => {
      const { virtualOriginX, virtualOriginY, virtualWidth, virtualHeight } = topology ?? {};
      if (
        [virtualOriginX, virtualOriginY, virtualWidth, virtualHeight].every((value) => typeof value === 'number' && Number.isFinite(value))
        && (virtualWidth as number) > 0 && (virtualHeight as number) > 0
      ) {
        this.virtualDesktop = {
          originX: virtualOriginX as number,
          originY: virtualOriginY as number,
          width: virtualWidth as number,
          height: virtualHeight as number,
        };
      }
    }).catch(() => {
      // Monitor topology is advisory; capture dimensions remain the fallback.
    }).finally(() => {
      this.monitorRefreshInFlight = false;
    });
  }

  private desktopBounds(fallbackWidth = 0, fallbackHeight = 0): { originX: number; originY: number; width: number; height: number } {
    if (this.virtualDesktop && this.virtualDesktop.width > 0 && this.virtualDesktop.height > 0) {
      return this.virtualDesktop;
    }
    return { originX: 0, originY: 0, width: fallbackWidth, height: fallbackHeight };
  }

  /** Clips a rect to the real virtual desktop, preserving negative-origin monitors. */
  private clipRectToDesktop(rect: Rect, bounds = this.desktopBounds(this.lastCaptureWidth, this.lastCaptureHeight)): Rect | null {
    if (!(bounds.width > 0) || !(bounds.height > 0)) return rect;
    const left = Math.max(bounds.originX, rect.x);
    const top = Math.max(bounds.originY, rect.y);
    const right = Math.min(bounds.originX + bounds.width, rect.x + rect.width);
    const bottom = Math.min(bounds.originY + bounds.height, rect.y + rect.height);
    if (right <= left || bottom <= top) return null;
    return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
  }

  private ingestForegroundScrollSignals(info: NativeWindowInfo | undefined, tsMs: number): void {
    if (!info || !Number.isSafeInteger(info.hwnd) || info.hwnd <= 0) return;
    if (info.scrollXRatio === undefined && info.scrollYRatio === undefined) return;
    const sx = typeof info.scrollXRatio === 'number' && Number.isFinite(info.scrollXRatio) ? info.scrollXRatio : 0;
    const sy = typeof info.scrollYRatio === 'number' && Number.isFinite(info.scrollYRatio) ? info.scrollYRatio : 0;
    const prev = this.foregroundScrollTracker;
    if (!prev || prev.hwnd !== info.hwnd) {
      this.foregroundScrollTracker = {
        hwnd: info.hwnd,
        scrollXRatio: sx,
        scrollYRatio: sy,
        lastScrollTsMs: 0,
        hesitationReported: true,
      };
      return;
    }
    const dx = sx - prev.scrollXRatio;
    const dy = sy - prev.scrollYRatio;
    if (Math.abs(dx) > 1e-6 || Math.abs(dy) > 1e-6) {
      this.foregroundScrollTracker = {
        hwnd: info.hwnd,
        scrollXRatio: sx,
        scrollYRatio: sy,
        lastScrollTsMs: tsMs,
        hesitationReported: false,
      };
      this.runtime.ingestAttentionSignal({
        kind: 'scroll',
        ts: tsMs,
        deltaX: dx,
        deltaY: dy,
      });
      return;
    }
    if (!prev.hesitationReported && prev.lastScrollTsMs > 0 && tsMs - prev.lastScrollTsMs >= 600) {
      this.foregroundScrollTracker = { ...prev, hesitationReported: true };
      this.runtime.ingestAttentionSignal({
        kind: 'scroll_hesitation',
        ts: prev.lastScrollTsMs,
        dwellMs: tsMs - prev.lastScrollTsMs,
      });
    }
  }

  private rememberHostClientGeometry(info: NativeWindowInfo | undefined): void {
    if (!info || info.clientX === undefined || info.clientY === undefined || !info.clientWidth || !info.clientHeight) return;
    this.hostClientGeometryByHwnd.delete(info.hwnd);
    this.hostClientGeometryByHwnd.set(info.hwnd, {
      x: info.clientX,
      y: info.clientY,
      width: info.clientWidth,
      height: info.clientHeight,
      tsMs: Date.now(),
    });
    while (this.hostClientGeometryByHwnd.size > 128) {
      const oldest = this.hostClientGeometryByHwnd.keys().next().value;
      if (oldest === undefined) break;
      this.hostClientGeometryByHwnd.delete(oldest);
    }
  }

  private screenRectForPaint(op: PaintOp): Rect | null {
    if (op.op !== 'upsert') return null;
    if (!op.anchor) return op.rect;
    const host = this.hostClientGeometryByHwnd.get(op.anchor.hwnd);
    if (!host) return null;
    const normalized = op.anchor.coordinateSpace === 'clientNormalized';
    const x = normalized ? op.anchor.rect.x * host.width : op.anchor.rect.x;
    const y = normalized ? op.anchor.rect.y * host.height : op.anchor.rect.y;
    const width = normalized ? op.anchor.rect.width * host.width : op.anchor.rect.width;
    const height = normalized ? op.anchor.rect.height * host.height : op.anchor.rect.height;
    return {
      x: host.x + x,
      y: host.y + y,
      width,
      height,
    };
  }

  /**
   * Keep semantic portals live without model involvement. The durable portal geometry and
   * provenance remain in Spatial LayerFS; pixel refreshes are ephemeral overlay data-plane
   * updates sourced from the WGC shared-memory ROI path.
   */
  private maybeRefreshSemanticPortals(): void {
    const now = Date.now();
    const activePortalIds = new Set<string>();
    for (const patch of this.runtime.overlay.listActive(now)) {
      if (patch.semantics?.role !== 'portal') continue;
      activePortalIds.add(patch.id);
      const refreshMs = typeof patch.semantics.parameters?.refreshMs === 'number'
        ? Math.max(100, patch.semantics.parameters.refreshMs)
        : 500;
      if (now - (this.portalLastRefreshTs.get(patch.id) ?? 0) < refreshMs) continue;
      if (this.portalRefreshInFlight.has(patch.id)) continue;
      const sourceObject = patch.semantics.sourceObjectId
        ? this.runtime.spatialObjects.get(patch.semantics.sourceObjectId)
        : undefined;
      const sourceRect = sourceObject?.box ?? patch.semantics.sourceRect;
      if (!sourceRect || sourceRect.width <= 0 || sourceRect.height <= 0) continue;
      // ADR-4b: attribute the ROI refresh to the real source window when known;
      // otherwise omit sourceHwnd rather than guessing a host.
      const sourceHwnd = validSourceHwnd(sourceObject?.hwnd) ?? validSourceHwnd(patch.anchor?.hwnd);
      // Re-insert so Map insertion order is refresh recency (LRU eviction order).
      this.portalLastRefreshTs.delete(patch.id);
      this.portalLastRefreshTs.set(patch.id, now);
      this.portalRefreshInFlight.add(patch.id);
      const capture = sourceHwnd === undefined
        ? this.bg.captureRoi(sourceRect)
        : this.bg.captureRoi(sourceRect, sourceHwnd);
      void capture.then(async (shared) => {
        if (shared.format !== 'bgra8') return;
        let metadataSourceHwnd: number | undefined;
        const view = await openValidatedWindowsSharedMemory(shared, 'bgra8', 'capture-roi');
        try {
          metadataSourceHwnd = sourceHwndFromMetadata(view.metadata?.sourceHwnd);
        } finally {
          view.close();
        }
        const current = this.runtime.overlay.get(patch.id);
        if (!current || current.semantics?.role !== 'portal') return;
        // ADR-15d: the producer's sourceHwnd is authoritative host attribution.
        // Fill a missing sourceHostKey (so releaseClosedWindow can evict this portal)
        // and bind an explicit stable source host key to the actual source window.
        const sourceHostKey = current.semantics.sourceHostKey
          ?? (metadataSourceHwnd !== undefined ? `hwnd:${metadataSourceHwnd}` : undefined);
        if (sourceHostKey !== undefined && metadataSourceHwnd !== undefined) {
          this.runtime.noteSpatialHostHwnd(sourceHostKey, metadataSourceHwnd);
        }
        const refreshed: PaintOp = {
          ...current,
          ...(sourceHostKey !== undefined && current.semantics.sourceHostKey !== sourceHostKey
            ? { semantics: { ...current.semantics, sourceHostKey } }
            : {}),
          image: {
            name: shared.name,
            sizeBytes: shared.sizeBytes,
            headerBytes: shared.headerBytes,
            width: shared.width,
            height: shared.height,
            originX: shared.originX,
            originY: shared.originY,
            format: 'bgra8',
            frameSeq: shared.frameSeq,
          },
        };
        // Refreshing pixels must not create a new spatial commit/history entry.
        this.runtime.overlay.apply(refreshed, now);
        void this.client.paint(refreshed).catch(() => {});
      }).catch((error: unknown) => {
        // Portal refresh is best-effort; source content may be occluded or temporarily unavailable.
        // ADR-7: surface the failure at a bounded rate instead of silently swallowing it.
        this.warnPortalCaptureFailure(patch.id, error);
      }).finally(() => {
        this.portalRefreshInFlight.delete(patch.id);
      });
    }
    // ADR-12: refresh timestamps are a bounded cache of the currently active
    // portals (removed portal ids used to accumulate forever). Prune ids that
    // disappeared, then enforce the hard cap by dropping the oldest entries.
    for (const id of [...this.portalLastRefreshTs.keys()]) {
      if (!activePortalIds.has(id)) this.portalLastRefreshTs.delete(id);
    }
    while (this.portalLastRefreshTs.size > PORTAL_REFRESH_STATE_MAX) {
      const oldest = this.portalLastRefreshTs.keys().next().value;
      if (oldest === undefined) break;
      this.portalLastRefreshTs.delete(oldest);
    }
  }

  /**
   * ADR-7 per-portal failure throttle. A 100ms portal retry cadence would otherwise emit
   * hundreds of identical warnings per minute; warn once per portal per window and prune
   * entries that aged out so the bookkeeping stays bounded.
   */
  private warnPortalCaptureFailure(portalId: string, error: unknown): void {
    const now = Date.now();
    const lastWarnedTs = this.portalCaptureFailureWarnTs.get(portalId);
    if (lastWarnedTs !== undefined && now - lastWarnedTs < PORTAL_CAPTURE_FAILURE_WARN_INTERVAL_MS) return;
    for (const [id, ts] of this.portalCaptureFailureWarnTs) {
      if (now - ts >= PORTAL_CAPTURE_FAILURE_WARN_INTERVAL_MS) this.portalCaptureFailureWarnTs.delete(id);
    }
    while (this.portalCaptureFailureWarnTs.size >= 128) {
      const oldest = this.portalCaptureFailureWarnTs.keys().next().value;
      if (oldest === undefined) break;
      this.portalCaptureFailureWarnTs.delete(oldest);
    }
    this.portalCaptureFailureWarnTs.set(portalId, now);
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.warn(`[layer1-client] semantic portal capture failed (${portalId}): ${detail}`);
  }

  private ingestTextSelection(native: NativeObserveResult, candidates: readonly SceneCandidate[]): void {
    const selection = native.textSelection?.text.trim();
    if (!selection) return;
    // Issue #75 upgrade B: when the daemon supplies UIA text-range bounding
    // rectangles, anchor directly at their union — the OCR fuzzy-match below is
    // only a fallback for providers that report no geometry.
    const rects = native.textSelection?.rects;
    if (rects && rects.length > 0) {
      const left = Math.min(...rects.map(([x]) => x));
      const top = Math.min(...rects.map(([, y]) => y));
      const right = Math.max(...rects.map(([x, , w]) => x + w));
      const bottom = Math.max(...rects.map(([, y, , h]) => y + h));
      this.runtime.attention.ingest({
        kind: 'selection',
        x: (left + right) / 2,
        y: (top + bottom) / 2,
        ts: native.textSelection?.tsMs ?? native.tsMs,
      });
      return;
    }
    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
    const needle = normalize(selection);
    if (!needle) return;
    const matches = candidates.filter((candidate) => {
      const text = normalize(candidate.text ?? candidate.label);
      return text.length >= 2 && (needle.includes(text) || text.includes(needle));
    });
    if (matches.length === 0) return;
    const left = Math.min(...matches.map((candidate) => candidate.box.x));
    const top = Math.min(...matches.map((candidate) => candidate.box.y));
    const right = Math.max(...matches.map((candidate) => candidate.box.x + candidate.box.width));
    const bottom = Math.max(...matches.map((candidate) => candidate.box.y + candidate.box.height));
    this.runtime.attention.ingest({
      kind: 'selection',
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      ts: native.textSelection?.tsMs ?? native.tsMs,
    });
  }

  /**
   * Deterministic direct manipulation for live surfaces. Movement updates only the
   * ephemeral visual overlay; the final release commits one durable spatial mutation.
   * This avoids flooding Spatial LayerFS with every pointer sample while staying local
   * and model-free on the <30ms micro-op path.
   */
  private maybeDriveLiveSurfacePointer(pointer: NativePointerSample | undefined): void {
    const leftDown = pointer?.leftDown === true;
    const justPressed = leftDown && !this.previousPointerLeftDown;
    this.previousPointerLeftDown = leftDown;
    if (!pointer) return;

    if (!leftDown) {
      const capture = this.liveSurfaceCapture;
      this.liveSurfaceCapture = null;
      if (capture) {
        // One durable commit at release; transient pointer frames never enter history.
        void this.paint(capture.latest).catch(() => {});
      }
      return;
    }

    if (!this.liveSurfaceCapture && justPressed) {
      const candidates = this.runtime.overlay.listActive(pointer.tsMs)
        .filter((entry) => entry.semantics?.role === 'live_surface')
        .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0));
      for (const entry of candidates) {
        const rect = this.screenRectForPaint(entry);
        if (!rect) continue;
        const inside = pointer.x >= rect.x && pointer.x <= rect.x + rect.width
          && pointer.y >= rect.y && pointer.y <= rect.y + rect.height;
        if (!inside) continue;
        const interaction = entry.semantics?.interaction ?? 'drag';
        if (interaction !== 'drag' && interaction !== 'slider' && interaction !== 'reorder') continue;
        this.liveSurfaceCapture = {
          id: entry.id,
          interaction,
          offsetX: pointer.x - rect.x,
          offsetY: pointer.y - rect.y,
          latest: entry,
          lastTransientTs: 0,
        };
        break;
      }
    }

    const capture = this.liveSurfaceCapture;
    if (!capture) return;
    const current = this.runtime.overlay.get(capture.id);
    if (!current) {
      this.liveSurfaceCapture = null;
      return;
    }
    let next: PaintOp = current;
    const screenRect = this.screenRectForPaint(current);
    if (capture.interaction === 'slider' && screenRect && screenRect.width > 0) {
      const existing = current.semantics?.parameters ?? {};
      const min = typeof existing.min === 'number' ? existing.min : 0;
      const max = typeof existing.max === 'number' ? existing.max : 1;
      if (!(max > min)) return;
      const ratio = Math.max(0, Math.min(1, (pointer.x - screenRect.x) / screenRect.width));
      const value = min + (max - min) * ratio;
      next = {
        ...current,
        semantics: {
          ...(current.semantics ?? { role: 'live_surface' }),
          interaction: 'slider',
          parameters: { ...existing, min, max, value },
        },
      };
    } else if (capture.interaction === 'drag' || capture.interaction === 'reorder') {
      const targetX = pointer.x - capture.offsetX;
      const targetY = pointer.y - capture.offsetY;
      if (!screenRect) return;
      const dx = targetX - screenRect.x;
      const dy = targetY - screenRect.y;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      const rect = {
        x: current.rect.x + dx,
        y: current.rect.y + dy,
        width: current.rect.width,
        height: current.rect.height,
      };
      let anchor = current.anchor;
      if (anchor) {
        const host = this.hostClientGeometryByHwnd.get(anchor.hwnd);
        if (host) {
          const anchorDx = anchor.coordinateSpace === 'clientNormalized' && host.width > 0 ? dx / host.width : dx;
          const anchorDy = anchor.coordinateSpace === 'clientNormalized' && host.height > 0 ? dy / host.height : dy;
          anchor = {
            ...anchor,
            rect: {
              x: anchor.rect.x + anchorDx,
              y: anchor.rect.y + anchorDy,
              width: anchor.rect.width,
              height: anchor.rect.height,
            },
          };
        }
      }
      next = {
        ...current,
        rect,
        ...(anchor ? { anchor } : {}),
      };
    }
    if (next === current) return;
    capture.latest = next;
    // 64ms transient visual updates are enough for direct manipulation and keep the
    // control plane tiny; release commits the final state through the normal paint path.
    if (pointer.tsMs - capture.lastTransientTs >= 64) {
      capture.lastTransientTs = pointer.tsMs;
      this.runtime.overlay.apply(next, pointer.tsMs);
      void this.client.paint(next).catch(() => {});
    }
  }

  /** Round69: keep per-hwnd advisory maps bounded from every insertion path. */
  private rememberStableHostKey(hwnd: number, hostKey: string): void {
    this.stableHostKeysByHwnd.delete(hwnd);
    this.stableHostKeysByHwnd.set(hwnd, hostKey);
    while (this.stableHostKeysByHwnd.size > STABLE_HOST_KEYS_MAX) {
      const oldest = this.stableHostKeysByHwnd.keys().next().value;
      if (oldest === undefined) break;
      this.stableHostKeysByHwnd.delete(oldest);
    }
  }

  private rememberWindowInfoHot(hwnd: number, info: NativeWindowInfo): void {
    this.windowInfoHotCache.delete(hwnd);
    this.windowInfoHotCache.set(hwnd, { info, tsMs: Date.now() });
    while (this.windowInfoHotCache.size > WINDOW_INFO_HOT_CACHE_MAX) {
      const oldest = this.windowInfoHotCache.keys().next().value;
      if (oldest === undefined) break;
      this.windowInfoHotCache.delete(oldest);
    }
  }

  private rememberStableHostKeys(native: NativeObserveResult): void {
    const windowNodes: NativeUiaNode[] = [];
    const fallbackNodes: NativeUiaNode[] = [];
    const visit = (node: NativeUiaNode): void => {
      if (node.nativeWindowHandle) {
        fallbackNodes.push(node);
        if (node.controlType.toLowerCase() === 'window') windowNodes.push(node);
      }
      node.children.forEach(visit);
    };
    native.uia.forEach(visit);
    for (const node of [...windowNodes, ...fallbackNodes]) {
      const hwnd = node.nativeWindowHandle;
      if (!hwnd) continue;
      const key = inferStableHostKey(node);
      if (!key) continue;
      this.rememberStableHostKey(hwnd, key);
    }
  }

  private async withStableHostIdentity(op: PaintOp): Promise<PaintOp> {
    if ((op.op !== 'upsert' && op.op !== 'begin') || !op.anchor) return op;
    let info: NativeWindowInfo | undefined;
    const hot = this.windowInfoHotCache.get(op.anchor.hwnd);
    if (hot && Date.now() - hot.tsMs <= 800) {
      // 0ms memory hit (issue #93): skips the synchronous cross-process UIA query that
      // used to add 30-300ms to every single anchored paint call.
      info = hot.info;
    } else {
      try {
        // windowInfo intentionally includes the host's current UIA scroll position. Capture it
        // once at paint time as the anchor baseline; afterwards the native overlay subtracts
        // live scroll movement without any model/context refreshes.
        info = await this.client.windowInfo(op.anchor.hwnd);
        this.rememberHostClientGeometry(info);
        this.rememberWindowInfoHot(op.anchor.hwnd, info);
      } catch {
        info = undefined;
      }
    }

    // Stateful spatial edits mutate the screen-space overlay rect but intentionally keep
    // the semantic host anchor stable. Translate that explicit local mutation back into
    // anchor coordinates; otherwise the next WinEvent/scroll refresh would snap the object
    // back to its pre-edit position. Only infer the mutation when the caller did not also
    // edit the anchor rect itself.
    let anchorRect = op.anchor.rect;
    const patchId = op.op === 'upsert' ? op.id : op.streamId;
    const previous = this.runtime.overlay.get(patchId);
    if (previous?.op === 'upsert' && previous.anchor?.hwnd === op.anchor.hwnd) {
      const sameAnchorRect = previous.anchor.rect.x === op.anchor.rect.x
        && previous.anchor.rect.y === op.anchor.rect.y
        && previous.anchor.rect.width === op.anchor.rect.width
        && previous.anchor.rect.height === op.anchor.rect.height;
      if (sameAnchorRect) {
        const dx = op.rect.x - previous.rect.x;
        const dy = op.rect.y - previous.rect.y;
        const dw = op.rect.width - previous.rect.width;
        const dh = op.rect.height - previous.rect.height;
        if (dx !== 0 || dy !== 0 || dw !== 0 || dh !== 0) {
          if ((op.anchor.coordinateSpace ?? 'clientPixels') === 'clientNormalized') {
            const clientWidth = info?.clientWidth ?? 0;
            const clientHeight = info?.clientHeight ?? 0;
            if (clientWidth > 0 && clientHeight > 0) {
              anchorRect = {
                x: anchorRect.x + dx / clientWidth,
                y: anchorRect.y + dy / clientHeight,
                width: anchorRect.width + dw / clientWidth,
                height: anchorRect.height + dh / clientHeight,
              };
            }
          } else {
            anchorRect = {
              x: anchorRect.x + dx,
              y: anchorRect.y + dy,
              width: anchorRect.width + dw,
              height: anchorRect.height + dh,
            };
          }
        }
      }
    }

    const documentHash = op.anchor.documentHash ?? info?.documentHash;
    let hostKey = op.anchor.hostKey;
    if (!hostKey && !documentHash) {
      hostKey = this.stableHostKeysByHwnd.get(op.anchor.hwnd);
      if (!hostKey && info) {
        hostKey = inferStableHostKey({
          name: info.title,
          automationId: '',
          className: info.className,
          controlType: 'Window',
        });
      }
      if (hostKey) this.rememberStableHostKey(op.anchor.hwnd, hostKey);
    }

    const scrollXRatio = op.anchor.scrollXRatio ?? info?.scrollXRatio;
    const scrollYRatio = op.anchor.scrollYRatio ?? info?.scrollYRatio;
    const anchorChanged = (hostKey && hostKey !== op.anchor.hostKey)
      || scrollXRatio !== op.anchor.scrollXRatio
      || scrollYRatio !== op.anchor.scrollYRatio
      || documentHash !== op.anchor.documentHash
      || anchorRect !== op.anchor.rect;
    if (!anchorChanged) return op;
    return {
      ...op,
      anchor: {
        ...op.anchor,
        rect: anchorRect,
        ...(hostKey ? { hostKey } : {}),
        ...(documentHash ? { documentHash } : {}),
        ...(scrollXRatio !== undefined ? { scrollXRatio } : {}),
        ...(scrollYRatio !== undefined ? { scrollYRatio } : {}),
      },
    };
  }

  adaptPaintOp(op: PaintOp): PaintOp {
    if ((op.op !== 'upsert' && op.op !== 'begin') || op.style) return op;
    const paper = selectBackgroundSampleRgb(op.rect, this.latestVisualSamples);
    if (paper === undefined) return op;
    return {
      ...op,
      style: adaptiveOverlayStyle(paper),
    };
  }

  async paintNativeOnly(op: PaintOp): Promise<void> {
    const dispatchStart = performance.now();
    const interactionId = this.runtime.traces.currentInteractionId();
    await this.client.paint(normalizePaintLocaleMetadata(op));
    this.runtime.traces.recordDispatch(performance.now() - dispatchStart, undefined, interactionId);
    this.pendingAppResponseAt = performance.now();
    this.pendingAppResponseInteractionId = interactionId ?? null;
  }

  async preparePaintOp(op: PaintOp): Promise<PaintOp> {
    const stable = await this.withStableHostIdentity(this.adaptPaintOp(op));
    const localized = normalizePaintLocaleMetadata(stable);
    const opticalContext = this.opticalPaintContext(localized);
    const optical = normalizePaintOpticalMetadata(localized, opticalContext);
    // #374: autoFit inline_mask_text live replacements use the same adaptive
    // typesetting + OKLab/OKLCH contrast plan as the web-mv3 localDo overlay.
    const typeset = adaptInlineMaskTextPaintOp(optical, opticalContext?.backgroundRgb);
    return normalizePaintBackgroundMetadata(typeset, this.paintBackgroundContext(typeset));
  }

  /** Observation-context background only when the payload itself did not supply one. */
  private opticalPaintContext(op: PaintOp): PaintOpticalContext | undefined {
    if (op.op !== 'upsert' && op.op !== 'begin') return undefined;
    if (op.style?.backgroundRgb !== undefined && op.style.backgroundRgb !== null) return undefined;
    const backgroundRgb = selectBackgroundSampleRgb(op.rect, this.latestVisualSamples);
    return backgroundRgb === undefined ? undefined : { backgroundRgb };
  }

  /**
   * #237/#264: derive degraded/backgroundJob hint context from the runtime's
   * still-running background jobs. Fast path: no outstanding job -> hasOutstanding()
   * is a Map-size check and this returns undefined without allocating a snapshot.
   */
  private paintBackgroundContext(op: PaintOp): PaintBackgroundContext | undefined {
    if (op.op !== 'upsert' && op.op !== 'begin' && op.op !== 'delta' && op.op !== 'ready') return undefined;
    const tracker = this.runtime.backgroundJobs;
    if (!tracker.hasOutstanding()) return undefined;
    const jobs = tracker.snapshot();
    let running: BackgroundJobSnapshot | undefined;
    for (const job of jobs) {
      if (job.status !== 'running') continue;
      if (running === undefined || job.elapsedMs > running.elapsedMs) running = job;
    }
    if (running === undefined) return undefined;
    const etaMs = running.progress.etaMs;
    return {
      elapsedMs: running.elapsedMs,
      softDegradeMs: this.runtime.slaGuard.softDegradeMs,
      backgroundJob: true,
      ...(running.label !== undefined ? { label: running.label } : {}),
      ...(typeof etaMs === 'number' ? { etaMs } : {}),
    };
  }

  async paint(op: PaintOp) {
    const adapted = await this.preparePaintOp(op);
    const active = this.runtime.paint(adapted);
    await this.paintNativeOnly(adapted);
    return active;
  }

  async act(op: ActionOp, withPreview = false): Promise<void> {
    const dispatchStart = performance.now();
    const interactionId = this.runtime.traces.currentInteractionId();
    try {
      await this.runtime.act(createLayer1Action(op, this.client), withPreview);
    } catch (error) {
      if (error instanceof Error && error.message.includes('input.nack')) {
        this.runtime.ingestInputNacks([{
          seq: Date.now(),
          tsMs: Date.now(),
          kind: 'target_invalid',
          reason: error.message,
        }]);
      }
      throw error;
    }
    this.runtime.traces.recordDispatch(performance.now() - dispatchStart, undefined, interactionId);
    this.pendingAppResponseAt = performance.now();
    this.pendingAppResponseInteractionId = interactionId ?? null;
  }

  /**
   * Single-flight guard: concurrent syncOnce calls join the in-flight observation
   * instead of issuing overlapping Layer1 observes. Sequential callers are unchanged.
   */
  syncOnce(includeScene = true): Promise<NativeObserveResult> {
    if (this.syncInFlight !== null) return this.syncInFlight;
    const run = this.syncOnceImpl(includeScene);
    this.syncInFlight = run;
    const clear = (): void => {
      if (this.syncInFlight === run) this.syncInFlight = null;
    };
    void run.then(clear, clear);
    return run;
  }

  private async syncOnceImpl(includeScene = true): Promise<NativeObserveResult> {
    const captureStart = performance.now();
    // Keep the virtual-desktop origin fresh (display topology can change at runtime).
    this.refreshMonitorTopology();
    const native = await this.bg.observe({
      includeUia: includeScene,
      includeOcr: includeScene,
      includeCaptureMeta: true,
      uiaDepth: 4,
      maxUiaNodes: 512,
      visualSamples: this.visualSampleRequests(),
      waitEventsMs: this.options.eventWaitMs ?? 40,
      ...this.options.observe,
    });
    const captureMs = performance.now() - captureStart;
    this.rememberStableHostKeys(native);
    this.rememberHostClientGeometry(native.foregroundWindow);
    if (native.foregroundWindow) {
      this.rememberWindowInfoHot(native.foregroundWindow.hwnd, native.foregroundWindow);
    }
    this.maybeAutoMountSpatialHost(native);
    // #342/#156: foreground WindowInfo drives the runtime HwndLifecycleBus's
    // focus/move/tab-switch edges; close/focus-lost activity still arrives below.
    this.runtime.ingestForegroundWindow(native.foregroundWindow, native.tsMs);
    this.runtime.ingestTsfHostStatus(native.tsfHost);
    // #374 follow-up: optional T0 classification snapshot drives node.peel textureTile derivation.
    this.runtime.ingestTileFieldStats(native.tileFieldStats);
    this.ingestForegroundScrollSignals(native.foregroundWindow, native.tsMs);
    if (native.capture) {
      if (
        this.pendingAppResponseAt !== null &&
        this.lastTraceFrameSeq !== null &&
        native.capture.frameSeq !== this.lastTraceFrameSeq
      ) {
        this.runtime.traces.recordAppResponse(
          performance.now() - this.pendingAppResponseAt,
          undefined,
          this.pendingAppResponseInteractionId ?? undefined,
        );
        this.pendingAppResponseAt = null;
        this.pendingAppResponseInteractionId = null;
      }
      this.lastCaptureWidth = native.capture.width;
      this.lastCaptureHeight = native.capture.height;
      this.runtime.traces.beginCapture(
        native.capture.frameSeq,
        native.capture.timestampQpcUs / 1_000,
        captureMs,
        native.tsMs,
        qpcStageSpansFromObserveResult(native),
      );
      this.lastTraceFrameSeq = native.capture.frameSeq;
    }
    const captureStreamEvents = native.streamEvents?.length
      ? orderCaptureStreamEventsByPriority(native.streamEvents)
      : [];
    this.lastCaptureStreamEvents = captureStreamEvents;
    if (captureStreamEvents.length > 0) {
      const counts = this.captureStreamSummaryState.kindCounts;
      const nextCounts = { frame: counts.frame, diff: counts.diff, padding: counts.padding };
      let lastSeq = this.captureStreamSummaryState.lastSeq;
      for (const event of captureStreamEvents) {
        const seq = captureStreamEventFrameSeq(event);
        if (Number.isFinite(seq) && seq > lastSeq) lastSeq = seq;
        if ('frame' in event) nextCounts.frame += 1;
        else if ('diff' in event) nextCounts.diff += 1;
        else nextCounts.padding += 1;
      }
      this.captureStreamSummaryState = { lastSeq, kindCounts: nextCounts };
    }
    if (native.uiEvents?.length) {
      // Issue #96: filter spatialInk.activated lifecycle signals out of the model-facing
      // stream (they only warm ROI context) and enrich spatialInkPrompt anchors
      // synchronously from whichever warm contexts are already ready.
      const uiEvents = this.consumeSpatialInkUiEvents(native.uiEvents);
      if (uiEvents.length > 0) this.runtime.ingestUiEvents(uiEvents);
    }
    if (native.inputNacks?.length) {
      this.runtime.ingestInputNacks(native.inputNacks);
      // Preemption semantics are strictly split (issue #70): physical mouse motion and
      // wheel exist ONLY to abort input automation (newtype.act / SendInput) — they must
      // never cancel passive visual streaming, or a user scrolling the PDF while a
      // diagram streams in would kill the render mid-flight. Even button presses must
      // not cancel: clicking a quiz option is exactly how the user engages with streamed
      // interactive content. Only an explicit Escape shows the intent to dismiss.
      const explicitDismiss = native.inputNacks.some((event) => event.kind === 'esc');
      if (explicitDismiss) {
        for (const streamId of this.runtime.overlay.activeStreams()) {
          const cancel: PaintOp = { op: 'cancelled', streamId };
          this.runtime.paint(cancel);
          void this.client.paint(cancel).catch(() => {});
        }
      }
    }
    if (native.externalWindowActivity?.length) {
      this.runtime.ingestExternalWindowActivity(native.externalWindowActivity);
    }
    this.runtime.ingestObserveDiff(
      native.uiaDiff !== undefined || native.diffSupported !== undefined
        || native.diffFallback !== undefined || native.diffOccupation !== undefined
        ? {
            ...(native.uiaDiff !== undefined ? { uiaDiff: native.uiaDiff } : {}),
            ...(native.diffSupported !== undefined ? { diffSupported: native.diffSupported } : {}),
            ...(native.diffFallback !== undefined ? { diffFallback: native.diffFallback } : {}),
            ...(typeof native.diffOccupation === 'number' ? { diffOccupation: native.diffOccupation } : {}),
          }
        : undefined,
    );
    if (native.pointer) {
      this.runtime.attention.ingest({
        kind: 'pointer',
        x: native.pointer.x,
        y: native.pointer.y,
        ts: native.pointer.tsMs,
      });
    }
    this.maybeDriveLiveSurfacePointer(native.pointer);
    this.ingestTextSelection(native, layer1SceneCandidates(native, this.options.maxCandidates ?? 512));
    for (const event of native.hotkeyEvents) {
      this.runtime.attention.ingest({ kind: 'hotkey', key: event.key, pressed: event.pressed, ts: event.tsMs });
    }
    this.ingestGazeSamples(native);
    this.maybeWarmSpeculativeContext(native.capture?.width ?? 0, native.capture?.height ?? 0);
    this.maybePaintCognitiveHint();
    this.maybeRefreshSemanticPortals();
    this.latestVisualSamples = native.visualSamples ?? [];
    this.runtime.ingestVisualSamples(this.latestVisualSamples);
    this.runtime.ingestVoiceEvents(native.asrWordEvents.map((event) => ({
      text: event.text,
      kind: event.kind ?? 'deictic',
      startMs: event.startMs,
      endMs: event.endMs,
      isFinal: event.isFinal,
      ...(event.emittedTsMs !== undefined ? { emittedTsMs: event.emittedTsMs } : {}),
      ...(event.endToEmitMs !== undefined ? { endToEmitMs: event.endToEmitMs } : {}),
      ...(event.vadEndToEmitMs !== undefined ? { vadEndToEmitMs: event.vadEndToEmitMs } : {}),
    })));
    for (const event of native.asrWordEvents) {
      if ((event.kind ?? 'deictic') === 'deictic') {
        const phraseKey = event.text.trim().toLowerCase();
        // Streaming recognizers may revise token onset slightly before the endpoint; those
        // duplicates land within a few hundred ms of each other and must collapse into one
        // trigger. A wider window would wrongly merge legitimate repetitions — "把这个移到
        // 这里…这里也要" has two real bindings a second apart, and issue #66 requires the
        // full-utterance time-window disambiguation to bind each one separately.
        if (this.shouldTriggerDeicticPhrase(phraseKey, event.startMs)) {
          this.runtime.attention.ingest({ kind: 'utterance', phrase: event.text, spokenTs: event.startMs });
          this.maybeSegmentDeicticReference(event);
        }
      } else if (event.isFinal) {
        // L0 listening feedback for ordinary voice commands: a brief focus glint confirms
        // the trigger locally within one frame, long before any model round trip.
        const focus = this.runtime.attention.resolveFocus(event.endMs);
        const point = focus.resolvedCandidate
          ? {
            x: focus.resolvedCandidate.box.x + focus.resolvedCandidate.box.width / 2,
            y: focus.resolvedCandidate.box.y + focus.resolvedCandidate.box.height / 2,
          }
          : focus.gaze ?? focus.pointer;
        if (point && this.reflexInkEnabledValue) this.paintL0Glint('l0:voice-trigger', point, 420, event.endMs);
      }
    }
    if (includeScene) {
      this.runtime.ingestSceneCandidates(
        layer1SceneCandidates(native, this.options.maxCandidates ?? 512),
        native.foregroundWindow?.hwnd,
      );
    }
    return native;
  }

  private paintL0Glint(id: string, point: { readonly x: number; readonly y: number }, ttlMs = 600, nowTs = Date.now()): void {
    const op: PaintOp = {
      op: 'upsert',
      id,
      rect: {
        x: Math.round(point.x - 56),
        y: Math.round(point.y - 32),
        width: 112,
        height: 64,
      },
      kind: 'glint',
      content: '',
      ttlMs,
      zIndex: 10_000,
    };
    try {
      this.runtime.paint(op, nowTs);
      void this.client.paint(op).catch(() => {});
    } catch {
      // L0 reflection is best-effort and must never block the control path.
    }
  }

  /**
   * Bounded, event-time deictic duplicate tracker. The 400ms window is unchanged;
   * entries beyond the 5s TTL are useless for suppression and are pruned, and a
   * hard 32-phrase LRU cap keeps long sessions bounded even under novel phrases.
   */
  private shouldTriggerDeicticPhrase(phraseKey: string, startMs: number): boolean {
    const state = this.recentDeicticEventTsByPhrase;
    for (const [key, priorTs] of state) {
      if (Math.abs(startMs - priorTs) > RECENT_DEICTIC_TTL_MS) state.delete(key);
    }
    const previousTs = state.get(phraseKey);
    // Refresh recency even for duplicates that are suppressed: the most recent
    // phrases are the only ones that can still suppress a trigger in this window.
    state.delete(phraseKey);
    state.set(phraseKey, startMs);
    while (state.size > RECENT_DEICTIC_PHRASE_MAX) {
      const oldest = state.keys().next().value;
      if (oldest === undefined) break;
      state.delete(oldest);
    }
    return previousTs === undefined || Math.abs(startMs - previousTs) > RECENT_DEICTIC_DEDUP_WINDOW_MS;
  }

  private maybeSegmentDeicticReference(event: NativeAsrWordEvent): void {
    // No hardcoded deictic wordlist gate (issue #67 P1): "左上角那个按钮" or "把这行删掉"
    // are spatial references the regex never matched. Every deictic-classified utterance
    // reaches binding; the attention engine's fixation-window scoring decides whether a
    // confident target exists, and the upper LLM resolves the final semantics.
    if (this.segmentationInFlight) return;
    const ref = this.runtime.attention.latestDeicticRef();
    if (!ref) return;
    const key = `${ref.phrase}:${ref.spokenTs}`;
    if (key === this.lastSegmentationRefKey) return;
    this.lastSegmentationRefKey = key;
    this.segmentationInFlight = true;
    // L0: local Rust glint is dispatched before any segmentation/model work. The native
    // overlay thread owns first-frame rasterization; no LLM or cloud wait is in this path.
    this.paintL0Glint('l0:deictic-focus', ref.targetPoint, 600, event.endMs);
    const deicticBounds = this.desktopBounds(this.lastCaptureWidth, this.lastCaptureHeight);
    const roi = roiAroundPoint(ref.targetPoint, deicticBounds.width, deicticBounds.height, 512, deicticBounds.originX, deicticBounds.originY);
    const insertBox = (box: Rect | undefined): void => {
      if (!box) return;
      this.runtime.spatialObjects.updateFromCandidates([{
        id: `sam:${Math.round(ref.targetPoint.x)}:${Math.round(ref.targetPoint.y)}`,
        kind: 'segmentation.object',
        label: `segmented object at ${Math.round(ref.targetPoint.x)},${Math.round(ref.targetPoint.y)}`,
        box,
      }], event.endMs);
    };
    // Heavy perception RPCs ride the background connection (issue #93/#94/#106/#112)
    // so a 100-500ms encoder/decoder pass never head-of-line blocks paint/act.
    const runLegacy = async (): Promise<void> => {
      try {
        // Deictic SAM has no certain source window here, so sourceHwnd stays omitted.
        const result = await this.bg.segmentPointShared(ref.targetPoint.x, ref.targetPoint.y, undefined, roi);
        const shared = await openValidatedWindowsSharedMemory(result.shared, 'mask8', 'mask8');
        try {
          insertBox(result.bounds ?? mask8BoundsFromSharedPayload(shared));
          // Persist only the compact RLE artifact; the image/mask data plane itself remains
          // zero-copy shared memory rather than Base64-in-JSON transport.
          this.runtime.putSpatialHistoryBlob('segmentation.mask', {
            ...mask8RleFromSharedPayload(shared),
            predictedIou: result.predictedIou,
            foregroundPixels: result.foregroundPixels,
          });
          this.persistSegmentationContours(result.contours, {
            predictedIou: result.predictedIou,
            foregroundPixels: result.foregroundPixels,
            ...(result.bounds ? { bounds: result.bounds } : {}),
            roi,
          });
        } finally {
          shared.close();
        }
      } catch {
        const mask = await this.bg.segmentPoint(ref.targetPoint.x, ref.targetPoint.y, undefined, roi);
        insertBox(segmentationMaskBounds(mask) ?? undefined);
        // Contours ride the mask result for backwards compatibility; keep the mask blob
        // RLE-only and persist the validated vector halo as its own compact blob.
        const { contours = [], ...maskWithoutContours } = mask;
        this.runtime.putSpatialHistoryBlob('segmentation.mask', maskWithoutContours);
        this.persistSegmentationContours(contours, {
          predictedIou: mask.predictedIou,
          foregroundPixels: mask.foregroundPixels,
          roi,
        });
      }
    };
    // Issue #149: opt into the 256x256 contour-only fast path first; it returns the
    // same screen-space contour/svgPath contract without allocating a 4K mask. Older
    // daemons (or failures) fall back to the legacy shared-mask path.
    const runFast = this.bg.segmentPointLowRes
      ? this.bg.segmentPointLowRes(ref.targetPoint.x, ref.targetPoint.y, undefined, roi)
          .then((result) => {
            insertBox(result.bounds);
            this.persistSegmentationContours(result.contours, {
              predictedIou: result.predictedIou,
              foregroundPixels: result.foregroundPixels,
              ...(result.bounds ? { bounds: result.bounds } : {}),
              roi,
            });
          })
          .catch(runLegacy)
      : runLegacy();
    void runFast
      .catch(() => {
        // Segmentation is an optional refinement over UIA/OCR attention candidates.
      })
      .finally(() => {
        this.segmentationInFlight = false;
      });
  }

  /** Persist the validated Marching Squares halo (issue #89 P2.3) as a history blob. */
  private persistSegmentationContours(
    contours: readonly MaskContour[] | undefined,
    meta: { readonly predictedIou: number; readonly foregroundPixels: number; readonly bounds?: Rect; readonly roi: Rect },
  ): void {
    const valid = parseMaskContours(contours);
    if (valid.length === 0) return;
    this.runtime.putSpatialHistoryBlob('segmentation.contours', {
      contours: valid,
      predictedIou: meta.predictedIou,
      foregroundPixels: meta.foregroundPixels,
      ...(meta.bounds ? { bounds: meta.bounds } : {}),
      roi: meta.roi,
    });
  }

  /**
   * Issue #96: split activation signals from the UI-event stream, start one asynchronous
   * 512x512 ROI warm per activation, and enrich spatialInkPrompt anchors from the ready
   * cache. Purely synchronous on the submit path: a pending warm is never awaited.
   */
  private consumeSpatialInkUiEvents(events: readonly UiEvent[]): UiEvent[] {
    const { activations, remaining } = splitSpatialInkActivationEvents(events);
    if (activations.length > 0) {
      const bounds = this.desktopBounds(this.lastCaptureWidth, this.lastCaptureHeight);
      for (const activation of activations) this.warmSpatialInkRoi(activation, bounds);
    }
    if (remaining.length === 0) return [];
    return remaining.map((event) => enrichSpatialInkPromptEvent(
      event,
      (anchorId) => this.spatialInkRoiCache.get(anchorId),
    ));
  }

  /**
   * Asynchronously warm a spatial-ink anchor's local context the moment the host opens
   * the block. Same background-connection pattern as `maybeWarmSpeculativeContext`, with
   * its own per-anchor cache and a hard timeout so an unresponsive daemon never holds a
   * slot. Failures are silent: a prompt anchor without a ready context stays intact.
   */
  private warmSpatialInkRoi(
    activation: SpatialInkActivation,
    bounds: { readonly originX: number; readonly originY: number; readonly width: number; readonly height: number },
  ): void {
    const roi = spatialInkRoiAroundAnchor(activation, bounds.width, bounds.height, bounds.originX, bounds.originY);
    const token = ++this.spatialInkWarmGeneration;
    this.spatialInkWarmTokens.set(activation.id, token);
    // A fresh activation for the same anchor id supersedes the old position's context.
    this.spatialInkRoiCache.delete(activation.id);
    const startedTs = Date.now();
    const warmTimeout = new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('spatial ink ROI warm timeout')), 1_200);
      timer.unref();
    });
    void Promise.race([this.bg.observe({
      includeUia: true,
      includeOcr: true,
      includeCaptureMeta: false,
      uiaDepth: 0,
      maxUiaNodes: 8,
      roi,
      visualSamples: [{ rect: roi, marginPx: 32 }],
    }), warmTimeout]).then((native) => {
      // Generation guard: ignore a slow response from a superseded activation or after close().
      if (this.spatialInkWarmTokens.get(activation.id) !== token) return;
      this.spatialInkRoiCache.set(activation.id, buildSpatialInkRoiContext(native, roi, startedTs));
      // Bounded FIFO: anchor ids only grow for the page lifetime, so evict the oldest.
      while (this.spatialInkRoiCache.size > 24) {
        const oldest = this.spatialInkRoiCache.keys().next().value;
        if (oldest === undefined) break;
        this.spatialInkRoiCache.delete(oldest);
      }
    }).catch(() => {
      // ROI warming is speculative and must never break foreground typing.
    }).finally(() => {
      if (this.spatialInkWarmTokens.get(activation.id) === token) {
        this.spatialInkWarmTokens.delete(activation.id);
      }
    });
  }

  /**
   * Gaze-dwell speculative warming. This performs only local UIA/OCR/background work in
   * the daemon and stores compact text/metadata in memory; it never calls a cloud model
   * and therefore consumes zero API tokens before a voice trigger.
   */
  private maybeWarmSpeculativeContext(screenWidth: number, screenHeight: number): void {
    const now = Date.now();
    const focus = this.runtime.attention.resolveFocus(now);
    const gaze = focus.gaze;
    if (!gaze || gaze.dwellMs < 150 || this.speculativeWarmInFlight) return;
    const warmBounds = this.desktopBounds(screenWidth, screenHeight);
    const roi = roiAroundPoint(gaze, warmBounds.width, warmBounds.height, 512, warmBounds.originX, warmBounds.originY);
    const key = `${Math.round(roi.x / 64)}:${Math.round(roi.y / 64)}:${roi.width}x${roi.height}`;
    if (key === this.lastSpeculativeWarmKey && now - this.lastSpeculativeWarmTs < 400) return;
    this.lastSpeculativeWarmKey = key;
    this.lastSpeculativeWarmTs = now;
    this.speculativeWarmInFlight = true;
    const started = now;
    // Do not let an unresponsive external process monopolize speculative warming. The
    // late daemon response is still matched/consumed by the IPC client, but the warm slot
    // becomes available again quickly enough for the next gaze ROI.
    const warmTimeout = new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('speculative warm timeout')), 1_200);
      timer.unref();
    });
    void Promise.race([this.bg.observe({
      includeUia: true,
      includeOcr: true,
      includeCaptureMeta: false,
      uiaDepth: 0,
      maxUiaNodes: 8,
      roi,
      visualSamples: [{ rect: roi, marginPx: 32 }],
    }), warmTimeout]).then(async (native) => {
      this.rememberStableHostKeys(native);
      let candidates = layer1SceneCandidates(native, 128);
      this.ingestTextSelection(native, candidates);
      // ROI short-circuit ladder: UIA/OCR text first; when the text layer finds almost
      // nothing (images, diagrams, custom-rendered canvases), fall back to local DirectML
      // OmniParser element detection inside the same ROI before any full-screen scan.
      if (candidates.length < 3) {
        try {
          const elements = await this.bg.detectElements(roi);
          if (elements.length > 0) {
            const detected = elements.slice(0, 32).map((element, index) => ({
              id: `omniparser:${Math.round(element.x)}:${Math.round(element.y)}:${index}`,
              kind: 'detected_element.icon',
              label: element.label,
              box: { x: element.x, y: element.y, width: element.width, height: element.height },
              prior: element.score,
            }));
            candidates = [...candidates, ...detected];
          }
        } catch {
          // OmniParser is an optional local fallback tier.
        }
      }
      // Warmed ROI candidates are still real local observations. Merge them into the
      // stateful spatial graph so a subsequent trigger can use object ids/topology without
      // paying another UIA/OCR round trip; full scans remain optional global orchestration.
      // Pass the foreground hwnd so spatial object tracking can evict ghost nodes
      // from a previous host instead of leaving them alongside the new window (#95/#106).
      this.runtime.ingestSceneCandidates(candidates, native.foregroundWindow?.hwnd);
      this.runtime.ingestVisualSamples(native.visualSamples ?? []);
      this.runtime.ingestSpeculativeContext({
        source: 'local_zero_token',
        roi,
        warmedTs: Date.now(),
        gaze: { x: gaze.x, y: gaze.y },
        candidates,
        ocrWords: native.ocrWords.slice(0, 64),
        visualSamples: native.visualSamples ?? [],
        latencyMs: Date.now() - started,
      });
    }).catch(() => {
      // Warming is speculative and must never break foreground interaction.
    }).finally(() => {
      this.speculativeWarmInFlight = false;
    });
  }

  /** L0 deterministic local cognitive hint: cheap native glint, expires within one second. */
  private maybePaintCognitiveHint(): void {
    if (!this.reflexInkEnabledValue) return;
    if (this.options.cognitiveHints !== true) return;
    const now = Date.now();
    if (now < this.cognitiveHintUntilTs) {
      if (this.cognitiveHintRect && !this.cognitiveHintExpanded) {
        const focus = this.runtime.attention.resolveFocus(now);
        const gaze = focus.gaze;
        const rect = this.cognitiveHintRect;
        const inside = gaze &&
          gaze.x >= rect.x && gaze.x <= rect.x + rect.width &&
          gaze.y >= rect.y && gaze.y <= rect.y + rect.height;
        if (inside) {
          if (this.cognitiveHintGazeSinceTs === 0) this.cognitiveHintGazeSinceTs = now;
          if (now - this.cognitiveHintGazeSinceTs >= 300) {
            this.cognitiveHintExpanded = true;
            const width = Math.max(168, rect.width + 16);
            const height = 44;
            const hintBounds = this.desktopBounds(this.lastCaptureWidth, this.lastCaptureHeight);
            const contentBoxes = this.runtime.spatialObjects.listActive(now)
              .filter((object) => object.source !== 'overlay')
              .map((object) => object.box);
            void chooseWhitespaceRect(
              rect, { width, height }, contentBoxes,
              { width: hintBounds.width, height: hintBounds.height, originX: hintBounds.originX, originY: hintBounds.originY },
            ).then((placement) => {
              const targetX = rect.x + rect.width / 2;
              const targetY = rect.y + rect.height / 2;
              const op: PaintOp = this.adaptPaintOp({
                op: 'upsert',
                id: 'l0:cognitive-hint-expanded',
                rect: { x: placement.x, y: placement.y, width, height },
                kind: 'callout',
                content: '这里可能需要一点提示',
                ttlMs: 1_000,
                zIndex: 9_999,
                leaderTo: { x: targetX, y: targetY },
              });
              try {
                this.runtime.paint(op, now);
                void this.client.paint(op).catch(() => {});
              } catch {}
            }).catch(() => {});
          }
        } else {
          this.cognitiveHintGazeSinceTs = 0;
        }
      }
      return;
    }
    this.cognitiveHintRect = null;
    this.cognitiveHintGazeSinceTs = 0;
    this.cognitiveHintExpanded = false;
    const blockage = this.runtime.attention.detectCognitiveBlockage(now);
    if (!blockage.detected) return;
    const focus = this.runtime.attention.resolveFocus(now);
    const point = focus.gaze ?? focus.pointer;
    if (!point) return;
    this.cognitiveHintUntilTs = now + 1_000;
    this.cognitiveHintRect = {
      x: Math.round(point.x - 56),
      y: Math.round(point.y - 32),
      width: 112,
      height: 64,
    };
    this.cognitiveHintGazeSinceTs = 0;
    this.cognitiveHintExpanded = false;
    this.paintL0Glint('l0:cognitive-hint', point, 900, now);
  }

  private lastDocumentTextKey: string | null = null;

  /**
   * When the foreground window is a local PDF, read its embedded text layer once
   * per document instead of relying on OCR — exact characters, zero inference cost
   * (issue #89 P2). Image-only PDFs report textLayerEmpty and OCR stays the source.
   */
  private maybeIngestDocumentText(info: NativeWindowInfo | undefined): void {
    const uri = info?.documentUri;
    if (!uri) return;
    const hash = info?.documentHash ?? uri;
    if (this.lastDocumentTextKey === hash) return;
    const lower = uri.split(/[?#]/)[0]?.toLowerCase() ?? '';
    const isLocalPdf = lower.endsWith('.pdf') && !lower.startsWith('http');
    if (!isLocalPdf) return;
    this.lastDocumentTextKey = hash;
    const hostKey = `hash:${hash}`;
    const documentRpc = this.bg as Layer1Rpc & {
      documentText?: (params: { uri: string }) => Promise<DocumentTextResult>;
    };
    if (typeof documentRpc.documentText !== 'function') return;
    // PDF text-layer extraction parses up to 200 pages synchronously in the daemon;
    // keep it on the background pipe so paint/act stay responsive (#94/#112).
    void documentRpc.documentText({ uri })
      .then((result) => {
        if (!result.textLayerEmpty) this.runtime.recordDocumentText(hostKey, result.text);
      })
      .catch(() => {
        // Not a readable/parseable PDF (or path resolution failed) — the OCR
        // pipeline remains the source of truth for this document.
      });
  }

  private maybeAutoMountSpatialHost(native: NativeObserveResult): void {
    const info = native.foregroundWindow;
    if (!info) return;
    this.maybeIngestDocumentText(info);
    const hostKey = info.documentHash
      ? `hash:${info.documentHash}`
      : inferStableHostKey({
        name: info.title,
        automationId: '',
        className: info.className,
        controlType: 'Window',
      });
    if (!hostKey) return;
    this.rememberStableHostKey(info.hwnd, hostKey);
    this.runtime.noteSpatialHostHwnd(hostKey, info.hwnd);
    if (this.lastForegroundHostKey === hostKey) return;
    this.lastForegroundHostKey = hostKey;
    const activeBranch = this.runtime.activeSpatialBranch(hostKey);
    const statuses = this.runtime.spatialLayerFS.listStatuses().filter((status) => status.hostKey === hostKey);
    const status = statuses.find((candidate) => candidate.branch === activeBranch)
      ?? statuses.find((candidate) => candidate.branch === 'main')
      ?? statuses[0];
    if (!status || status.entries.length === 0) return;
    // Reopening a document normally gives it a new HWND. Mounting through the runtime
    // rebinds committed anchors to this live hwnd and queues the restoration ops onto
    // the native overlay listener; flushing is asynchronous so the reflex poll never blocks.
    this.runtime.mountSpatialWorkspace({ hostKey, hwnd: info.hwnd }, status.branch);
    void this.runtime.flushSpatialOverlaySync();
  }

  private lastPrewarmKey: string | null = null;

  private visualSampleRequests(): NativeVisualSampleRequest[] {
    const focus = this.runtime.attention.resolveFocus(Date.now());
    const bounds = this.desktopBounds(this.lastCaptureWidth, this.lastCaptureHeight);
    const candidateBox = focus.resolvedCandidate?.box;
    if (candidateBox && candidateBox.width > 0 && candidateBox.height > 0) {
      // Gaze/fixation prewarm (issue #89 P2): the SAM encoder is the expensive
      // half of segmentation — kick it off the moment attention resolves a
      // candidate so the later segment request is decoder-only (<5ms).
      const key = `${Math.round(candidateBox.x)}:${Math.round(candidateBox.y)}:${Math.round(candidateBox.width)}:${Math.round(candidateBox.height)}`;
      if (this.lastPrewarmKey !== key && typeof (this.bg as { aiPrewarm?: unknown }).aiPrewarm === 'function') {
        this.lastPrewarmKey = key;
        const roi = {
          x: Math.round(candidateBox.x - 64),
          y: Math.round(candidateBox.y - 64),
          width: Math.round(candidateBox.width + 128),
          height: Math.round(candidateBox.height + 128),
        };
        if (bounds.width > 0 && bounds.height > 0) {
          roi.x = Math.max(bounds.originX, Math.min(bounds.originX + bounds.width - 1, roi.x));
          roi.y = Math.max(bounds.originY, Math.min(bounds.originY + bounds.height - 1, roi.y));
          roi.width = Math.max(1, Math.min(roi.width, bounds.originX + bounds.width - roi.x));
          roi.height = Math.max(1, Math.min(roi.height, bounds.originY + bounds.height - roi.y));
        }
        void (this.bg as unknown as { aiPrewarm(r?: typeof roi): Promise<void> }).aiPrewarm(roi).catch(() => {});
      }
      return [{ rect: candidateBox, marginPx: 64 }];
    }
    const point = focus.gaze ?? focus.pointer ?? focus.deicticRefs.at(-1)?.targetPoint;
    if (!point) return [];
    const rect = {
      x: Math.round(point.x - 96),
      y: Math.round(point.y - 60),
      width: 192,
      height: 120,
    };
    const clipped = this.clipRectToDesktop(rect, bounds);
    return clipped ? [{ rect: clipped, marginPx: 64 }] : [];
  }

  /**
   * Feeds one external gaze sample (vendored OpenSeeFace sidecar contract) into the
   * shared attention adapter. The adapter is keyed off the capture dimensions seen in
   * the latest observe cycle; before the first capture, samples are buffered nowhere —
   * they are simply dropped, which is correct because screen mapping is meaningless
   * without a screen size.
   */
  private sidecarScreenWidth = 0;
  private sidecarScreenHeight = 0;
  private sidecarScreenOriginX = 0;
  private sidecarScreenOriginY = 0;

  /** The EyeTrax sidecar reports the physical screen size in its status event; this is
   *  authoritative for gaze mapping and must not wait for the first screen capture. */
  setGazeScreenSize(width: number, height: number, originX = 0, originY = 0): void {
    if (width > 0 && height > 0) {
      this.sidecarScreenWidth = width;
      this.sidecarScreenHeight = height;
      this.sidecarScreenOriginX = Number.isFinite(originX) ? originX : 0;
      this.sidecarScreenOriginY = Number.isFinite(originY) ? originY : 0;
    }
  }

  pushExternalGazeSample(sample: {
    tsMs: number;
    xNorm: number;
    yNorm: number;
    confidence: number;
    sourceSigmaPx: number;
    /** Calibration drift flag from the sidecar; kept on the forwarded sample. */
    offScreen?: boolean;
  }): void {
    if (!this.gazeEnabledValue) return;
    const width = this.sidecarScreenWidth || this.lastCaptureWidth;
    const height = this.sidecarScreenHeight || this.lastCaptureHeight;
    if (!(width > 0) || !(height > 0)) return;
    const bounds = this.desktopBounds(width, height);
    const originX = this.sidecarScreenWidth > 0 ? this.sidecarScreenOriginX : bounds.originX;
    const originY = this.sidecarScreenHeight > 0 ? this.sidecarScreenOriginY : bounds.originY;
    const key = `${width}x${height}@${originX},${originY}`;
    if (!this.gazeAdapter || this.gazeScreenKey !== key) {
      this.gazeAdapter = new ExternalGazeStreamAdapter({
        engine: this.runtime.attention,
        screen: { width, height, originX, originY },
        upstreamProcessed: true,
      });
      this.gazeScreenKey = key;
    }
    // offScreen is carried on the sample object for downstream consumers while the
    // adapter's quality gate (confidence < 0.18) flushes fixation on drift samples.
    const forwarded = {
      tsMs: sample.tsMs,
      xNorm: sample.xNorm,
      yNorm: sample.yNorm,
      confidence: sample.offScreen === true ? Math.min(sample.confidence, 0.15) : sample.confidence,
      sourceSigmaPx: sample.sourceSigmaPx,
      ...(sample.offScreen !== undefined ? { offScreen: sample.offScreen } : {}),
    };
    this.gazeAdapter.pushSample(forwarded);
  }

  private ingestGazeSamples(native: NativeObserveResult): void {
    // The daemon no longer owns webcam gaze (issue #65): screen-size bookkeeping is all
    // that remains here so the EyeTrax sidecar adapter can map normalized coordinates.
    const width = native.capture?.width ?? 0;
    const height = native.capture?.height ?? 0;
    if (width > 0 && height > 0) {
      this.lastCaptureWidth = width;
      this.lastCaptureHeight = height;
    }
  }

  /** Upstream I-DT fixations from the EyeTrax/EyeTrackLib sidecar, fed straight into the
   *  attention engine — the adapter's own detector stays off for sidecar samples. */
  pushSidecarFixation(fixation: { startMs: number; endMs: number; cx: number; cy: number; durMs: number }): void {
    if (!this.gazeEnabledValue) return;
    if (![fixation.startMs, fixation.endMs, fixation.cx, fixation.cy].every(Number.isFinite)) return;
    this.runtime.attention.recordFixation({
      startTs: fixation.startMs,
      endTs: fixation.endMs,
      cx: fixation.cx,
      cy: fixation.cy,
      durationMs: fixation.durMs,
      confidence: 1,
    });
  }

  /**
   * #323 Spatial Ink consumer boundary: feed one ordered host stroke sample
   * through the runtime-owned shared OneEuro filter. Malformed or replayed
   * samples fail closed (null, state untouched); stroke end and pointer switch
   * reset the next stroke to a fresh filter epoch.
   */
  pushSpatialInkStrokeSample(sample: SpatialInkStrokeSample): Point | null {
    return this.runtime.spatialInkStrokeConsumer.consume(sample);
  }

  endSpatialInkStroke(strokeId?: SpatialInkStrokeIdentity): boolean {
    return this.runtime.spatialInkStrokeConsumer.endStroke(strokeId);
  }

  resetSpatialInkStroke(): void {
    this.runtime.spatialInkStrokeConsumer.reset();
  }

  startPolling(): void {
    if (this.timer) return;
    this.refreshMonitorTopology(true);
    const pollMs = this.options.pollMs ?? 50;
    // Full-screen UIA/OCR is expensive and is not part of the reflex loop. It is opt-in
    // for global orchestration; gaze-triggered ROI warming supplies the normal context path.
    const scenePollMs = this.options.scenePollMs ?? Number.POSITIVE_INFINITY;
    const generation = ++this.pollGeneration;
    let lastScenePoll = 0;
    const arm = (delay: number): void => {
      if (this.pollGeneration !== generation) return;
      this.timer = setTimeout(() => void tick(), delay);
      this.timer.unref();
    };
    const tick = async (): Promise<void> => {
      if (this.pollGeneration !== generation) return;
      if (this.polling) {
        arm(pollMs);
        return;
      }
      this.polling = true;
      try {
        const now = Date.now();
        const includeScene = now - lastScenePoll >= scenePollMs;
        if (includeScene) lastScenePoll = now;
        await this.syncOnce(includeScene);
      } catch {
        // The daemon may be restarting; polling remains best-effort while explicit paint/act calls surface errors.
      } finally {
        this.polling = false;
        // With event long-polling the wait already provides the idle cadence. Scheduling
        // another fixed poll quantum here would reintroduce up to pollMs of voice latency.
        // A stopPolling() during this await advances the generation: never arm a new chain.
        if (this.pollGeneration === generation) {
          const longPollMs = this.options.observe?.waitEventsMs ?? this.options.eventWaitMs ?? 40;
          arm(longPollMs > 0 ? 0 : pollMs);
        }
      }
    };
    arm(0);
  }

  stopPolling(): void {
    // Invalidate the current tick/finally chain before clearing its pending timer: a slow
    // syncOnce that is still awaited must not re-arm polling after stop.
    this.pollGeneration += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async close(): Promise<void> {
    this.stopPolling();
    // Invalidate any in-flight spatial-ink ROI warm so a late parse cannot repopulate the cache.
    this.spatialInkWarmGeneration += 1;
    this.spatialInkWarmTokens.clear();
    this.spatialInkRoiCache.clear();
    this.runtime.spatialInkStrokeConsumer.reset();
    // ADR-12: per-portal throttle bookkeeping is scoped to this connector lifetime.
    this.portalRefreshInFlight.clear();
    this.portalLastRefreshTs.clear();
    this.portalCaptureFailureWarnTs.clear();
    this.captureStreamSummaryState = emptyCaptureStreamSummary();
    this.client.close();
    if (this.ownsBackgroundClient) this.bg.close();
    // Release cached shared-memory views on daemon close/reconnect (issue #129).
    clearSharedMemoryMappingCache();
  }
}
