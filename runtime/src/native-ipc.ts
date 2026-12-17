/**
 * Typed Node client for the `win-layer1` Rust daemon (NDJSON over stdio).
 *
 * Protocol (see `native/win-layer1/src/ipc.rs`):
 *   request  -> {"id": <number|string>, "method": "<name>", "params": {...}}\n
 *   response <- {"id": <same>, "ok": true, "result": {...}}\n
 *            |  {"id": <same>, "ok": false, "error": {"code": "...", "message": "..."}}\n
 *
 * Guarantees:
 * - Every request is correlated by a unique numeric id; responses may arrive in any order.
 * - Every request has a strict timeout (default {@link DEFAULT_TIMEOUT_MS}); timed-out ids are
 *   remembered briefly so a late response is dropped instead of corrupting the stream.
 * - Fail-closed: malformed JSON lines, non-object frames, unknown response ids and oversized
 *   lines reject every in-flight request with `PROTOCOL_ERROR` and terminate the child.
 * - Child exit / spawn error rejects every in-flight request with `PROCESS_EXITED` /
 *   `SPAWN_FAILED`; subsequent requests fail fast with the same typed error.
 * - `spawn` and stdio are injectable for deterministic tests without a real daemon.
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { PaintOp } from './types.js';

export const NATIVE_LAYER1_PROTOCOL = 'inframe-win-layer1/1';
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000;
export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_PENDING = 256;

export type NativeRequestId = number;

/** Typed error for every client-side or daemon-side failure. `code` is UPPER_SNAKE_CASE. */
export class NativeLayer1Error extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly id: NativeRequestId | null = null,
  ) {
    super(message);
    this.name = 'NativeLayer1Error';
  }
}

export type NativeLayer1ClientState = 'idle' | 'ready' | 'closing' | 'closed' | 'failed';

/** Minimal structural subset of `ChildProcess` the client relies on (injectable in tests). */
export interface NativeChildProcess {
  readonly pid?: number | undefined;
  readonly stdin: { write(chunk: string | Uint8Array): boolean; end?(): void } | null;
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  readonly stderr?: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type NativeSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => NativeChildProcess;

export interface NativeExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly expected: boolean;
}

export interface NativeLayer1ClientOptions {
  /** Path to the `win-layer1` daemon binary. Defaults to `INFRAME_LAYER1_BIN` or the release build path. */
  readonly binaryPath?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Default per-request timeout in milliseconds. */
  readonly defaultTimeoutMs?: number;
  /** Maximum buffered bytes for a single NDJSON line before failing closed. */
  readonly maxLineBytes?: number;
  /** Maximum concurrent in-flight requests. */
  readonly maxPending?: number;
  /** Injectable spawn implementation (tests). */
  readonly spawnFn?: NativeSpawnFn;
  /** Called for every stderr line of the daemon (human diagnostics only). */
  readonly onDiagnostic?: (line: string) => void;
  /** Called once when the child process exits. */
  readonly onExit?: (info: NativeExitInfo) => void;
}

export interface NativeRequestOptions {
  readonly timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Protocol payload shapes (structural mirrors of the Rust side)
// ---------------------------------------------------------------------------

export interface NativeRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** P3 paper-adaptive rendering hint forwarded to the daemon overlay (issue #35). */
export interface NativePaperAdaptiveStyle {
  /** Defaults to true when omitted; false keeps the legacy dark card styling. */
  readonly adaptive?: boolean;
  /** Sampled host page background in RGB 0..255. */
  readonly background?: readonly [number, number, number];
  readonly margins?: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  };
  /** Optional explicit plate/fill color (e.g. local recolor of one object). */
  readonly fill?: readonly [number, number, number];
  /** Optional host-supplied text color; otherwise derived by WCAG-AA contrast. */
  readonly textColor?: readonly [number, number, number];
}

export type NativePaintOp =
  | {
      readonly op: 'upsert';
      readonly id: string;
      readonly rect: NativeRect;
      readonly kind: 'text' | 'callout' | 'outline' | 'image_patch';
      readonly content: string;
      readonly zIndex?: number;
      readonly ttlMs?: number;
      readonly createdAt?: number;
      /** Paper-adaptive style; the daemon blends the plate into the host page with no OS border. */
      readonly style?: NativePaperAdaptiveStyle;
    }
  | { readonly op: 'remove'; readonly id: string }
  | { readonly op: 'clear_all' };

export interface NativeOverlayInfo {
  readonly hwnd: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly dpi: number;
  readonly visible: boolean;
  readonly exStyle: number;
  readonly baseStyle: number;
  /** True once DWM chrome-free attributes were applied (no OS border/corners/backdrop). */
  readonly chromeFree: boolean;
  readonly affinityApplied: boolean;
  readonly displayAffinity: number;
  readonly osBuild: number;
  readonly focusState: { readonly state: 'rest' } | { readonly state: 'borrowed'; readonly sinceMs: number; readonly reason: string };
  readonly activeOps: number;
}

export interface NativeCapabilities {
  readonly overlay: boolean;
  readonly capture: boolean;
  readonly uia: boolean;
  readonly hotkey: boolean;
  readonly ocr: boolean;
  readonly input: boolean;
  readonly actions: boolean;
  readonly ai: boolean;
  readonly aiBackend: string;
  readonly inputHookActive: boolean;
  readonly inputHookError?: string;
  readonly uiaFeatureCompiled: boolean;
}

export interface NativeInitResult {
  readonly version: string;
  readonly protocol: string;
  readonly pid: number;
  readonly osBuild: number;
  readonly initializedAtMs: number;
  readonly overlay: NativeOverlayInfo | null;
  readonly capabilities: NativeCapabilities;
  readonly qpc: { readonly counter: number; readonly frequency: number };
}

export interface NativeDirtyRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeFrameMeta {
  readonly frameSeq: number;
  readonly timestampQpcUs: number;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly pixelFormat: string;
  readonly backend: string;
  readonly dirtyRects: readonly NativeDirtyRect[];
  readonly dirtyRegionSource: 'wgc_dirty_regions' | 'none_reported' | string;
  readonly bytes: number;
}

export interface NativeSnapshotResult {
  readonly frame: NativeFrameMeta;
  readonly mode: string;
  readonly pixelsBase64?: string;
  readonly pixelsEncoding?: 'base64';
}

export interface NativeSnapshotParams {
  readonly mode?: 'primary' | 'monitor' | 'window';
  readonly monitorIndex?: number;
  readonly hwnd?: number;
  readonly includePixels?: boolean;
  readonly timeoutMs?: number;
}

export interface NativeSceneCandidate {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly box: NativeRect;
  readonly text?: string;
  readonly prior?: number;
  readonly hardProtected: boolean;
  readonly actionable: boolean;
  readonly depth: number;
  readonly automationId?: string;
  readonly className?: string;
  readonly processId?: number;
  readonly enabled: boolean;
}

export interface NativeUiaResult {
  readonly candidates: readonly NativeSceneCandidate[];
  readonly nodesVisited: number;
  readonly truncated: boolean;
  readonly limits: { readonly maxDepth: number; readonly maxNodes: number };
  readonly backend: string;
}

export interface NativeOcrWord {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly lineIndex: number;
}

export interface NativeOcrResult {
  readonly words: readonly NativeOcrWord[];
  readonly lines: readonly { readonly text: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly lineIndex: number }[];
  readonly language?: string;
  readonly backend: string;
  readonly sourceRect: NativeRect;
}

export interface NativeHotkeySpec {
  readonly id?: string;
  readonly key: string;
  readonly modifiers?: readonly string[];
  readonly repeat?: boolean;
}

export interface NativeHotkeyRegistration {
  readonly id: string;
  readonly hotkeyId: number;
  readonly key: string;
  readonly modifiers: readonly string[];
}

export interface NativeHotkeyEvent {
  readonly hotkeyId: number;
  readonly id?: string;
  readonly state: 'pressed' | 'released';
}

export interface NativeActionOp {
  readonly id: string;
  readonly kind: string;
  readonly summary: string;
  readonly targetKind?: string;
  readonly irreversible?: boolean;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface NativeActionExecOptions {
  readonly preview?: boolean;
  readonly permissionMode?: 'read_only' | 'confirm_writes' | 'full_access';
  readonly confirmed?: boolean;
}

export interface NativeActionResult {
  readonly id: string;
  readonly kind: string;
  readonly state: 'prepared' | 'previewed' | 'committed' | 'rolled_back' | 'failed';
  readonly summary: string;
  readonly undoAvailable: boolean;
  readonly previewed: boolean;
}

export interface NativeRollbackReport {
  readonly rolledBack: readonly string[];
  readonly count: number;
  readonly skipped?: readonly string[];
}

export interface NativeAiTensorSpec {
  readonly name: string;
  readonly dtype: string;
  readonly shape: readonly number[];
}

export interface NativeAiModelSpec {
  readonly id: string;
  readonly family: string;
  readonly requiresDirectml: boolean;
  readonly inputs: readonly NativeAiTensorSpec[];
  readonly outputs: readonly NativeAiTensorSpec[];
  readonly notes: string;
}

export interface NativeAiAutoloadError {
  readonly modelId: string;
  readonly code: string;
  readonly message: string;
}

/** Outcome of the daemon's startup scan of `INFRAME_AI_MODEL_DIR`. */
export interface NativeAiAutoload {
  readonly envVar: string;
  readonly dir: string | null;
  readonly loaded: readonly string[];
  readonly errors: readonly NativeAiAutoloadError[];
  readonly missing: readonly string[];
}

/** P3 surface anchoring protocol types (issue #35). */
export interface NativeAnchorRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeSurfaceVisibility {
  readonly hwnd: number;
  readonly foreground: boolean;
  readonly minimized: boolean;
  readonly anchoredVisible: boolean;
  readonly visibleRects: readonly NativeAnchorRect[];
}

export interface NativeWindowSurface {
  readonly hwnd: number;
  /** 0 = topmost visible top-level window in Z-order enumeration. */
  readonly zOrder: number;
  readonly visible: boolean;
  readonly minimized: boolean;
  /** Screen-space rectangle of the window (client area for popup overlays). */
  readonly clientRect: NativeRect;
}

export interface NativeAnchorSnapshot {
  readonly foregroundHwnd: number;
  readonly windowCount: number;
  /** Full top-level Z-order list, excluding the daemon's own overlay window. */
  readonly windows: readonly NativeWindowSurface[];
  readonly target: NativeSurfaceVisibility;
  readonly policy: 'on_foreground' | 'follow_surface';
  readonly captureQpcMs?: number;
}

export interface NativeAnchorEvent {
  readonly kind: 'foreground' | 'minimize_start' | 'minimize_end' | 'location_change';
  readonly hwnd: number;
}

export interface NativeHookStatus {
  readonly attached: boolean;
  readonly pid?: number;
  readonly processName?: string;
  readonly whitelist: readonly string[];
  readonly dllPath?: string;
  readonly lastError?: string;
  /** Backend chosen from the target's loaded graphics modules before injection. */
  readonly graphicsApi?: string | null;
  /** Hooked Present passes observed inside the injected process (0 while detached). */
  readonly renderFrames?: number;
  /** Hooked passes that rendered a visible overlay state. */
  readonly visibleFrames?: number;
  readonly lastTextLen?: number;
}

export interface NativePrewarmRequest {
  /** Explicit ROI rect; otherwise a square centred on `(x, y)` or the frame centre. */
  readonly roi?: NativeRect;
  readonly x?: number;
  readonly y?: number;
  readonly size?: number;
  readonly includeOcr?: boolean;
  readonly timeoutMs?: number;
}

export interface NativeRoiPreheat {
  readonly roi: NativeRect;
  readonly uia: readonly string[];
  readonly ocr: readonly string[];
  readonly ocrError?: string;
  readonly background: readonly [number, number, number];
  readonly frameSeq: number;
  readonly frameHash: string;
  readonly reusedFrame: boolean;
  /** `true` when the daemon returned a cached warm for the same frame + ROI. */
  readonly fromCache?: boolean;
  readonly ringSize: number;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly withinBudget: boolean;
}

export interface NativeAiStatus {
  readonly backend: string;
  readonly onnxDirectmlCompiled: boolean;
  readonly deviceId: number;
  readonly modelCount: number;
  readonly models: readonly NativeAiModelSpec[];
  readonly loadedModels: readonly string[];
  readonly autoload: NativeAiAutoload;
  readonly gazeStreamActive: boolean;
  readonly asrSessionActive: boolean;
  readonly sherpaAsrActive?: boolean;
  readonly sherpaAsr?: NativeSherpaAsrStatus;
}

export interface NativeSherpaAsrStatus {
  readonly configured: boolean;
  readonly dll: string | null;
  readonly modelDir: string | null;
  readonly vadModel?: string | null;
  readonly vadConfigured?: boolean;
  readonly files: {
    readonly encoder: string;
    readonly decoder: string;
    readonly joiner: string;
    readonly tokens: string;
  } | null;
}

export interface NativeAiModelValidationTensor {
  readonly name: string;
  readonly dtype: string;
  readonly shape: readonly (number | string)[];
  readonly description: string;
}

export interface NativeAiModelValidation {
  readonly modelId: string;
  readonly contractValid: true;
  readonly inputs: readonly NativeAiModelValidationTensor[];
  readonly outputs: readonly NativeAiModelValidationTensor[];
}

export interface NativeAiFrame {
  readonly width: number;
  readonly height: number;
  readonly format?: 'bgra8' | 'rgb8';
  readonly stride?: number;
  readonly dataBase64: string;
}

export interface NativeAiPointPrompt {
  readonly x: number;
  readonly y: number;
  readonly foreground?: boolean;
}

export interface NativeAiGazeResult {
  readonly tsMs: number;
  readonly sample: {
    readonly tsMs: number;
    readonly xNorm: number;
    readonly yNorm: number;
    readonly confidence: number;
    readonly sourceSigmaPx: number;
  } | null;
  readonly lastTsMs: number | null;
}

export interface NativeAiSegmentationResult {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly promptCount: number;
  readonly masksConsidered: number;
  readonly maskIndex: number;
  readonly score: number;
  readonly areaPx: number;
  readonly boxPx: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly components: number;
  readonly polygon: readonly (readonly [number, number])[];
  readonly maskRle: { readonly width: number; readonly height: number; readonly runs: readonly number[] };
}

export interface NativeAiRawDetection {
  readonly box: readonly [number, number, number, number];
  readonly confidence: number;
  readonly kind?: string;
  readonly label?: string;
  readonly text?: string;
}

export interface NativeAiElement {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly text?: string;
  readonly prior?: number;
}

export interface NativeAiElementsResult {
  readonly count: number;
  readonly elements: readonly NativeAiElement[];
}

export interface NativeAiAsrResult {
  readonly events: readonly Record<string, unknown>[];
  readonly bindableWords: readonly Record<string, unknown>[];
  readonly isSpeaking: boolean;
  readonly backend?: string;
  readonly text?: string;
  readonly vad?: {
    readonly enabled: boolean;
    readonly speaking: boolean;
    readonly completedSegments: number;
  };
}

export type NativeOverrideSignal =
  | { readonly type: 'physical_pointer_takeover'; readonly dx: number; readonly dy: number }
  | { readonly type: 'double_esc_panic_stop'; readonly intervalMs: number };

export interface NativeInputNack {
  readonly type: 'input.nack';
  readonly reason: 'physical_pointer_takeover' | 'panic_stop';
  readonly dx?: number;
  readonly dy?: number;
  readonly intervalMs?: number;
}

export interface NativeSharedFrameHandle {
  readonly frameId: string;
  readonly handle: number;
  readonly offset: number;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly encoding: 'bgra8';
}

export interface NativeFrameProbe {
  readonly frameId: string;
  readonly size: number;
  /** 16-char lowercase hex of the FNV-1a 64-bit hash over the live pixels. */
  readonly hashHex: string;
  readonly firstByte: number;
  readonly lastByte: number;
}

export interface NativeL0GlowResult {
  readonly applied: number;
  readonly activeCount: number;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly withinBudget: boolean;
}

export interface NativePaintStreamResult {
  readonly phase: 'begin' | 'delta' | 'ready' | 'cancelled';
  readonly applied: number;
  readonly activeCount: number;
  readonly active: boolean;
}

export interface NativeInitParams {
  readonly capabilities?: Partial<Record<'overlay' | 'capture' | 'uia' | 'hotkey' | 'ocr' | 'input' | 'actions' | 'ai', boolean>>;
  readonly overlay?: { readonly excludeFromCapture?: boolean; readonly visible?: boolean; readonly bounds?: NativeRect };
}

export type NativeOverlayControlRequest =
  | { readonly action: 'info' | 'show' | 'hide' | 'recreate' | 'reapply_affinity' | 'focus_release' }
  | { readonly action: 'move'; readonly x: number; readonly y: number }
  | { readonly action: 'resize'; readonly width: number; readonly height: number }
  | { readonly action: 'set_bounds'; readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  | { readonly action: 'focus_borrow'; readonly reason: string }
  | { readonly action: 'focus_key'; readonly key: string; readonly force?: boolean };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface PendingRequest {
  readonly id: NativeRequestId;
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function defaultBinaryPath(): string {
  const fromEnv = process.env['INFRAME_LAYER1_BIN'];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv;
  return 'win-layer1';
}

const defaultSpawn: NativeSpawnFn = (command, args, options) =>
  spawn(command, [...args], options) as unknown as NativeChildProcess;

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class NativeLayer1Client {
  private readonly binaryPath: string;
  private readonly args: readonly string[];
  private readonly cwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultTimeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly maxPending: number;
  private readonly spawnFn: NativeSpawnFn;
  private readonly onDiagnostic: ((line: string) => void) | undefined;
  private readonly onExitCb: ((info: NativeExitInfo) => void) | undefined;

  private child: NativeChildProcess | null = null;
  private _state: NativeLayer1ClientState = 'idle';
  private nextId: NativeRequestId = 1;
  private readonly pending = new Map<NativeRequestId, PendingRequest>();
  /** Ids that already timed out — a late response for them is dropped silently. */
  private readonly expiredIds = new Set<NativeRequestId>();
  private readonly maxExpiredIds = 512;

  private stdoutDecoder = new StringDecoder('utf8');
  private stderrDecoder = new StringDecoder('utf8');
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private exitInfo: NativeExitInfo | null = null;
  private expectedExit = false;
  private exitWaiters: Array<(info: NativeExitInfo) => void> = [];
  private exitError: NativeLayer1Error | null = null;

  constructor(options: NativeLayer1ClientOptions = {}) {
    this.binaryPath = options.binaryPath ?? defaultBinaryPath();
    this.args = options.args ?? [];
    this.cwd = options.cwd;
    this.env = options.env ?? process.env;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.spawnFn = options.spawnFn ?? defaultSpawn;
    this.onDiagnostic = options.onDiagnostic;
    this.onExitCb = options.onExit;
  }

  get state(): NativeLayer1ClientState {
    return this._state;
  }

  get isRunning(): boolean {
    return this._state === 'ready' && this.child !== null && this.exitInfo === null;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get lastExit(): NativeExitInfo | null {
    return this.exitInfo;
  }

  /** Spawns the daemon. Idempotent while already running. */
  start(): void {
    if (this._state === 'ready') return;
    if (this._state !== 'idle') {
      throw new NativeLayer1Error(
        'CLIENT_NOT_RESTARTABLE',
        `native client cannot start from state "${this._state}"; create a new client`,
      );
    }
    this.expectedExit = false;
    this.exitInfo = null;
    this.exitError = null;
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');
    this.stdoutBuffer = '';
    this.stderrBuffer = '';

    let child: NativeChildProcess;
    try {
      child = this.spawnFn(this.binaryPath, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const e = new NativeLayer1Error('SPAWN_FAILED', `failed to spawn "${this.binaryPath}": ${(err as Error).message}`);
      this.failClosed(e);
      throw e;
    }
    if (!child || !child.stdin || !child.stdout) {
      const e = new NativeLayer1Error('SPAWN_FAILED', 'spawned child has no stdin/stdout pipes');
      this.failClosed(e);
      throw e;
    }
    this.child = child;
    this._state = 'ready';

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (this.child !== child) return;
      this.onStdoutChunk(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (this.child !== child) return;
      this.onStderrChunk(chunk);
    });
    child.on('error', (err: Error) => {
      if (this.child !== child) return;
      this.handleExit(null, null, new NativeLayer1Error('SPAWN_FAILED', `native process error: ${err.message}`));
    });
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return;
      this.handleExit(code, signal, null);
    });
  }

  /** Sends a request and resolves with the daemon's `result`. */
  request<T = unknown>(method: string, params?: unknown, options: NativeRequestOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this._state === 'closing' && method !== 'shutdown') {
        reject(new NativeLayer1Error('CLIENT_CLOSING', 'native client is shutting down'));
        return;
      }
      if ((this._state !== 'ready' && this._state !== 'closing') || this.child === null) {
        const cause = this.exitError;
        if (cause) {
          reject(new NativeLayer1Error(cause.code, cause.message));
        } else {
          reject(new NativeLayer1Error('CLIENT_NOT_RUNNING', `native client is not running (state "${this._state}")`));
        }
        return;
      }
      if (typeof method !== 'string' || method.length === 0) {
        reject(new NativeLayer1Error('INVALID_REQUEST', 'method must be a non-empty string'));
        return;
      }
      if (this.pending.size >= this.maxPending) {
        reject(new NativeLayer1Error('TOO_MANY_PENDING', `more than ${this.maxPending} requests are in flight`));
        return;
      }
      const id = this.nextId++;
      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        reject(new NativeLayer1Error('INVALID_REQUEST', `invalid timeoutMs ${String(timeoutMs)}`, id));
        return;
      }
      const timer = setTimeout(() => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        this.rememberExpired(id);
        reject(
          new NativeLayer1Error('TIMEOUT', `native request "${method}" (id ${id}) timed out after ${timeoutMs}ms`, id),
        );
      }, timeoutMs);
      // NOTE: the timer is intentionally *not* unref'd: a pending request is a real pending
      // operation and should keep the event loop alive until it settles (timer is cleared on
      // every settle path, so it can never leak).
      this.pending.set(id, {
        id,
        method,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });

      const frame: { id: number; method: string; params?: unknown } = { id, method };
      if (params !== undefined) frame.params = params;
      let line: string;
      try {
        line = `${JSON.stringify(frame)}\n`;
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new NativeLayer1Error('INVALID_REQUEST', `params are not JSON-serialisable: ${(err as Error).message}`, id));
        return;
      }
      try {
        const stdin = this.child.stdin;
        if (!stdin) throw new Error('stdin is not writable');
        const ok = stdin.write(line);
        if (ok === false) {
          // Backpressure is acceptable: Node buffers the write; nothing else to do.
        }
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new NativeLayer1Error('WRITE_FAILED', `failed to write request "${method}": ${(err as Error).message}`, id));
      }
    });
  }

  // ---- typed convenience wrappers -----------------------------------------

  init(params: NativeInitParams = {}): Promise<NativeInitResult> {
    return this.request<NativeInitResult>('init', params, { timeoutMs: Math.max(this.defaultTimeoutMs, 15_000) });
  }

  applyOverlay(ops: readonly NativePaintOp[]): Promise<{ readonly applied: number; readonly activeCount: number }> {
    return this.request('overlay/apply', { ops });
  }

  overlayBounds(): Promise<NativeOverlayInfo> {
    return this.request<NativeOverlayInfo>('overlay/bounds', {});
  }

  overlayControl(req: NativeOverlayControlRequest): Promise<NativeOverlayInfo> {
    return this.request<NativeOverlayInfo>('overlay/control', req);
  }

  snapshot(params: NativeSnapshotParams = {}): Promise<NativeSnapshotResult> {
    return this.request<NativeSnapshotResult>('sense/snapshot', params);
  }

  uia(params: { maxDepth?: number; maxNodes?: number; rootHwnd?: number } = {}): Promise<NativeUiaResult> {
    return this.request<NativeUiaResult>('sense/uia', params);
  }

  ocr(params: { rect?: NativeRect; mode?: 'primary' | 'monitor' | 'window'; monitorIndex?: number; hwnd?: number; timeoutMs?: number } = {}): Promise<NativeOcrResult> {
    return this.request<NativeOcrResult>('sense/ocr', params);
  }

  /** Zero-API local eye-dwell ROI warm (issue #37): UIA + Windows OCR + background sample. */
  sensePrewarm(params: NativePrewarmRequest = {}): Promise<NativeRoiPreheat> {
    return this.request<NativeRoiPreheat>('sense/prewarm', params);
  }

  registerHotkeys(hotkeys: readonly NativeHotkeySpec[]): Promise<{ readonly registered: readonly NativeHotkeyRegistration[] }> {
    return this.request('hotkey/register', { hotkeys });
  }

  pollHotkeys(): Promise<{ readonly events: readonly NativeHotkeyEvent[] }> {
    return this.request('hotkey/poll', {});
  }

  executeAction(action: NativeActionOp, options: NativeActionExecOptions = {}): Promise<NativeActionResult> {
    const params: Record<string, unknown> = { action };
    if (options.preview !== undefined) params['preview'] = options.preview;
    if (options.permissionMode !== undefined) params['permissionMode'] = options.permissionMode;
    if (options.confirmed !== undefined) params['confirmed'] = options.confirmed;
    return this.request<NativeActionResult>('act/execute', params);
  }

  rollback(id?: string): Promise<NativeRollbackReport> {
    return this.request<NativeRollbackReport>('act/rollback', id === undefined ? {} : { id });
  }

  pollInput(): Promise<{
    readonly signals: readonly NativeOverrideSignal[];
    readonly nacks?: readonly NativeInputNack[];
    readonly cancelledStreams?: readonly string[];
    readonly abortedOps?: number;
  }> {
    return this.request('input/poll', {});
  }

  aiStatus(): Promise<NativeAiStatus> {
    return this.request<NativeAiStatus>('ai/status', {});
  }

  aiLoadModel(modelId: string, modelPath: string): Promise<{ readonly modelId: string; readonly loadedModels: readonly string[] }> {
    return this.request('ai/load-model', { modelId, modelPath });
  }

  /** Offline ONNX graph contract check; does not load the model into the backend. */
  aiValidateModel(modelId: string, modelPath: string): Promise<NativeAiModelValidation> {
    return this.request<NativeAiModelValidation>('ai/validate-model', { modelId, modelPath });
  }

  aiGaze(frame: NativeAiFrame, tsMs?: number): Promise<NativeAiGazeResult> {
    const params: Record<string, unknown> = { frame };
    if (tsMs !== undefined) params['tsMs'] = tsMs;
    return this.request<NativeAiGazeResult>('ai/gaze', params);
  }

  aiSegment(frame: NativeAiFrame, points: readonly NativeAiPointPrompt[]): Promise<NativeAiSegmentationResult> {
    return this.request<NativeAiSegmentationResult>('ai/segment', { frame, points });
  }

  aiElements(sourceWidth: number, sourceHeight: number, detections: readonly NativeAiRawDetection[]): Promise<NativeAiElementsResult> {
    return this.request<NativeAiElementsResult>('ai/elements', { sourceWidth, sourceHeight, detections });
  }

  aiAsrStart(vocab: readonly string[], speechRmsThreshold?: number): Promise<{ readonly active: boolean; readonly backend?: string; readonly libraryVersion?: string }> {
    const params: Record<string, unknown> = { vocab };
    if (speechRmsThreshold !== undefined) params['speechRmsThreshold'] = speechRmsThreshold;
    return this.request('ai/asr/start', params);
  }

  aiAsrPush(pcmBase64: string, flush = false): Promise<NativeAiAsrResult> {
    return this.request<NativeAiAsrResult>('ai/asr/push', { pcmBase64, flush });
  }

  // ---- P3 surface anchoring (issue #35) ---------------------------------

  /** Live Z-order / foreground snapshot for one anchored HWND. */
  anchorSnapshot(
    hwnd: number,
    policy?: 'on_foreground' | 'follow_surface',
  ): Promise<NativeAnchorSnapshot> {
    return this.request<NativeAnchorSnapshot>('anchor/snapshot', {
      hwnd,
      ...(policy ? { policy } : {}),
    });
  }

  /** Starts/stops the WinEvent hook (foreground / minimize / location changes). */
  anchorWatch(enable = true): Promise<{ readonly watching: boolean }> {
    return this.request('anchor/watch', { enable });
  }

  /** Drains WinEvent callbacks since the previous poll. */
  anchorPoll(): Promise<{ readonly events: readonly NativeAnchorEvent[] }> {
    return this.request('anchor/poll', {});
  }

  // ---- P3-2: whitelisted in-game overlay (hudhook) ------------------------

  /** Current game-overlay hook state (whitelist, dll path, attach session). */
  hookStatus(): Promise<NativeHookStatus> {
    return this.request('hook/status', {});
  }

  /** Injects the overlay DLL into a whitelisted process; fails closed otherwise. */
  hookAttach(processName: string): Promise<NativeHookStatus> {
    return this.request('hook/attach', { processName });
  }

  /** Publishes HUD content through the shared overlay state mapping. */
  hookOverlay(
    enabled: boolean,
    text?: string,
    box?: readonly [number, number, number, number],
  ): Promise<{ readonly enabled: boolean; readonly textLength: number }> {
    return this.request('hook/overlay', {
      enabled,
      ...(text === undefined ? {} : { text }),
      ...(box === undefined ? {} : { box }),
    });
  }

  /** Signals the injected DLL to eject and releases the shared overlay state. */
  hookDetach(): Promise<NativeHookStatus> {
    return this.request('hook/detach', {});
  }

  // ---- issue #37/#40: zero-copy frames, L0 paint, streaming paint --------

  frameCreate(width: number, height: number, stride?: number): Promise<NativeSharedFrameHandle> {
    return this.request('frame/create', {
      width,
      height,
      ...(stride === undefined ? {} : { stride }),
    });
  }

  /**
   * Duplicates a live frame's section handle into another process (`pid`)
   * via `DuplicateHandle`; that peer can `MapViewOfFile` the same pixels
   * without any Base64 or chunk copy. Fail-closed on unknown frame / bad pid.
   */
  frameDuplicate(frameId: string, pid: number): Promise<NativeSharedFrameHandle> {
    return this.request('frame/duplicate', { frameId, pid });
  }

  /**
   * Hashes the live pixels of a frame inside the daemon (FNV-1a 64) without
   * copying them over IPC — used to prove a peer mapper observes the same bytes.
   */
  frameProbe(frameId: string): Promise<NativeFrameProbe> {
    return this.request('frame/probe', { frameId });
  }

  frameClose(frameId: string): Promise<{ readonly closed: boolean }> {
    return this.request('frame/close', { frameId });
  }

  frameCount(): Promise<{ readonly count: number }> {
    return this.request('frame/count', {});
  }

  paintL0Glow(rect: NativeRect, tsMs?: number): Promise<NativeL0GlowResult> {
    return this.request('paint/l0-glow', {
      rect,
      ...(tsMs === undefined ? {} : { tsMs }),
    });
  }

  paintStream(
    streamId: string,
    phase: 'begin' | 'delta' | 'ready' | 'cancelled',
    op?: PaintOp,
    tsMs?: number,
  ): Promise<NativePaintStreamResult> {
    return this.request('paint/stream', {
      streamId,
      phase,
      ...(op === undefined ? {} : { op }),
      ...(tsMs === undefined ? {} : { tsMs }),
    });
  }

  status(): Promise<Record<string, unknown>> {
    return this.request('status', {});
  }

  // ---- shutdown / teardown ------------------------------------------------

  /**
   * Graceful shutdown: sends `shutdown`, waits for the reply, then for the child to exit;
   * kills the child if it does not exit within `timeoutMs`. Never rejects.
   */
  async shutdown(timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<NativeExitInfo | null> {
    if (this._state === 'closed' || this._state === 'failed') return this.exitInfo;
    if (this._state === 'idle' || this.child === null) {
      this._state = 'closed';
      return null;
    }
    const child = this.child;
    this._state = 'closing';
    this.expectedExit = true;
    const exitPromise = this.waitForExit(timeoutMs);
    try {
      await this.request<{ stopped: boolean }>('shutdown', {}, { timeoutMs });
    } catch {
      // The daemon may close stdout before/without replying; teardown continues regardless.
    }
    try {
      child.stdin?.end?.();
    } catch {
      // ignore
    }
    let info = await exitPromise;
    if (info === null && this.exitInfo === null) {
      try {
        child.kill();
      } catch {
        // ignore
      }
      info = await this.waitForExit(Math.min(timeoutMs, 1_000));
    }
    const finalInfo = info ?? this.exitInfo;
    this.finishClosed(finalInfo);
    return finalInfo;
  }

  /** Forceful teardown without waiting for the daemon. Rejects in-flight requests. */
  close(reason = 'client closed'): void {
    if (this._state === 'closed' || this._state === 'idle') {
      this._state = 'closed';
      return;
    }
    const err = new NativeLayer1Error('CLIENT_CLOSED', reason);
    if (this.exitError === null) this.exitError = err;
    this.expectedExit = true;
    const child = this.child;
    this.failAllPending(err);
    try {
      child?.stdin?.end?.();
      child?.kill();
    } catch {
      // ignore
    }
    if (this.exitInfo === null) this.exitInfo = { code: null, signal: null, expected: true };
    this._state = 'closed';
    this.resolveExitWaiters(this.exitInfo);
  }

  // ---- internals ----------------------------------------------------------

  private waitForExit(timeoutMs: number): Promise<NativeExitInfo | null> {
    if (this.exitInfo !== null) return Promise.resolve(this.exitInfo);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(null);
      }, timeoutMs);
      this.exitWaiters.push((info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  private resolveExitWaiters(info: NativeExitInfo): void {
    const waiters = this.exitWaiters;
    this.exitWaiters = [];
    for (const w of waiters) w(info);
  }

  private finishClosed(info: NativeExitInfo | null): void {
    if (this._state === 'closed' || this._state === 'failed') return;
    this._state = 'closed';
    this.exitInfo = info ?? this.exitInfo ?? { code: null, signal: null, expected: true };
    this.failAllPending(
      new NativeLayer1Error('PROCESS_EXITED', `native process exited during shutdown (code ${String(this.exitInfo.code)})`),
    );
    this.resolveExitWaiters(this.exitInfo);
  }

  private rememberExpired(id: NativeRequestId): void {
    this.expiredIds.add(id);
    if (this.expiredIds.size > this.maxExpiredIds) {
      const oldest = this.expiredIds.values().next().value;
      if (oldest !== undefined) this.expiredIds.delete(oldest);
    }
  }

  private onStdoutChunk(chunk: Buffer | string): void {
    if (typeof chunk === 'string') {
      this.stdoutBuffer += chunk;
    } else {
      this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    }
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this.stdoutBuffer.slice(0, idx);
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (this._state === 'ready' || this._state === 'closing') this.onLine(line);
      if (this._state === 'closed' || this._state === 'failed') return;
    }
    if (this.stdoutBuffer.length > this.maxLineBytes) {
      this.protocolFailure(
        new NativeLayer1Error('PROTOCOL_ERROR', `stdout line exceeded ${this.maxLineBytes} bytes without a newline`),
      );
    }
  }

  private onStderrChunk(chunk: Buffer | string): void {
    this.stderrBuffer += typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk);
    let idx: number;
    while ((idx = this.stderrBuffer.indexOf('\n')) !== -1) {
      const line = this.stderrBuffer.slice(0, idx).replace(/\r$/, '');
      this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
      if (line.length > 0) this.onDiagnostic?.(line);
    }
  }

  /** Handles one complete NDJSON response line. Fail-closed on anything unexpected. */
  private onLine(rawLine: string): void {
    const line = rawLine.trim();
    if (line.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.protocolFailure(
        new NativeLayer1Error('PROTOCOL_ERROR', `malformed JSON from native daemon: ${(err as Error).message}`),
      );
      return;
    }
    if (!isRecord(parsed)) {
      this.protocolFailure(new NativeLayer1Error('PROTOCOL_ERROR', 'native response is not a JSON object'));
      return;
    }
    const id = parsed['id'];
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      this.protocolFailure(new NativeLayer1Error('PROTOCOL_ERROR', `native response has invalid id ${JSON.stringify(id)}`));
      return;
    }
    if (!this.pending.has(id)) {
      // Unknown id: either a late reply to an already-timed-out request (dropped), or corruption.
      if (this.expiredIds.has(id)) {
        this.expiredIds.delete(id);
        return;
      }
      this.protocolFailure(new NativeLayer1Error('PROTOCOL_ERROR', `native response has unknown id ${id}`, id));
      return;
    }
    const p = this.pending.get(id);
    if (!p) return;
    const ok = parsed['ok'];
    if (typeof ok !== 'boolean') {
      this.protocolFailure(new NativeLayer1Error('PROTOCOL_ERROR', `native response ${id} is missing boolean "ok"`, id));
      return;
    }
    if (!ok) {
      const error = parsed['error'];
      let code = 'NATIVE_ERROR';
      let message = 'native daemon reported an unspecified error';
      if (isRecord(error)) {
        if (typeof error['code'] === 'string' && error['code'].length > 0) code = error['code'];
        if (typeof error['message'] === 'string') message = error['message'];
      }
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new NativeLayer1Error(code, message, id));
      return;
    }
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(parsed['result']);
  }

  private protocolFailure(err: NativeLayer1Error): void {
    if (this._state === 'failed' || this._state === 'closed') return;
    this._state = 'failed';
    this.exitError = err;
    this.failAllPending(err);
    const child = this.child;
    this.child = null;
    this.expectedExit = true;
    try {
      child?.kill();
    } catch {
      // ignore
    }
    this.exitInfo = { code: null, signal: null, expected: false };
    this.resolveExitWaiters(this.exitInfo);
  }

  private failClosed(err: NativeLayer1Error): void {
    this._state = 'failed';
    this.exitError = err;
    this.exitInfo = { code: null, signal: null, expected: false };
    this.failAllPending(err);
    this.resolveExitWaiters(this.exitInfo);
  }

  private failAllPending(err: NativeLayer1Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const p of entries) {
      clearTimeout(p.timer);
      p.reject(new NativeLayer1Error(err.code, err.message, p.id));
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, errorOverride: NativeLayer1Error | null): void {
    this.child = null;
    const expected = this.expectedExit;
    this.exitInfo = { code, signal, expected };
    const wasClosing = this._state === 'closing';
    if (this._state === 'failed') {
      this.resolveExitWaiters(this.exitInfo);
      return;
    }
    this._state = 'closed';
    const err =
      errorOverride ??
      new NativeLayer1Error(
        'PROCESS_EXITED',
        expected
          ? `native daemon is not running (exited with code ${String(code)}${wasClosing ? ' during shutdown' : ''})`
          : `native daemon exited unexpectedly (code ${String(code)}, signal ${String(signal)})`,
      );
    if (this.exitError === null) this.exitError = err;
    this.failAllPending(err);
    this.resolveExitWaiters(this.exitInfo);
    this.onExitCb?.(this.exitInfo);
  }
}
