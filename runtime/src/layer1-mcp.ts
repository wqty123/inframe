import './env-compat.js';
import type {
  NewtypeRuntimeOptions,
  NewtypeMcpHttpServerHandle,
  NewtypeMcpStdioServerHandle,
  LocalSlaObservation,
} from './bridge.js';
import {
  NewtypeRuntime,
  compileLanguagePolicyPrompt,
  startNewtypeMcpHttpServer,
  startNewtypeMcpStdioServer,
  type NewtypeMcpServerOptions,
} from './bridge.js';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GazeSidecar } from './gaze-sidecar.js';
import { NewtypeSettingsStore, type NewtypeSettingKey, type NewtypeSettingsLiveApplier } from './settings.js';
import { FileAnchorStore } from './file-anchor-store.js';
import type { WebNodeProjectionLayout } from './web-mv3/structure.js';

function isBareCommand(executable: string): boolean {
  return !/[\\/]/.test(executable);
}

/** A bare command is resolved through PATH by spawn; existsSync() only applies to
 * explicit file paths. Probe commands once so a missing PATH python fails closed here
 * instead of silently disabling the sidecar (issue #68). */
const pythonAvailabilityCache = new Map<string, boolean>();

export function eyetraxPythonAvailable(pythonExe: string): boolean {
  const cached = pythonAvailabilityCache.get(pythonExe);
  if (cached !== undefined) return cached;
  if (!isBareCommand(pythonExe)) {
    const available = existsSync(pythonExe);
    pythonAvailabilityCache.set(pythonExe, available);
    return available;
  }
  try {
    const probe = spawnSync(pythonExe, ['--version'], {
      stdio: 'ignore',
      timeout: 1_000,
      windowsHide: true,
    });
    const available = !probe.error && probe.status === 0;
    pythonAvailabilityCache.set(pythonExe, available);
    return available;
  } catch {
    pythonAvailabilityCache.set(pythonExe, false);
    return false;
  }
}

/** Async availability probe (issue #106/#112): startup must not block the event loop
 * for up to 1s per candidate interpreter while the gaze sidecar is merely optional. */
/** Issue #153: `--version` only proves python runs; the sidecar also needs the EyeTrax
 * package importable. Probe the actual requirement once so a bare python without
 * eyetrax fails closed instead of spawning a sidecar that immediately dies. */
export const EYETRAX_PYTHON_PROBE_ARGS: readonly string[] = [
  '-c',
  "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('eyetrax') else 1)",
];

/** Single-flight cache for the async EyeTrax probe, keyed by interpreter. Kept separate
 * from the sync `--version` cache above: a runnable python is not necessarily an
 * EyeTrax-capable python. */
const eyetraxProbeCache = new Map<string, Promise<boolean>>();
let eyetraxProbeOverride: ((pythonExe: string) => Promise<boolean>) | null = null;

/** Test seam: replace the spawn-backed async probe and clear cached results. */
export function setEyetraxPythonProbeForTests(
  probe: ((pythonExe: string) => Promise<boolean>) | null,
): void {
  eyetraxProbeOverride = probe;
  eyetraxProbeCache.clear();
}

export function eyetraxPythonAvailableAsync(pythonExe: string): Promise<boolean> {
  const cached = eyetraxProbeCache.get(pythonExe);
  if (cached) return cached;
  const probe = eyetraxProbeOverride
    ? Promise.resolve().then(() => eyetraxProbeOverride!(pythonExe))
    : isBareCommand(pythonExe) || existsSync(pythonExe)
      // An explicit existing interpreter (e.g. a venv python path) is only
      // 'available' when it can actually import eyetrax: otherwise startup would
      // spawn a sidecar that crashes. A missing explicit path still fails closed
      // without spawning. Both cases share the single-flight probe cache above.
      ? probeEyetraxPythonCommand(pythonExe)
      : Promise.resolve(false);
  // Cache synchronously (before any await) so concurrent callers share one probe and
  // a failed/timed-out probe is only paid once per interpreter. Probe errors degrade
  // to unavailable rather than rejecting startup.
  const settledProbe = probe.catch(() => false);
  eyetraxProbeCache.set(pythonExe, settledProbe);
  return settledProbe;
}

function probeEyetraxPythonCommand(pythonExe: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn> | null = null;
    const finish = (available: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(available);
    };
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // best-effort probe cleanup
      }
      finish(false);
    }, 1_000);
    timer.unref();
    try {
      child = spawn(pythonExe, [...EYETRAX_PYTHON_PROBE_ARGS], { stdio: 'ignore', windowsHide: true });
    } catch {
      finish(false);
      return;
    }
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
  });
}

function eyetraxVenvCandidates(cwd: string): string[] {
  // A checkout can keep its interpreter in a local/project .venv (or plain
  // venv) at any level between the installed module and the repo root, in
  // addition to the legacy repo-adjacent eyetrax-venv. The list is fixed and
  // bounded; existence is checked before any (async, one-shot) probe spawn.
  const roots = [cwd, join(cwd, '..'), join(cwd, '..', '..'), join(cwd, '..', '..', '..')];
  const envNames = ['.venv', 'venv', 'eyetrax-venv'];
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const envName of envNames) {
      const envDir = join(root, envName);
      const paths = process.platform === 'win32'
        ? [join(envDir, 'Scripts', 'python.exe')]
        : [join(envDir, 'bin', 'python'), join(envDir, 'bin', 'python3')];
      for (const candidate of paths) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        candidates.push(candidate);
      }
    }
  }
  return candidates;
}

/** Locate a python interpreter with EyeTrax installed without hardcoding any machine
 * path (issue #67 P1): explicit env var wins, then a repo-adjacent venv, then PATH. */
export function probeEyetraxPython(cwd = process.cwd()): string {
  for (const candidate of eyetraxVenvCandidates(cwd)) {
    if (existsSync(candidate)) return candidate;
  }
  const commands = process.platform === 'win32' ? ['python.exe', 'python', 'py'] : ['python3', 'python'];
  for (const command of commands) {
    if (eyetraxPythonAvailable(command)) return command;
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
}

export async function probeEyetraxPythonAsync(cwd = process.cwd()): Promise<string> {
  // Startup probe order: a PATH python that actually imports EyeTrax is the
  // default, and a local/project virtualenv is the fallback when the default is
  // missing (or runnable but not EyeTrax-capable). Every probe is the async,
  // single-flight, 1s-timeout path and only existing explicit candidates are
  // spawned: a fixed, bounded list (no unbounded child-process fan-out and no
  // spawnSync/blocking syscall on the startup path).
  const commands = process.platform === 'win32' ? ['python.exe', 'python', 'py'] : ['python3', 'python'];
  for (const command of commands) {
    if (await eyetraxPythonAvailableAsync(command)) return command;
  }
  for (const candidate of eyetraxVenvCandidates(cwd)) {
    if (!existsSync(candidate)) continue;
    if (await eyetraxPythonAvailableAsync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
}

export interface EyetraxScreenSize {
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
}

/** Validate an EyeTrax status payload's screen fields before they touch gaze
 * coordinate scaling. Both dimensions are required finite numbers > 0; malformed
 * origin fields fall back to 0 independently. Returns null to mean ignore the
 * whole screen update (never partially replace an already-valid screen size). */
export function eyetraxScreenSizeFromStatus(detail: unknown): EyetraxScreenSize | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const record = detail as Record<string, unknown>;
  const width = record.screenWidth;
  const height = record.screenHeight;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return null;
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null;
  const rawOriginX = record.screenOriginX;
  const rawOriginY = record.screenOriginY;
  return {
    width,
    height,
    originX: typeof rawOriginX === 'number' && Number.isFinite(rawOriginX) ? rawOriginX : 0,
    originY: typeof rawOriginY === 'number' && Number.isFinite(rawOriginY) ? rawOriginY : 0,
  };
}

/** Apply a validated status screen size to the connector (false = ignored). */
export function applyEyetraxScreenSizeStatus(
  connector: { setGazeScreenSize(width: number, height: number, originX: number, originY: number): void } | null | undefined,
  detail: unknown,
): boolean {
  if (!connector || typeof connector.setGazeScreenSize !== 'function') return false;
  const size = eyetraxScreenSizeFromStatus(detail);
  if (!size) return false;
  connector.setGazeScreenSize(size.width, size.height, size.originX, size.originY);
  return true;
}
import {
  Layer1ChildSessionBridge,
  Layer1RuntimeActionDriver,
  Layer1RuntimeConnector,
  WindowsLayer1IpcClient,
  type NativeObserveRequest,
  type WindowsLayer1IpcClientOptions,
} from './native-layer1.js';
import type { BackdropSynthesisResult, PaintImageSource, Rect } from './types.js';

type Layer1RoiCaptureClient = Pick<WindowsLayer1IpcClient, 'captureRoi'>;
type Layer1BackdropSynthesisClient = Pick<WindowsLayer1IpcClient, 'synthesizeBackdrop'>;

/**
 * Issue #153: ROI captures can move large bgra8 shared-memory descriptors. Route them
 * over the independent background pipe (already used for observe/segment) so the
 * control pipe stays free for paintSink, actionDriver and inputSequence. Falls back to
 * the control client when no separate background client is available.
 */
export function createLayer1CaptureRoi(
  controlClient: Layer1RoiCaptureClient,
  backgroundClient?: Layer1RoiCaptureClient,
): (roi: Rect) => Promise<PaintImageSource> {
  return async (roi: Rect): Promise<PaintImageSource> => {
    const captureClient = backgroundClient && typeof backgroundClient.captureRoi === 'function'
      ? backgroundClient
      : controlClient;
    const image = await captureClient.captureRoi(roi);
    if (image.format !== 'bgra8') throw new Error(`unsupported portal capture format: ${image.format}`);
    return { ...image, format: 'bgra8' };
  };
}

/** #374 P-4: route clean-backdrop synthesis over the background pipe when present. */
export function createLayer1BackdropSynthesis(
  controlClient: Layer1BackdropSynthesisClient,
  backgroundClient?: Layer1BackdropSynthesisClient,
): (image: PaintImageSource, bbox: Rect, textureTile: boolean) => Promise<BackdropSynthesisResult> {
  return async (image: PaintImageSource, bbox: Rect, textureTile: boolean): Promise<BackdropSynthesisResult> => {
    const client = backgroundClient && typeof backgroundClient.synthesizeBackdrop === 'function'
      ? backgroundClient
      : controlClient;
    return client.synthesizeBackdrop(image, bbox, textureTile);
  };
}

/** Round39 ADR-8: production local-SLA diagnostics stay bounded. */
export const LOCAL_SLA_OBSERVATION_RING_CAPACITY = 32;

/**
 * Fixed-capacity chronological ring for local SLA observations. Pushing past the
 * capacity overwrites the oldest item in O(1); `snapshot()` returns oldest->newest
 * copies so diagnostics never retain an unbounded observation history.
 */
export class BoundedLocalSlaObservationRing<T = LocalSlaObservation> {
  private readonly items: Array<T | undefined>;
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number = LOCAL_SLA_OBSERVATION_RING_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error(`BoundedLocalSlaObservationRing capacity must be a positive integer, got ${capacity}`);
    }
    this.items = new Array<T | undefined>(capacity);
  }

  get length(): number {
    return this.count;
  }

  push(item: T): void {
    const index = (this.head + this.count) % this.capacity;
    this.items[index] = item;
    if (this.count < this.capacity) {
      this.count += 1;
    } else {
      this.head = (this.head + 1) % this.capacity;
    }
  }

  snapshot(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.count; i += 1) {
      out.push(this.items[(this.head + i) % this.capacity] as T);
    }
    return out;
  }

  clear(): void {
    this.items.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

export interface Layer1McpRuntimeOptions {
  /** Automatic L0 glints/cognitive hints; validation harnesses disable for deterministic pixels. */
  readonly reflexInk?: boolean;
  readonly gaze?: boolean;
  /** Round70: override/initial value for the gaze sidecar (settings/env apply when omitted). */
  readonly gazeSidecarEnabled?: boolean;
  /** Round70: injectable local persisted settings store (tests / custom data dir). */
  readonly settingsStore?: NewtypeSettingsStore;
  readonly runtime?: NewtypeRuntimeOptions;
  readonly client?: WindowsLayer1IpcClientOptions;
  readonly server?: Omit<NewtypeMcpServerOptions, 'actionDriver' | 'paintSink'>;
  readonly transport?: 'http' | 'stdio';
  readonly host?: string;
  readonly port?: number;
  readonly path?: `/${string}`;
  readonly pollMs?: number;
  readonly observe?: NativeObserveRequest;
  readonly validateConnection?: boolean;
  /** #342: optional CSS-pixel layout for the settings-driven web-mv3 loopback listener. */
  readonly webMv3BridgeLayout?: WebNodeProjectionLayout;
}

export interface Layer1McpRuntimeHandle {
  readonly runtime: NewtypeRuntime;
  readonly client: WindowsLayer1IpcClient;
  readonly connector: Layer1RuntimeConnector;
  readonly transport: 'http' | 'stdio';
  readonly url?: string;
  /** Round70: on-demand loopback settings page URL (HTTP transport only). */
  readonly settingsUrl?: string;
  /** Round70: local persistent settings source (in-memory snapshot + change seam). */
  readonly settingsStore: NewtypeSettingsStore;
  /** #237: production file-anchor store, rooted beside the unified settings file. */
  readonly fileAnchorStore: NewtypeRuntime['fileAnchorStore'];
  /** #237: production blank-desktop launcher, enabled from the ambientTyping setting. */
  readonly ambientDesktopLauncher: NewtypeRuntime['ambientDesktopLauncher'];
  /** #156/#237: production developer F12 annotation builder. */
  readonly developerAnnotationBuilder: NewtypeRuntime['developerAnnotationBuilder'];
  /** Round39 ADR-8: bounded (32) oldest->newest diagnostics ring of local SLA samples. */
  readonly localSlaObservations: BoundedLocalSlaObservationRing<LocalSlaObservation>;
  /** #342: settings-driven optional web-mv3 loopback listener (null when disabled). */
  readonly webMv3Bridge: NewtypeRuntime['webMv3Bridge'];
  /** ADR-15d: cumulative capture-stream consumption summary for diagnostics. */
  readonly captureStreamSummary: Layer1RuntimeConnector['captureStreamSummary'];
  close(): Promise<void>;
}

/**
 * Starts the complete local runtime stack against an already-running `win-layer1` daemon:
 * native observation polling, gaze/ASR attention ingestion, native overlay paint forwarding,
 * prepared-action execution, and the official MCP transport.
 */
export async function startLayer1McpRuntime(
  options: Layer1McpRuntimeOptions = {},
): Promise<Layer1McpRuntimeHandle> {
  const localSlaObservations = new BoundedLocalSlaObservationRing<LocalSlaObservation>(
    LOCAL_SLA_OBSERVATION_RING_CAPACITY,
  );
  const callerLocalSlaObserver = options.server?.onLocalSlaObservation;
  // Round70: one cached settings load at startup; env still overrides the file.
  const settingsStore = options.settingsStore ?? new NewtypeSettingsStore({ env: process.env });
  const initialSettings = settingsStore.snapshot().settings;
  const gazeEnabled = options.gaze ?? initialSettings.gazeEnabled;
  const reflexInkEnabled = options.reflexInk ?? initialSettings.reflexInkEnabled;
  const sidecarEnabled = options.gazeSidecarEnabled ?? initialSettings.gazeSidecarEnabled;
  const envLanguagePolicyPrompt = options.runtime?.languagePolicy === undefined
    && options.runtime?.languagePolicyPrompt === undefined
    ? process.env.NEWTYPE_LANGUAGE_POLICY
    : undefined;
  const envLanguagePolicy = envLanguagePolicyPrompt !== undefined && envLanguagePolicyPrompt.trim().length > 0
    ? compileLanguagePolicyPrompt(envLanguagePolicyPrompt)
    : null;
  // #237/#156 production wiring: every default runtime owns a durable
  // file-anchor store beside its settings and a developer annotation builder;
  // ambient desktop typing is enabled from the same persisted setting.
  const fileAnchorStore = options.runtime?.fileAnchorStore
    ?? new FileAnchorStore({ filePath: join(dirname(settingsStore.filePath), 'file-anchors.json') });
  const ambientLauncherOption = options.runtime?.ambientDesktopLauncher !== undefined
    ? options.runtime.ambientDesktopLauncher
    : initialSettings.ambientTyping;
  const runtime = new NewtypeRuntime({
    ...options.runtime,
    fileAnchorStore,
    ambientDesktopLauncher: ambientLauncherOption,
    ...(envLanguagePolicy !== null ? { languagePolicy: envLanguagePolicy } : {}),
    permissionMode: options.runtime?.permissionMode ?? initialSettings.permissionMode,
    // #342: optional settings-driven loopback listener; empty/invalid stays fail-closed.
    webMv3BridgeUrl: initialSettings.webMv3BridgeUrl,
    ...(options.webMv3BridgeLayout !== undefined ? { webMv3BridgeLayout: options.webMv3BridgeLayout } : {}),
  });
  await runtime.start();
  const client = new WindowsLayer1IpcClient(options.client);
  // Independent background connection (issue #93): the daemon accepts concurrent pipe
  // instances — sensing traffic (long-poll observe, gaze prewarm OCR, portal refresh)
  // gets its own so a 100-500ms OCR inference can never head-of-line block a model's
  // paint/act call sitting behind it on the control connection.
  const backgroundClient = new WindowsLayer1IpcClient(options.client);
  const connector = new Layer1RuntimeConnector(runtime, client, {
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.observe !== undefined ? { observe: options.observe } : {}),
    reflexInk: reflexInkEnabled,
    gaze: gazeEnabled,
  }, backgroundClient);
  runtime.setSpatialOverlayListener(async (op) => {
    // Listener failures must not escape as unhandled rejections out of the runtime's
    // restoration chain (issue #106/#112).
    try {
      const prepared = await connector.preparePaintOp(op);
      await connector.paintNativeOnly(prepared);
    } catch (error) {
      console.error(`[layer1-mcp] spatial overlay sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  let transportHandle: NewtypeMcpHttpServerHandle | NewtypeMcpStdioServerHandle | null = null;
  let gazeSidecar: GazeSidecar | null = null;
  let detachLiveSettings: (() => void) | null = null;
  // Round76: persisted POST /api/settings hot-applies the switches that have a
  // real active runtime consumer. Unsupported switches stay restartRequired.
  // #237: ambientTyping is hot-applied through the Layer 1 control plane and is
  // acknowledged only when the native gate returns the requested enabled state.
  const liveSettingsApplier: NewtypeSettingsLiveApplier = async (event) => {
    const applied: NewtypeSettingKey[] = [];
    for (const key of event.changedFields) {
      if (key === 'gazeEnabled') {
        connector.setGazeEnabled(event.next.settings.gazeEnabled);
        applied.push(key);
      } else if (key === 'reflexInkEnabled') {
        connector.setReflexInkEnabled(event.next.settings.reflexInkEnabled);
        applied.push(key);
      } else if (key === 'ambientTyping') {
        const enabled = event.next.settings.ambientTyping;
        try {
          const status = await client.setAmbientTypingEnabled(enabled);
          if (status !== null && status.enabled === enabled) {
            applied.push(key);
            runtime.setAmbientDesktopLauncherEnabled(enabled);
          } else {
            console.warn(`[layer1-mcp] ambientTyping hot-apply failed (enabled=${enabled}); Layer 1 unavailable or rejected the change; restartRequired stays true`);
          }
        } catch (error) {
          console.warn(`[layer1-mcp] ambientTyping hot-apply failed (enabled=${enabled}); ${error instanceof Error ? error.message : String(error)}; restartRequired stays true`);
        }
      } else if (key === 'overlayCaptureVisible') {
        const enabled = event.next.settings.overlayCaptureVisible;
        try {
          const status = await client.setOverlayCaptureVisible(enabled);
          if (status === enabled) applied.push(key);
          else console.warn(`[layer1-mcp] overlayCaptureVisible hot-apply failed (enabled=${enabled}); Layer 1 unavailable or rejected the change; restartRequired stays true`);
        } catch (error) {
          console.warn(`[layer1-mcp] overlayCaptureVisible hot-apply failed (enabled=${enabled}); ${error instanceof Error ? error.message : String(error)}; restartRequired stays true`);
        }
      } else if (key === 'webMv3BridgeUrl') {
        try {
          await runtime.setWebMv3BridgeUrl(event.next.settings.webMv3BridgeUrl);
          applied.push(key);
        } catch (error) {
          console.warn(`[layer1-mcp] webMv3BridgeUrl live-apply failed: ${error instanceof Error ? error.message : String(error)}; restartRequired stays true`);
        }
      } else if (key === 'permissionMode') {
        runtime.executor.setPermissionMode(event.next.settings.permissionMode);
        applied.push(key);
      }
    }
    return applied;
  };
  detachLiveSettings = settingsStore.setLiveApplier(liveSettingsApplier);
  const sidecarDisabled = !gazeEnabled || !sidecarEnabled
    || process.env.NEWTYPE_GAZE_SIDECAR === '0' || options.gaze === false;
  try {
    if (options.validateConnection ?? true) {
      await client.aiStatus();
    }
    // #237: the native ambient gate starts disabled from env. Apply the persisted
    // ambientTyping setting once at startup through the validated wire client so a
    // saved/hot-applied toggle survives a runtime restart. A missing older daemon is
    // reported loudly; the rest of the runtime still boots.
    try {
      const initialAmbientStatus = await client.setAmbientTypingEnabled(initialSettings.ambientTyping);
      if (initialAmbientStatus === null || initialAmbientStatus.enabled !== initialSettings.ambientTyping) {
        console.warn(`[layer1-mcp] ambientTyping initial sync failed (enabled=${initialSettings.ambientTyping}); Layer 1 ambient control unavailable or rejected the setting`);
      }
    } catch (error) {
      console.warn(`[layer1-mcp] ambientTyping initial sync failed (enabled=${initialSettings.ambientTyping}); ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const initialCapture = await client.setOverlayCaptureVisible(initialSettings.overlayCaptureVisible);
      if (initialCapture !== initialSettings.overlayCaptureVisible) {
        console.warn(`[layer1-mcp] overlayCaptureVisible initial sync failed (enabled=${initialSettings.overlayCaptureVisible}); Layer 1 unavailable or rejected the setting`);
      }
    } catch (error) {
      console.warn(`[layer1-mcp] overlayCaptureVisible initial sync failed (enabled=${initialSettings.overlayCaptureVisible}); ${error instanceof Error ? error.message : String(error)}`);
    }
    connector.startPolling();

    // EyeTrax gaze sidecar (issue #65 locked selection, MIT). Activation requires:
    // opt-out not set, a python interpreter with eyetrax installed, and the sidecar script.
    // Calibration is upstream-owned: run eyetrax_calibrate.py once; the persisted model is
    // picked up automatically. No hand-rolled calibration glue exists anywhere anymore.
    if (!sidecarDisabled) {
      // Module-anchored resolution (issue #86): MCP hosts (Claude Desktop,
      // Cursor, ACP clients) launch this server with arbitrary working
      // directories — probing relative to process.cwd() silently disabled eye
      // tracking with zero diagnostics. Resolve against import.meta.url like
      // every other module asset instead.
      const moduleDir = fileURLToPath(new URL('.', import.meta.url));
      // The compiled file lives at dist/src/layer1-mcp.js in the repo layout but
      // flattening/packaging can shift the relative depth — probe upward.
      // Refs #373: check scriptExists BEFORE probeEyetraxPythonAsync so an installation
      // without eyetrax_sidecar.py skips interpreter discovery & subprocess probes entirely.
      const scriptCandidates = [
        join(moduleDir, '..', '..', '..', 'native', 'win-layer1', 'scripts', 'eyetrax_sidecar.py'),
        join(moduleDir, '..', '..', 'native', 'win-layer1', 'scripts', 'eyetrax_sidecar.py'),
        join(moduleDir, '..', 'native', 'win-layer1', 'scripts', 'eyetrax_sidecar.py'),
      ];
      const fallbackScript = join(moduleDir, '..', 'native', 'win-layer1', 'scripts', 'eyetrax_sidecar.py');
      const scriptPath = process.env.NEWTYPE_GAZE_SIDECAR_SCRIPT
        ?? scriptCandidates.find((candidate) => existsSync(candidate))
        ?? fallbackScript;
      const scriptExists = existsSync(scriptPath);
      if (!scriptExists) {
        console.error(`[layer1-mcp] gaze sidecar script not found at ${scriptPath} — eye tracking disabled`);
      }
      const pythonExe = scriptExists
        ? (process.env.NEWTYPE_GAZE_PYTHON ?? await probeEyetraxPythonAsync(moduleDir))
        : '';
      // Probe availability once and reuse the (cached) result for both diagnostics
      // and sidecar gating instead of probing/existsSync() twice per startup.
      const eyetraxAvailable = scriptExists ? await eyetraxPythonAvailableAsync(pythonExe) : false;
      if (scriptExists && !eyetraxAvailable) {
        console.error(`[layer1-mcp] no python with EyeTrax found (probed ${pythonExe}) — eye tracking disabled`);
      }
      if (scriptExists && eyetraxAvailable) {
        gazeSidecar = new GazeSidecar({
          pythonExe,
          scriptPath,
          onSample: (sample) => connector.pushExternalGazeSample(sample),
          onFixation: (fixation) => connector.pushSidecarFixation(fixation),
          onStatus: (_state, detail) => {
            // Ignore malformed/zero/negative/non-finite screen dimensions so a
            // status packet cannot overwrite a valid screen size or poison gaze
            // coordinate scaling (see eyetraxScreenSizeFromStatus).
            applyEyetraxScreenSizeStatus(connector, detail);
          },
        });
        try {
          gazeSidecar.start();
          const pid = gazeSidecar.pid;
          if (pid) {
            // Fire-and-forget: the sidecar must never block runtime startup, and an
            // untracked sidecar still self-terminates via the stdin watchdog.
            void client.trackProcess(pid).catch(() => {});
          }
        } catch {
          gazeSidecar = null;
        }
      }
    }

    const actionDriver = new Layer1RuntimeActionDriver(client);
    // Round61: inject the Layer1 child-session control bridge through the same
    // options captured by the stateless MCP server; tools remain the same four.
    const childSessionBridge = options.server?.childSessionBridge ?? new Layer1ChildSessionBridge(client);
    const serverOptions: NewtypeMcpServerOptions = {
      ...options.server,
      actionDriver,
      childSessionBridge,
      // Issue #114 Phase 2: pre-step physical-input sequence for pipeline preemption.
      inputSequence: options.server?.inputSequence
        ?? (async () => (await client.inputSequence()).sequence),
      inputGap: options.server?.inputGap ?? ((params) => client.inputGap(params)),
      // Issue #93/#105: adapt/stabilize the op locally before the synchronous runtime
      // paint, then let the handler return its compact ack immediately; the native
      // dispatch runs on the transport's ordered FIFO sink queue instead of blocking
      // the model's tool result on IPC round trips.
      preparePaint: async (op) => connector.preparePaintOp(op),
      paintSink: async (op) => {
        await connector.paintNativeOnly(op);
      },
      // Issue #153: large ROI captures go over the background pipe, never the control pipe.
      captureRoi: createLayer1CaptureRoi(client, backgroundClient),
      // #374 P-4: clean-backdrop synthesis reads the just-captured ROI on the same bg pipe.
      synthesizeBackdrop: createLayer1BackdropSynthesis(client, backgroundClient),
      // Round39 ADR-8: every production local-SLA sample lands in the bounded ring;
      // a caller-provided observer is still forwarded after it is recorded.
      onLocalSlaObservation: (observation) => {
        localSlaObservations.push(observation);
        try {
          callerLocalSlaObserver?.(observation);
        } catch {
          // A diagnostics observer must never break a tool response.
        }
      },
    };
    const transport = options.transport ?? 'http';
    if (transport === 'stdio') {
      transportHandle = await startNewtypeMcpStdioServer(runtime, {
        ...serverOptions,
        manageRuntime: false,
      });
    } else {
      transportHandle = await startNewtypeMcpHttpServer(runtime, {
        ...serverOptions,
        manageRuntime: false,
        settingsStore,
        getSettingsRuntimeStatus: () => {
          const state = runtime.getState();
          return {
            daemon: {
              state,
              health: state === 'ACTIVE' ? 'active' as const : 'inactive' as const,
              detail: 'runtime lifecycle state (daemon IPC health not polled on page load)',
            },
            activeOverlays: runtime.overlay.activeCount(),
            activeOverlaysSampledAt: Date.now(),
            webMv3Bridge: runtime.webMv3BridgeStatus(),
            recentSla: localSlaObservations.snapshot().slice(-8).map((observation) => ({
              tool: observation.tool,
              startedAt: observation.startedAt,
              elapsedMs: observation.elapsedMs,
              withinLocalSla: observation.withinLocalSla,
              withinHardSla: observation.withinHardSla,
            })),
          };
        },
        ...(options.host !== undefined ? { host: options.host } : {}),
        ...(options.port !== undefined ? { port: options.port } : { port: settingsStore.snapshot().mcpPort }),
        ...(options.path !== undefined ? { path: options.path } : {}),
      });
    }
  } catch (error) {
    // Startup may fail after the gaze sidecar has already spawned (for example when the
    // MCP port is occupied). Best-effort clean up every owned resource so a failed boot
    // cannot leave the webcam/process tree behind; never let cleanup mask the boot error.
    try {
      detachLiveSettings?.();
    } catch {
      // best-effort settings hook cleanup
    }
    try {
      gazeSidecar?.stop();
    } catch {
      // best-effort startup cleanup
    }
    try {
      if (transportHandle) await transportHandle.close();
    } catch {
      // best-effort startup cleanup
    }
    try {
      await connector.close();
    } catch {
      // best-effort startup cleanup
    }
    try {
      await runtime.stop();
    } catch {
      // best-effort startup cleanup
    }
    throw error;
  }

  const transport = options.transport ?? 'http';
  let closed = false;
  return {
    runtime,
    client,
    connector,
    transport,
    ...(transportHandle && 'url' in transportHandle ? { url: transportHandle.url } : {}),
    ...(transportHandle && 'settingsUrl' in transportHandle ? { settingsUrl: transportHandle.settingsUrl } : {}),
    settingsStore,
    fileAnchorStore,
    get ambientDesktopLauncher() { return runtime.ambientDesktopLauncher; },
    developerAnnotationBuilder: runtime.developerAnnotationBuilder,
    localSlaObservations,
    get webMv3Bridge() { return runtime.webMv3Bridge; },
    get captureStreamSummary() {
      return connector.captureStreamSummary;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      const errors: unknown[] = [];
      const attempt = async (step: () => void | Promise<void>): Promise<void> => {
        try {
          await step();
        } catch (error) {
          errors.push(error);
        }
      };
      await attempt(() => detachLiveSettings?.());
      await attempt(() => gazeSidecar?.stop());
      await attempt(async () => {
        if (transportHandle) await transportHandle.close();
      });
      await attempt(() => connector.close());
      await attempt(() => runtime.stop());
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'multiple Layer1 MCP runtime cleanup steps failed');
    },
  };
}
