/**
 * Scenario G (#342/#323): IDesktopWallpaper source locator + local inpaint
 * worker contract/skeleton + stop/restore session lifecycle.
 *
 * This module builds on the existing non-destructive wallpaper-inpaint-worker
 * pipeline. It adds:
 *
 * 1. ScenarioGDesktopWallpaperLocator — resolve the full-resolution wallpaper
 *    source through IDesktopWallpaper, then fall back to the registry
 *    WallPaper value and %APPDATA%\Microsoft\Windows\Themes\TranscodedWallpaper
 *    when a host/COM source is unavailable or points at a missing file.
 * 2. ScenarioGLocalInpaintWorker — a local inpainting worker contract
 *    skeleton. With a non-empty local model file and an injected local engine
 *    it delegates to that engine; otherwise (local weights absent or engine not
 *    wired) it writes a deterministic, labelled mock PNG. It never downloads
 *    anything, never writes the source image, and never touches the desktop.
 * 3. ScenarioGWallpaperSession — tracks applied transactions and restores the
 *    original wallpaper on stop()/dispose(), so a stopped session (including
 *    a BYOK lifecycle stop) leaves the user's wallpaper as it was. The
 *    original wallpaper file is never overwritten (the existing coordinator
 *    keeps an immutable backup under the transaction directory).
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  WallpaperInpaintCoordinator,
  WallpaperInpaintError,
  WindowsDesktopWallpaperAdapter,
  type DesktopWallpaperAdapter,
  type DesktopWallpaperSetOptions,
  type DesktopWallpaperSnapshot,
  type WallpaperInpaintBackend,
  type WallpaperInpaintRequest,
  type WallpaperInpaintRestoreResult,
  type WallpaperInpaintResult,
  type WallpaperInpaintRunOptions,
  type WallpaperInpaintWorkerJob,
  type WallpaperMaskInput,
} from './wallpaper-inpaint-worker.js';

export type WallpaperLocationSource = 'idesktopwallpaper' | 'registry' | 'transcoded';

/** Snapshot plus where the resolved source came from (for diagnostics/metrics). */
export interface LocatedDesktopWallpaper extends DesktopWallpaperSnapshot {
  readonly source: WallpaperLocationSource;
  readonly fallbackReason?: string;
}

export interface ScenarioGWallpaperLocatorOptions {
  /** Primary IDesktopWallpaper adapter; default is WindowsDesktopWallpaperAdapter. */
  readonly wallpaper?: DesktopWallpaperAdapter;
  /** Registry fallback (HKCU\\Control Panel\\Desktop\\WallPaper). */
  readonly registryWallpaperPath?: (signal?: AbortSignal) => Promise<string | null>;
  /** Transcoded wallpaper fallback (%APPDATA%\\Microsoft\\Windows\\Themes\\TranscodedWallpaper). */
  readonly transcodedWallpaperPath?: (signal?: AbortSignal) => Promise<string | null>;
  /** File existence probe (tests inject this; default uses fs.stat().isFile()). */
  readonly fileExists?: (path: string) => Promise<boolean>;
}

function locatorErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function locatorCancelled(): WallpaperInpaintError {
  return new WallpaperInpaintError('WALLPAPER_CANCELLED', 'wallpaper source locator was cancelled');
}

function isSpecificMonitorError(error: unknown): boolean {
  return error instanceof WallpaperInpaintError
    && (error.code === 'WALLPAPER_MONITOR_NOT_FOUND' || error.code === 'WALLPAPER_MONITOR_ID_REQUIRED');
}

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Default registry fallback: HKCU\Control Panel\Desktop\WallPaper via the
 * built-in reg.exe (hidden, no shell, bounded timeout). Returns null if the
 * query fails or the platform is not Windows.
 */
export function defaultRegistryWallpaperPath(signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const regExe = join(systemRoot, 'System32', 'reg.exe');
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(
        regExe,
        ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'WallPaper'],
        { windowsHide: true, timeout: 3000, encoding: 'utf8', ...(signal !== undefined ? { signal } : {}) },
        (error, stdout) => {
          if (error) {
            finish(null);
            return;
          }
          const match = /WallPaper[ \t]+REG_[A-Z_]+[ \t]+(.+?)\r?$/m.exec(stdout);
          const value = match?.[1]?.trim();
          finish(value !== undefined && value.length > 0 ? value.replace(/^"(.*)"$/, '$1') : null);
        },
      );
    } catch {
      finish(null);
    }
  });
}

export function defaultTranscodedWallpaperPath(): Promise<string | null> {
  const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
  return Promise.resolve(join(appData, 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper'));
}

/**
 * Resolve the original full-resolution wallpaper path, preferring the real
 * IDesktopWallpaper source and falling back to the registry / TranscodedWallpaper.
 * Fallback results deliberately clear monitorId/position (the fallback sources
 * are global and do not carry per-monitor metadata) and include fallbackReason.
 */
export class ScenarioGDesktopWallpaperLocator {
  private readonly primary: DesktopWallpaperAdapter;
  private readonly registryWallpaperPath: (signal?: AbortSignal) => Promise<string | null>;
  private readonly transcodedWallpaperPath: (signal?: AbortSignal) => Promise<string | null>;
  private readonly fileExists: (path: string) => Promise<boolean>;

  constructor(options: ScenarioGWallpaperLocatorOptions = {}) {
    this.primary = options.wallpaper ?? new WindowsDesktopWallpaperAdapter();
    this.registryWallpaperPath = options.registryWallpaperPath ?? defaultRegistryWallpaperPath;
    this.transcodedWallpaperPath = options.transcodedWallpaperPath ?? defaultTranscodedWallpaperPath;
    this.fileExists = options.fileExists ?? defaultFileExists;
  }

  private async usablePath(raw: unknown): Promise<string | null> {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const absolute = resolvePath(trimmed);
    try {
      return (await this.fileExists(absolute)) ? absolute : null;
    } catch {
      return null;
    }
  }

  async locate(monitorId?: string, signal?: AbortSignal): Promise<LocatedDesktopWallpaper> {
    if (signal?.aborted) throw locatorCancelled();
    const reasons: string[] = [];

    try {
      const snapshot = await this.primary.getSnapshot(monitorId, signal);
      if (signal?.aborted) throw locatorCancelled();
      const path = await this.usablePath(snapshot.wallpaperPath);
      if (path !== null) {
        return {
          wallpaperPath: path,
          monitorId: snapshot.monitorId ?? monitorId ?? null,
          position: snapshot.position ?? null,
          source: 'idesktopwallpaper',
        };
      }
      reasons.push('IDesktopWallpaper source path is empty or not a readable file');
    } catch (error) {
      if (signal?.aborted) throw locatorCancelled();
      if (error instanceof WallpaperInpaintError && error.code === 'WALLPAPER_CANCELLED') throw error;
      if (isSpecificMonitorError(error)) throw error;
      reasons.push('IDesktopWallpaper snapshot failed: ' + locatorErrorMessage(error));
    }

    try {
      const candidate = await this.registryWallpaperPath(signal);
      if (signal?.aborted) throw locatorCancelled();
      const path = await this.usablePath(candidate);
      if (path !== null) {
        return {
          wallpaperPath: path,
          monitorId: null,
          position: null,
          source: 'registry',
          fallbackReason: reasons.join('; '),
        };
      }
      reasons.push('registry WallPaper value is empty or not a readable file');
    } catch (error) {
      if (signal?.aborted) throw locatorCancelled();
      reasons.push('registry WallPaper lookup failed: ' + locatorErrorMessage(error));
    }

    try {
      const candidate = await this.transcodedWallpaperPath(signal);
      if (signal?.aborted) throw locatorCancelled();
      const path = await this.usablePath(candidate);
      if (path !== null) {
        return {
          wallpaperPath: path,
          monitorId: null,
          position: null,
          source: 'transcoded',
          fallbackReason: reasons.join('; '),
        };
      }
      reasons.push('TranscodedWallpaper is empty or not a readable file');
    } catch (error) {
      if (signal?.aborted) throw locatorCancelled();
      reasons.push('TranscodedWallpaper lookup failed: ' + locatorErrorMessage(error));
    }

    throw new WallpaperInpaintError(
      'WALLPAPER_SOURCE_MISSING',
      'no usable wallpaper source found: ' + reasons.join('; '),
    );
  }

  /** DesktopWallpaperAdapter view: locates sources here and delegates writes to setter. */
  adapter(setter: DesktopWallpaperAdapter): DesktopWallpaperAdapter {
    return new ScenarioGWallpaperLocatorAdapter(this, setter);
  }
}

export class ScenarioGWallpaperLocatorAdapter implements DesktopWallpaperAdapter {
  constructor(
    private readonly locator: ScenarioGDesktopWallpaperLocator,
    private readonly setter: DesktopWallpaperAdapter,
  ) {}

  async getSnapshot(monitorId?: string, signal?: AbortSignal): Promise<DesktopWallpaperSnapshot> {
    const located = await this.locator.locate(monitorId, signal);
    return {
      monitorId: located.monitorId,
      wallpaperPath: located.wallpaperPath,
      position: located.position,
    };
  }

  async setWallpaper(path: string, options: DesktopWallpaperSetOptions, signal?: AbortSignal): Promise<void> {
    await this.setter.setWallpaper(path, options, signal);
  }
}

export type ScenarioGLocalWorkerBackend = 'local-model' | 'mock-fallback';

export type ScenarioGLocalWorkerFallbackReason =
  | 'model-path-missing'
  | 'model-not-found'
  | 'model-empty'
  | 'local-engine-unconfigured';

export interface ScenarioGStoppableInpaintEngine extends WallpaperInpaintBackend {
  stop?(): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export interface ScenarioGLocalInpaintWorkerOptions {
  /** Local weights file; its absence triggers the deterministic mock fallback. */
  readonly modelPath?: string;
  /** Real local inference engine to delegate to when weights exist. */
  readonly localEngine?: ScenarioGStoppableInpaintEngine;
  /** Default true: missing model/engine writes deterministic mock output instead of failing. */
  readonly allowMockFallback?: boolean;
  /** Deterministic seed folded into the mock image (job.seed, when present, wins). */
  readonly mockSeed?: number;
  /** Max mock PNG dimension (default 256; tiny fixture images keep their own size). */
  readonly maxMockDimension?: number;
  readonly name?: string;
}

export interface ScenarioGLocalWorkerOutcome {
  readonly backend: ScenarioGLocalWorkerBackend;
  readonly fallbackReason?: ScenarioGLocalWorkerFallbackReason;
  readonly deterministicMock: boolean;
  readonly modelPath: string | null;
  readonly outputHash?: string;
  readonly mockSeed?: number;
}

export const SCENARIO_G_LOCAL_WORKER_CONTRACT_VERSION = 1 as const;
export const SCENARIO_G_MOCK_DEFAULT_WIDTH = 96;
export const SCENARIO_G_MOCK_DEFAULT_HEIGHT = 54;
export const SCENARIO_G_MOCK_MAX_DIMENSION = 256;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Standard CRC-32 (IEEE 802.3) used by PNG chunks. */
function pngCrc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return chunk;
}

function mockPngDimensions(original: Buffer, maxDimension: number): { width: number; height: number } {
  if (original.length >= 24 && PNG_SIGNATURE.equals(original.subarray(0, 8))
    && original.toString('ascii', 12, 16) === 'IHDR') {
    const width = original.readUInt32BE(16);
    const height = original.readUInt32BE(20);
    if (width > 0 && height > 0) {
      const scale = Math.min(1, maxDimension / Math.max(width, height));
      const scaledWidth = Math.max(1, Math.round(width * scale));
      const scaledHeight = Math.max(1, Math.round(height * scale));
      return { width: scaledWidth, height: scaledHeight };
    }
  }
  return { width: SCENARIO_G_MOCK_DEFAULT_WIDTH, height: SCENARIO_G_MOCK_DEFAULT_HEIGHT };
}

function maskBounds(mask: WallpaperMaskInput): { x: number; y: number; width: number; height: number } {
  if (mask.kind === 'rect') return mask.rect;
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const point of mask.points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
}

/**
 * Local inpaint worker contract/skeleton.
 *
 * - If modelPath is a non-empty file and localEngine is supplied, delegates
 *   preflight/inpaint to that local engine and reports backend "local-model".
 * - Otherwise (missing weights, missing local engine) writes a deterministic
 *   mock PNG and reports backend "mock-fallback" + fallbackReason through
 *   lastOutcome. Set allowMockFallback=false to fail loudly instead.
 *
 * It never mutates the desktop wallpaper and never writes the source/backup
 * image; it only writes the coordinator-provided staging outputPath.
 */
export class ScenarioGLocalInpaintWorker implements WallpaperInpaintBackend {
  readonly name: string;
  lastOutcome: ScenarioGLocalWorkerOutcome | null = null;
  private readonly modelPath: string | null;
  private readonly localEngine: ScenarioGStoppableInpaintEngine | undefined;
  private readonly allowMockFallback: boolean;
  private readonly mockSeed: number;
  private readonly maxMockDimension: number;
  private stopped = false;

  constructor(options: ScenarioGLocalInpaintWorkerOptions = {}) {
    if (options.mockSeed !== undefined && !Number.isInteger(options.mockSeed)) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'local worker mockSeed must be an integer');
    }
    const maxMock = options.maxMockDimension ?? SCENARIO_G_MOCK_MAX_DIMENSION;
    if (!Number.isInteger(maxMock) || maxMock < 8 || maxMock > 512) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'local worker maxMockDimension must be an integer in 8..512');
    }
    this.modelPath = options.modelPath !== undefined && options.modelPath.trim().length > 0
      ? resolvePath(options.modelPath.trim())
      : null;
    this.localEngine = options.localEngine;
    this.allowMockFallback = options.allowMockFallback ?? true;
    this.mockSeed = options.mockSeed ?? 0;
    this.maxMockDimension = maxMock;
    this.name = options.name ?? 'scenario-g-local-inpaint-worker';
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  private fallbackError(reason: ScenarioGLocalWorkerFallbackReason): WallpaperInpaintError {
    if (reason === 'local-engine-unconfigured') {
      return new WallpaperInpaintError(
        'WALLPAPER_INPAINT_BACKEND_UNCONFIGURED',
        'local inpainting engine is not configured (weights are present but no localEngine was supplied)',
      );
    }
    return new WallpaperInpaintError(
      'WALLPAPER_MODEL_MISSING',
      'local wallpaper inpainting weights are unavailable (' + reason + ') and mock fallback is disabled',
    );
  }

  private async resolveBackend(): Promise<
    { readonly kind: 'local-model'; readonly engine: ScenarioGStoppableInpaintEngine }
    | { readonly kind: 'mock-fallback'; readonly reason: ScenarioGLocalWorkerFallbackReason }
  > {
    if (this.modelPath === null) return { kind: 'mock-fallback', reason: 'model-path-missing' };
    let stat;
    try {
      stat = await fs.stat(this.modelPath);
    } catch {
      return { kind: 'mock-fallback', reason: 'model-not-found' };
    }
    if (!stat.isFile()) return { kind: 'mock-fallback', reason: 'model-not-found' };
    if (stat.size <= 0) return { kind: 'mock-fallback', reason: 'model-empty' };
    if (this.localEngine === undefined) return { kind: 'mock-fallback', reason: 'local-engine-unconfigured' };
    return { kind: 'local-model', engine: this.localEngine };
  }

  private assertNotStopped(): void {
    if (this.stopped) {
      throw new WallpaperInpaintError('WALLPAPER_BACKEND_CANCELLED', 'local wallpaper inpaint worker was stopped');
    }
  }

  async preflight(): Promise<void> {
    this.assertNotStopped();
    const resolved = await this.resolveBackend();
    if (resolved.kind === 'local-model') {
      await resolved.engine.preflight?.();
      return;
    }
    if (!this.allowMockFallback) throw this.fallbackError(resolved.reason);
  }

  async inpaint(job: WallpaperInpaintWorkerJob): Promise<void> {
    this.assertNotStopped();
    this.lastOutcome = null;
    if (job.signal.aborted) {
      throw new WallpaperInpaintError('WALLPAPER_BACKEND_CANCELLED', 'local wallpaper inpaint worker was cancelled');
    }
    if (resolvePath(job.outputPath) === resolvePath(job.imagePath)) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'local inpaint worker refuses to write over the source image');
    }
    const resolved = await this.resolveBackend();
    if (resolved.kind === 'local-model') {
      await resolved.engine.inpaint(job);
      this.lastOutcome = {
        backend: 'local-model',
        deterministicMock: false,
        modelPath: this.modelPath,
      };
      return;
    }
    if (!this.allowMockFallback) throw this.fallbackError(resolved.reason);
    if (job.signal.aborted) {
      throw new WallpaperInpaintError('WALLPAPER_BACKEND_CANCELLED', 'local wallpaper inpaint worker was cancelled');
    }
    const original = await fs.readFile(job.imagePath);
    if (job.signal.aborted) {
      throw new WallpaperInpaintError('WALLPAPER_BACKEND_CANCELLED', 'local wallpaper inpaint worker was cancelled');
    }
    const effectiveSeed = job.seed ?? this.mockSeed;
    const dimensions = mockPngDimensions(original, this.maxMockDimension);
    const hasher = createHash('sha256');
    hasher.update('newtype.scenario-g.mock.v1\0');
    hasher.update(original);
    hasher.update('\0');
    hasher.update(job.instruction);
    hasher.update('\0');
    hasher.update(JSON.stringify(job.mask));
    hasher.update('\0');
    hasher.update(JSON.stringify(job.region));
    hasher.update('\0');
    hasher.update(String(effectiveSeed));
    const digest = hasher.digest();
    const bounds = maskBounds(job.mask);
    const width = dimensions.width;
    const height = dimensions.height;
    const raw = Buffer.alloc((width * 3 + 1) * height);
    const maskX0 = Math.max(0, Math.floor(bounds.x * width));
    const maskY0 = Math.max(0, Math.floor(bounds.y * height));
    const maskX1 = Math.min(width, Math.ceil((bounds.x + bounds.width) * width));
    const maskY1 = Math.min(height, Math.ceil((bounds.y + bounds.height) * height));
    const baseR = digest[0] ?? 0;
    const baseG = digest[1] ?? 0;
    const baseB = digest[2] ?? 0;
    const accentR = digest[3] ?? 0;
    const accentG = digest[4] ?? 0;
    const accentB = digest[5] ?? 0;
    for (let y = 0; y < height; y += 1) {
      const rowStart = y * (width * 3 + 1);
      raw[rowStart] = 0;
      for (let x = 0; x < width; x += 1) {
        const offset = rowStart + 1 + x * 3;
        const inMask = x >= maskX0 && x < maskX1 && y >= maskY0 && y < maskY1;
        const grain = digest[(x * 7 + y * 13) & 31] ?? 0;
        if (inMask) {
          raw[offset] = (accentR + ((x * 5 + y * 3 + grain) & 63)) & 0xff;
          raw[offset + 1] = (accentG + ((x * 3 + y * 5 + grain) & 63)) & 0xff;
          raw[offset + 2] = (accentB + ((x + y + grain) & 63)) & 0xff;
        } else {
          raw[offset] = (baseR + ((x + y + grain) & 31)) & 0xff;
          raw[offset + 1] = (baseG + ((x * 2 + y + grain) & 31)) & 0xff;
          raw[offset + 2] = (baseB + ((x + y * 2 + grain) & 31)) & 0xff;
        }
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const png = Buffer.concat([
      PNG_SIGNATURE,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    await fs.writeFile(job.outputPath, png, { flag: 'wx', mode: 0o600 });
    this.lastOutcome = {
      backend: 'mock-fallback',
      fallbackReason: resolved.reason,
      deterministicMock: true,
      modelPath: this.modelPath,
      outputHash: sha256HexBytes(png),
      mockSeed: effectiveSeed,
    };
  }

  /** Stops the optional local engine; idempotent and safe after a fallback-only run. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const engine = this.localEngine;
    if (engine === undefined) return;
    if (typeof engine.stop === 'function') {
      await engine.stop();
    } else if (typeof engine.dispose === 'function') {
      await engine.dispose();
    }
  }
}

export type ScenarioGWallpaperBackendKind = ScenarioGLocalWorkerBackend;

export interface ScenarioGWallpaperRunResult extends WallpaperInpaintResult {
  readonly backend?: ScenarioGWallpaperBackendKind;
  readonly fallbackReason?: ScenarioGLocalWorkerFallbackReason;
}

export interface ScenarioGWallpaperSessionOptions {
  readonly coordinator: WallpaperInpaintCoordinator;
  readonly worker?: ScenarioGLocalInpaintWorker;
}

/**
 * Session that owns applied wallpaper transactions and restores the original
 * wallpaper on stop()/dispose(). This is the clean BYOK/local lifecycle stop:
 * an applied edit is never left permanently on the user's desktop.
 */
export class ScenarioGWallpaperSession {
  readonly coordinator: WallpaperInpaintCoordinator;
  readonly worker: ScenarioGLocalInpaintWorker | undefined;
  private readonly applied: string[] = [];
  private stopped = false;
  private stopping: Promise<WallpaperInpaintRestoreResult[]> | null = null;

  constructor(options: ScenarioGWallpaperSessionOptions) {
    if (options === null || typeof options !== 'object' || options.coordinator === undefined) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper session requires a WallpaperInpaintCoordinator');
    }
    this.coordinator = options.coordinator;
    this.worker = options.worker;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get activeTransactionIds(): readonly string[] {
    return [...this.applied];
  }

  async run(
    input: WallpaperInpaintRequest,
    options: WallpaperInpaintRunOptions = {},
  ): Promise<ScenarioGWallpaperRunResult> {
    if (this.stopped) {
      throw new WallpaperInpaintError('WALLPAPER_CANCELLED', 'wallpaper session was stopped');
    }
    const result = await this.coordinator.run(input, options);
    if (this.stopped) {
      // stop() raced with this run while it was applying. Restore immediately
      // rather than leaving the edited wallpaper applied after stop resolved.
      try {
        await this.coordinator.restore(result.transactionId);
      } catch {
        // preserve the primary stopped/cancelled error below
      }
      throw new WallpaperInpaintError('WALLPAPER_CANCELLED', 'wallpaper session was stopped while the request was applying');
    }
    this.applied.push(result.transactionId);
    const outcome = this.worker?.lastOutcome;
    return {
      ...result,
      ...(outcome !== undefined && outcome !== null ? { backend: outcome.backend } : {}),
      ...(outcome !== undefined && outcome !== null && outcome.fallbackReason !== undefined
        ? { fallbackReason: outcome.fallbackReason }
        : {}),
    };
  }

  async restore(
    transactionId: string,
    options: WallpaperInpaintRunOptions = {},
  ): Promise<WallpaperInpaintRestoreResult> {
    const result = await this.coordinator.restore(transactionId, options);
    const index = this.applied.indexOf(transactionId);
    if (index >= 0) this.applied.splice(index, 1);
    return result;
  }

  /**
   * Stop the session: restore every applied transaction (newest first) and
   * stop the local worker engine. Idempotent; a second call returns [].
   * All restores are attempted even when one fails; the first error is rethrown.
   */
  async stop(options: WallpaperInpaintRunOptions = {}): Promise<WallpaperInpaintRestoreResult[]> {
    if (this.stopping !== null) return this.stopping;
    this.stopped = true;
    const stopPromise = (async (): Promise<WallpaperInpaintRestoreResult[]> => {
      const restored: WallpaperInpaintRestoreResult[] = [];
      let firstError: unknown;
      for (let index = this.applied.length - 1; index >= 0; index -= 1) {
        const transactionId = this.applied[index];
        if (transactionId === undefined) continue;
        try {
          restored.push(await this.coordinator.restore(transactionId, options));
          this.applied.splice(index, 1);
        } catch (error) {
          if (firstError === undefined) firstError = error;
        }
      }
      if (this.worker !== undefined) {
        try {
          await this.worker.stop();
        } catch (error) {
          if (firstError === undefined) firstError = error;
        }
      }
      if (firstError !== undefined) throw firstError;
      return restored;
    })();
    this.stopping = stopPromise;
    try {
      return await stopPromise;
    } finally {
      if (this.stopping === stopPromise) this.stopping = null;
    }
  }

  async dispose(): Promise<WallpaperInpaintRestoreResult[]> {
    return this.stop();
  }
}
