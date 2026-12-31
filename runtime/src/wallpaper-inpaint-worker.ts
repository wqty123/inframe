/**
 * Scenario G (#323): non-destructive desktop wallpaper inpainting worker pipeline.
 *
 * Flow: IDesktopWallpaper snapshot -> immutable backup copy -> normalized mask
 * validation (or configured segmentation) -> configured inpainting backend with
 * bounded timeout/cancellation -> staged PNG validation -> atomic rename ->
 * wallpaper apply through the adapter. The original wallpaper file is never
 * written, so failures can only leave the original untouched. A per-transaction
 * manifest and backup remain available for explicit restore.
 *
 * All failures are walled behind WallpaperInpaintError with a stable code and a
 * concrete message. Missing models, missing worker dependencies, missing
 * IDesktopWallpaper source images, missing backends and missing masks all fail
 * loudly; there is no placeholder/blurred output path.
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActionOp, ReversibleAction } from './types.js';

export const WALLPAPER_INPAINT_ACTION_KIND = 'wallpaper.inpaint' as const;
export const WALLPAPER_INPAINT_PROTOCOL_VERSION = 1 as const;
export const WALLPAPER_INPAINT_DEFAULT_TIMEOUT_MS = 120_000;
export const WALLPAPER_INPAINT_MAX_TIMEOUT_MS = 600_000;
export const WALLPAPER_INPAINT_MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
export const WALLPAPER_INPAINT_MAX_MASK_POINTS = 4096;
export const WALLPAPER_INPAINT_MAX_INSTRUCTION_CHARS = 4000;
export const WALLPAPER_INPAINT_DIRECTORY_ENV = 'INFRAME_WALLPAPER_INPAINT_DIR';

export const WALLPAPER_POSITIONS = ['center', 'tile', 'stretch', 'fit', 'fill', 'span'] as const;
export type WallpaperPosition = (typeof WALLPAPER_POSITIONS)[number];

export type WallpaperInpaintErrorCode =
  | 'WALLPAPER_INVALID_REQUEST'
  | 'WALLPAPER_INVALID_REGION'
  | 'WALLPAPER_INVALID_MASK'
  | 'WALLPAPER_SEGMENTATION_UNCONFIGURED'
  | 'WALLPAPER_SEGMENTATION_FAILED'
  | 'WALLPAPER_SEGMENTATION_TIMEOUT'
  | 'WALLPAPER_SEGMENTATION_CANCELLED'
  | 'WALLPAPER_INPAINT_BACKEND_UNCONFIGURED'
  | 'WALLPAPER_MODEL_MISSING'
  | 'WALLPAPER_RUNTIME_DEPENDENCY_MISSING'
  | 'WALLPAPER_BACKEND_FAILED'
  | 'WALLPAPER_BACKEND_TIMEOUT'
  | 'WALLPAPER_BACKEND_CANCELLED'
  | 'WALLPAPER_CANCELLED'
  | 'WALLPAPER_DESKTOP_UNAVAILABLE'
  | 'WALLPAPER_DESKTOP_FAILED'
  | 'WALLPAPER_DESKTOP_TIMEOUT'
  | 'WALLPAPER_MONITOR_ID_REQUIRED'
  | 'WALLPAPER_MONITOR_NOT_FOUND'
  | 'WALLPAPER_SOURCE_MISSING'
  | 'WALLPAPER_SOURCE_CHANGED'
  | 'WALLPAPER_BACKUP_FAILED'
  | 'WALLPAPER_TRANSACTION_FAILED'
  | 'WALLPAPER_WORKER_OUTPUT_MISSING'
  | 'WALLPAPER_WORKER_OUTPUT_INVALID'
  | 'WALLPAPER_WORKER_OUTPUT_TOO_LARGE'
  | 'WALLPAPER_OUTPUT_UNCHANGED'
  | 'WALLPAPER_APPLY_FAILED'
  | 'WALLPAPER_RESTORE_FAILED'
  | 'WALLPAPER_RESTORE_UNAVAILABLE'
  | 'WALLPAPER_TRANSACTION_NOT_FOUND'
  | 'WALLPAPER_TRANSACTION_NOT_APPLIED'
  | 'WALLPAPER_MANIFEST_INVALID';

/** Structured fail-loud error for every Scenario G pipeline failure. */
export class WallpaperInpaintError extends Error {
  readonly code: WallpaperInpaintErrorCode;

  constructor(code: WallpaperInpaintErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'WallpaperInpaintError';
    this.code = code;
  }
}

export interface NormalizedPoint {
  readonly x: number;
  readonly y: number;
}

/** Normalized [0..1] coordinates in the original wallpaper image space. */
export interface NormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type WallpaperMaskInput =
  | { readonly kind: 'rect'; readonly rect: NormalizedRect }
  | { readonly kind: 'polygon'; readonly points: readonly NormalizedPoint[] };

export interface DesktopWallpaperSnapshot {
  readonly monitorId: string | null;
  readonly wallpaperPath: string;
  readonly position: WallpaperPosition | null;
}

export interface DesktopWallpaperSetOptions {
  readonly monitorId: string | null;
  readonly position: WallpaperPosition | null;
}

/** Injectable desktop wallpaper seam. Production default is WindowsDesktopWallpaperAdapter. */
export interface DesktopWallpaperAdapter {
  getSnapshot(monitorId?: string, signal?: AbortSignal): Promise<DesktopWallpaperSnapshot>;
  setWallpaper(path: string, options: DesktopWallpaperSetOptions, signal?: AbortSignal): Promise<void>;
}

export interface WallpaperInpaintWorkerJob {
  /** Read-only backup copy of the original; never the original wallpaper path itself. */
  readonly imagePath: string;
  /** Worker must write a complete PNG here. The coordinator atomically renames it. */
  readonly outputPath: string;
  readonly mask: WallpaperMaskInput;
  readonly region: NormalizedRect;
  readonly instruction: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly seed?: number;
}

/** Injectable inpainting backend. A backend must write a PNG and may not fake success. */
export interface WallpaperInpaintBackend {
  readonly name?: string;
  preflight?(): Promise<void> | void;
  inpaint(job: WallpaperInpaintWorkerJob): Promise<void>;
}

export interface WallpaperSegmentationJob {
  readonly imagePath: string;
  readonly region: NormalizedRect;
  readonly instruction: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/** Optional open-vocabulary segmentation backend; returns normalized mask coordinates. */
export interface WallpaperSegmentationBackend {
  readonly name?: string;
  preflight?(): Promise<void> | void;
  segment(job: WallpaperSegmentationJob): Promise<WallpaperMaskInput>;
}

export interface WallpaperInpaintRequest {
  readonly instruction: string;
  /** Region of interest in normalized original-wallpaper coordinates. */
  readonly region: NormalizedRect;
  readonly mask?: WallpaperMaskInput;
  readonly monitorId?: string;
  readonly timeoutMs?: number;
  readonly seed?: number;
}

export interface WallpaperInpaintRunOptions {
  readonly signal?: AbortSignal;
}

export interface WallpaperInpaintResult {
  readonly transactionId: string;
  readonly manifestPath: string;
  readonly originalWallpaperPath: string;
  readonly originalWallpaperHash: string;
  readonly originalWallpaperBytes: number;
  readonly backupWallpaperPath: string;
  readonly editedWallpaperPath: string;
  readonly editedWallpaperHash: string;
  readonly editedWallpaperBytes: number;
  readonly monitorId: string | null;
  readonly position: WallpaperPosition | null;
  readonly instruction: string;
  readonly region: NormalizedRect;
  readonly mask: WallpaperMaskInput;
  readonly maskSource: 'request' | 'segmentation';
  readonly createdAt: number;
  readonly appliedAt: number;
}

export interface WallpaperInpaintRestoreResult {
  readonly transactionId: string;
  readonly restoredWallpaperPath: string;
  readonly restoredWallpaperHash: string;
  readonly usedBackup: boolean;
  readonly alreadyRestored: boolean;
  readonly restoredAt: number;
}

export interface WallpaperInpaintCoordinatorOptions {
  /** Injected adapter for headless tests; omitted uses WindowsDesktopWallpaperAdapter. */
  readonly wallpaper?: DesktopWallpaperAdapter;
  readonly inpainting?: WallpaperInpaintBackend;
  readonly segmentation?: WallpaperSegmentationBackend;
  readonly assetDirectory?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly now?: () => number;
  readonly randomId?: () => string;
  /** Optional override for the IDesktopWallpaper PowerShell helper. */
  readonly desktopHelperPath?: string;
  readonly powershellPath?: string;
}

export interface WallpaperInpaintManifest {
  readonly version: 1;
  readonly transactionId: string;
  readonly state: 'staged' | 'applied' | 'restored' | 'failed';
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly instruction: string;
  readonly region: NormalizedRect;
  readonly mask: WallpaperMaskInput;
  readonly maskSource: 'request' | 'segmentation';
  readonly monitorId: string | null;
  readonly position: WallpaperPosition | null;
  readonly originalWallpaperPath: string;
  readonly originalWallpaperHash: string;
  readonly originalWallpaperBytes: number;
  readonly backupWallpaperPath: string;
  readonly editedWallpaperPath: string | null;
  readonly editedWallpaperHash: string | null;
  readonly editedWallpaperBytes: number | null;
  readonly appliedAt: number | null;
  readonly restoredAt: number | null;
  readonly restoredWallpaperPath: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function sha256File(path: string): Promise<{ readonly hash: string; readonly bytes: number }> {
  const bytes = await fs.readFile(path);
  return { hash: sha256Hex(bytes), bytes: bytes.length };
}

/** Resolve the wallpaper transaction directory for a given home directory.
 * New installs use ~/.newtype; an existing legacy ~/.inframe transaction store is
 * still used when the new directory has not been created yet, so restore flows
 * from the previous install keep working. */
export function wallpaperInpaintDirectoryForHome(
  home: string,
  pathExists: (path: string) => boolean = existsSync,
): string {
  const next = join(home, '.newtype', 'wallpaper-inpaint');
  const legacy = join(home, '.inframe', 'wallpaper-inpaint');
  return !pathExists(next) && pathExists(legacy) ? legacy : next;
}

export function defaultWallpaperInpaintDirectory(): string {
  const configured = process.env[WALLPAPER_INPAINT_DIRECTORY_ENV]?.trim();
  if (configured) return configured;
  return wallpaperInpaintDirectoryForHome(homedir());
}

export function wallpaperPositionValue(value: unknown): WallpaperPosition | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  return (WALLPAPER_POSITIONS as readonly string[]).includes(lower)
    ? lower as WallpaperPosition
    : null;
}

function parseNormalizedRect(value: unknown, field: string, code: WallpaperInpaintErrorCode): NormalizedRect {
  if (!isRecord(value)) {
    throw new WallpaperInpaintError(code, field + ' must be an object with x, y, width, height');
  }
  const x = value.x;
  const y = value.y;
  const width = value.width;
  const height = value.height;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new WallpaperInpaintError(code, field + ' must contain finite numbers');
  }
  const eps = 1e-9;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 + eps || y + height > 1 + eps) {
    throw new WallpaperInpaintError(code, field + ' must be within normalized [0..1] bounds with positive width/height');
  }
  if (width * height <= eps) throw new WallpaperInpaintError(code, field + ' is too small to be a region');
  return { x, y, width, height };
}

function insideRect(inner: NormalizedRect, outer: NormalizedRect, eps = 1e-9): boolean {
  return inner.x >= outer.x - eps
    && inner.y >= outer.y - eps
    && inner.x + inner.width <= outer.x + outer.width + eps
    && inner.y + inner.height <= outer.y + outer.height + eps;
}

function polygonArea(points: readonly NormalizedPoint[]): number {
  let sum = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]!;
    const next = points[(index + 1) % points.length]!;
    sum += current.x * next.y - next.x * current.y;
  }
  return Math.abs(sum) / 2;
}

/** Validate region/mask inputs in normalized original-wallpaper coordinates. */
export function validateWallpaperMask(value: unknown, region: NormalizedRect): WallpaperMaskInput {
  if (!isRecord(value)) {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper mask must be an object');
  }
  if (value.kind === 'rect') {
    let rect: NormalizedRect;
    try {
      rect = parseNormalizedRect(value.rect, 'wallpaper mask rect', 'WALLPAPER_INVALID_MASK');
    } catch (error) {
      if (error instanceof WallpaperInpaintError) throw error;
      throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper mask rect is invalid', error);
    }
    if (!insideRect(rect, region)) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper mask rect must be inside the requested region');
    }
    return { kind: 'rect', rect };
  }
  if (value.kind === 'polygon') {
    if (!Array.isArray(value.points) || value.points.length < 3) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper polygon mask needs at least 3 points');
    }
    if (value.points.length > WALLPAPER_INPAINT_MAX_MASK_POINTS) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper polygon mask exceeds the point cap');
    }
    const points: NormalizedPoint[] = [];
    for (const point of value.points) {
      if (!isRecord(point) || typeof point.x !== 'number' || typeof point.y !== 'number'
        || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper polygon points must contain finite x/y');
      }
      if (point.x < -1e-9 || point.x > 1 + 1e-9 || point.y < -1e-9 || point.y > 1 + 1e-9) {
        throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper polygon points must be normalized to [0..1]');
      }
      if (point.x < region.x - 1e-9 || point.x > region.x + region.width + 1e-9
        || point.y < region.y - 1e-9 || point.y > region.y + region.height + 1e-9) {
        throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper polygon mask must be inside the requested region');
      }
      points.push({ x: point.x, y: point.y });
    }
    if (polygonArea(points) <= 1e-8) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper polygon mask has zero area');
    }
    return { kind: 'polygon', points };
  }
  throw new WallpaperInpaintError('WALLPAPER_INVALID_MASK', 'wallpaper mask kind must be rect or polygon');
}

export function validateWallpaperInpaintRequest(input: unknown): WallpaperInpaintRequest {
  if (!isRecord(input)) {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper inpainting request must be an object');
  }
  if (typeof input.instruction !== 'string') {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper inpainting instruction must be a string');
  }
  const instruction = input.instruction.trim();
  if (instruction.length === 0 || instruction.length > WALLPAPER_INPAINT_MAX_INSTRUCTION_CHARS || instruction.includes('\0')) {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper inpainting instruction must be non-empty and bounded');
  }
  const region = parseNormalizedRect(input.region, 'wallpaper region', 'WALLPAPER_INVALID_REGION');
  let mask: WallpaperMaskInput | undefined;
  if (input.mask !== undefined) mask = validateWallpaperMask(input.mask, region);
  let monitorId: string | undefined;
  if (input.monitorId !== undefined) {
    if (typeof input.monitorId !== 'string' || input.monitorId.trim().length === 0 || input.monitorId.length > 512
      || /[\u0000-\u001F\u007F]/.test(input.monitorId)) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper monitorId must be a bounded non-empty string');
    }
    monitorId = input.monitorId.trim();
  }
  let timeoutMs: number | undefined;
  const rawTimeout = input.timeoutMs;
  if (rawTimeout !== undefined) {
    if (typeof rawTimeout !== 'number' || !Number.isInteger(rawTimeout) || rawTimeout <= 0 || rawTimeout > WALLPAPER_INPAINT_MAX_TIMEOUT_MS) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper timeoutMs is outside the bounded positive integer range');
    }
    timeoutMs = rawTimeout;
  }
  let seed: number | undefined;
  const rawSeed = input.seed;
  if (rawSeed !== undefined) {
    if (typeof rawSeed !== 'number' || !Number.isFinite(rawSeed)) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper seed must be a finite number');
    }
    seed = rawSeed;
  }
  return {
    instruction,
    region,
    ...(mask !== undefined ? { mask } : {}),
    ...(monitorId !== undefined ? { monitorId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(seed !== undefined ? { seed } : {}),
  };
}

/** Parse the payload of an existing inframe.act ActionOp with kind wallpaper.inpaint. */
export function parseWallpaperInpaintActionOp(op: ActionOp): WallpaperInpaintRequest {
  if (op.kind !== WALLPAPER_INPAINT_ACTION_KIND) {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'action kind is not wallpaper.inpaint');
  }
  if (op.irreversible === true) {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper.inpaint is reversible; payload irreversible:true is not allowed');
  }
  const payload = op.payload;
  if (!isRecord(payload)) {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper.inpaint requires a payload object');
  }
  try {
    return validateWallpaperInpaintRequest(payload);
  } catch (error) {
    if (error instanceof WallpaperInpaintError) throw error;
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper.inpaint payload was rejected: ' + errorMessage(error), error);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


interface WallpaperBoundCodes {
  readonly timeout: WallpaperInpaintErrorCode;
  readonly cancelled: WallpaperInpaintErrorCode;
  readonly failed: WallpaperInpaintErrorCode;
}

async function runWallpaperBounded<T>(
  label: string,
  timeoutMs: number,
  outer: AbortSignal | undefined,
  codes: WallpaperBoundCodes,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (outer?.aborted) {
    throw new WallpaperInpaintError(codes.cancelled, label + ' was cancelled before it started');
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer: unknown = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(label + ' timed out after ' + timeoutMs + 'ms'));
  }, timeoutMs);
  const onAbort = () => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) onAbort();
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const value = await run(controller.signal);
    // A non-cooperative backend may resolve after its signal was aborted; a late
    // success must never be accepted as a valid staged result.
    if (timedOut) {
      throw new WallpaperInpaintError(codes.timeout, label + ' timed out after ' + timeoutMs + 'ms');
    }
    if (outer?.aborted) {
      throw new WallpaperInpaintError(codes.cancelled, label + ' was cancelled');
    }
    return value;
  } catch (error) {
    if (timedOut) {
      throw new WallpaperInpaintError(codes.timeout, label + ' timed out after ' + timeoutMs + 'ms', error);
    }
    if (outer?.aborted) {
      throw new WallpaperInpaintError(codes.cancelled, label + ' was cancelled', error);
    }
    if (error instanceof WallpaperInpaintError) throw error;
    throw new WallpaperInpaintError(codes.failed, label + ' failed: ' + errorMessage(error), error);
  } finally {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
    if (outer) outer.removeEventListener('abort', onAbort);
  }
}

interface WallpaperExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
}

interface WallpaperExecFailure extends Error {
  code?: string | number;
  killed?: boolean;
  stderr?: string;
  stdout?: string;
}

function execFileWallpaper(
  command: string,
  args: readonly string[],
  options: WallpaperExecOptions,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    try {
      execFile(command, [...args], {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv | undefined,
        signal: options.signal,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) {
          const failure = new Error(error.message) as WallpaperExecFailure;
          failure.code = (error as { readonly code?: string | number }).code;
          failure.killed = (error as { readonly killed?: boolean }).killed;
          failure.stderr = String(stderr ?? '');
          failure.stdout = String(stdout ?? '');
          (failure as { cause?: unknown }).cause = error;
          reject(failure);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function resolveWallpaperExecutable(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return null;
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT?.split(';').map((value) => value.trim()).filter((value) => value.length > 0)
      ?? ['.COM', '.EXE', '.BAT', '.CMD'])
    : [''];
  const candidateBases: string[] = [];
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  if (isAbsolute(trimmed)) candidateBases.push(trimmed);
  else if (hasSeparator) candidateBases.push(resolvePath(trimmed));
  else {
    const pathDirs = (env.PATH ?? '').split(delimiter);
    for (const rawDir of pathDirs) {
      const dir = rawDir.trim().replace(/^"|"$/g, '');
      if (dir.length > 0) candidateBases.push(join(dir, trimmed));
    }
  }
  for (const base of candidateBases) {
    const candidates: string[] = [];
    if (process.platform === 'win32' && extname(base).length === 0) {
      for (const extension of extensions) candidates.push(base + extension);
    } else {
      candidates.push(base);
    }
    for (const candidate of candidates) {
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) return candidate;
      } catch { /* keep searching */ }
    }
  }
  return null;
}

export interface WallpaperInpaintCommandBackendOptions {
  readonly command: string;
  readonly args?: readonly string[];
  /** Required local model weights file; missing/empty weights fail preflight. */
  readonly modelPath: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly maxOutputBufferBytes?: number;
}

/**
 * Generic local command worker adapter. The command receives one appended
 * argument: a JSON request file containing task, imagePath, outputPath, mask,
 * region, instruction, timeoutMs and seed. It MUST write a complete PNG to
 * outputPath. The model weights path is preflighted before any transaction.
 */
export class WallpaperInpaintCommandBackend implements WallpaperInpaintBackend {
  readonly name = 'command';
  readonly options: WallpaperInpaintCommandBackendOptions;

  constructor(options: WallpaperInpaintCommandBackendOptions) {
    if (!isRecord(options) || typeof options.command !== 'string' || options.command.trim().length === 0) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper inpainting command must be a non-empty string');
    }
    if (typeof options.modelPath !== 'string' || options.modelPath.trim().length === 0) {
      throw new WallpaperInpaintError('WALLPAPER_MODEL_MISSING', 'wallpaper inpainting modelPath is required and must not be empty');
    }
    this.options = options;
  }

  async preflight(): Promise<void> {
    let modelStat;
    try {
      modelStat = await fs.stat(this.options.modelPath);
    } catch (error) {
      if ((error as { readonly code?: string }).code === 'ENOENT') {
        throw new WallpaperInpaintError('WALLPAPER_MODEL_MISSING', 'wallpaper inpainting model weights are missing: ' + this.options.modelPath, error);
      }
      throw new WallpaperInpaintError('WALLPAPER_MODEL_MISSING', 'wallpaper inpainting model weights are unreadable: ' + this.options.modelPath + ': ' + errorMessage(error), error);
    }
    if (!modelStat.isFile() || modelStat.size <= 0) {
      throw new WallpaperInpaintError('WALLPAPER_MODEL_MISSING', 'wallpaper inpainting model weights must be a non-empty file: ' + this.options.modelPath);
    }
    const executable = await resolveWallpaperExecutable(
      this.options.command,
      this.options.env ?? process.env,
    );
    if (executable === null) {
      throw new WallpaperInpaintError(
        'WALLPAPER_RUNTIME_DEPENDENCY_MISSING',
        'wallpaper inpainting command/runtime dependency is missing or not executable: ' + this.options.command,
      );
    }
  }

  async inpaint(job: WallpaperInpaintWorkerJob): Promise<void> {
    await this.preflight();
    const executable = await resolveWallpaperExecutable(
      this.options.command,
      this.options.env ?? process.env,
    );
    if (executable === null) {
      throw new WallpaperInpaintError('WALLPAPER_RUNTIME_DEPENDENCY_MISSING', 'wallpaper inpainting command/runtime dependency is missing: ' + this.options.command);
    }
    const requestPath = job.outputPath + '.request.json';
    const request = {
      protocolVersion: WALLPAPER_INPAINT_PROTOCOL_VERSION,
      task: 'wallpaper.inpaint',
      imagePath: job.imagePath,
      outputPath: job.outputPath,
      mask: job.mask,
      region: job.region,
      instruction: job.instruction,
      timeoutMs: job.timeoutMs,
      ...(job.seed !== undefined ? { seed: job.seed } : {}),
    };
    try {
      await fs.writeFile(requestPath, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
      await execFileWallpaper(executable, [...(this.options.args ?? []), requestPath], {
        ...(this.options.cwd !== undefined ? { cwd: this.options.cwd } : {}),
        ...(this.options.env !== undefined ? { env: this.options.env } : {}),
        signal: job.signal,
        maxBuffer: this.options.maxOutputBufferBytes ?? 2 * 1024 * 1024,
      });
    } catch (error) {
      if (job.signal.aborted) {
        throw new WallpaperInpaintError('WALLPAPER_BACKEND_CANCELLED', 'wallpaper inpainting worker was cancelled', error);
      }
      const failure = error as WallpaperExecFailure;
      if (failure.code === 'ENOENT' || failure.code === 'EACCES') {
        throw new WallpaperInpaintError(
          'WALLPAPER_RUNTIME_DEPENDENCY_MISSING',
          'wallpaper inpainting runtime dependency could not be started: ' + this.options.command + ': ' + errorMessage(error),
          error,
        );
      }
      const stderr = (failure.stderr ?? '').trim().slice(0, 600);
      throw new WallpaperInpaintError(
        'WALLPAPER_BACKEND_FAILED',
        'wallpaper inpainting worker failed' + (stderr.length > 0 ? ': ' + stderr : ' (exit ' + String(failure.code ?? 'unknown') + ')'),
        error,
      );
    }
  }
}

export function defaultWindowsDesktopWallpaperHelperPath(): string {
  const candidates = [
    fileURLToPath(new URL('../../scripts/desktop-wallpaper.ps1', import.meta.url)),
    fileURLToPath(new URL('../scripts/desktop-wallpaper.ps1', import.meta.url)),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export interface WindowsDesktopWallpaperAdapterOptions {
  readonly helperPath?: string;
  readonly powershellPath?: string;
  readonly timeoutMs?: number;
}

/**
 * Safe PowerShell adapter over the real IDesktopWallpaper COM interface
 * (DesktopWallpaper CLSID, B92B56A9-... IID). It never modifies the wallpaper
 * on get, never shells out with attacker-controlled command strings, and
 * enumerates monitors if no monitorId is supplied.
 */
export class WindowsDesktopWallpaperAdapter implements DesktopWallpaperAdapter {
  private readonly helperPath: string;
  private readonly powershellPath: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: WindowsDesktopWallpaperAdapterOptions = {}) {
    this.helperPath = options.helperPath ?? defaultWindowsDesktopWallpaperHelperPath();
    this.powershellPath = options.powershellPath;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private powershellExecutable(): string {
    if (this.powershellPath !== undefined) return this.powershellPath;
    const root = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
    return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }

  private async invoke(action: 'get' | 'set', extraArgs: readonly string[], signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (process.platform !== 'win32') {
      throw new WallpaperInpaintError('WALLPAPER_DESKTOP_UNAVAILABLE', 'IDesktopWallpaper is only available on Windows');
    }
    if (signal?.aborted) throw new WallpaperInpaintError('WALLPAPER_CANCELLED', 'desktop wallpaper query was cancelled');
    for (const required of [this.helperPath, this.powershellExecutable()]) {
      try {
        const stat = await fs.stat(required);
        if (!stat.isFile()) throw new Error('not a file');
      } catch (error) {
        throw new WallpaperInpaintError(
          'WALLPAPER_RUNTIME_DEPENDENCY_MISSING',
          'Windows desktop wallpaper dependency is missing: ' + required,
          error,
        );
      }
    }
    const args = [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', this.helperPath, '-Action', action, ...extraArgs,
    ];
    let result: { readonly stdout: string; readonly stderr: string };
    try {
      result = await execFileWallpaper(this.powershellExecutable(), args, {
        signal,
        timeoutMs: this.timeoutMs,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      if (signal?.aborted) throw new WallpaperInpaintError('WALLPAPER_CANCELLED', 'IDesktopWallpaper query was cancelled', error);
      const failure = error as WallpaperExecFailure;
      const stderr = (failure.stderr ?? '').trim();
      if (failure.killed === true) {
        throw new WallpaperInpaintError('WALLPAPER_DESKTOP_TIMEOUT', 'IDesktopWallpaper helper timed out after ' + this.timeoutMs + 'ms', error);
      }
      if (failure.code === 'ENOENT' || failure.code === 'EACCES') {
        throw new WallpaperInpaintError('WALLPAPER_RUNTIME_DEPENDENCY_MISSING', 'could not start PowerShell for IDesktopWallpaper: ' + errorMessage(error), error);
      }
      const known: readonly [string, WallpaperInpaintErrorCode][] = [
        ['WALLPAPER_MONITOR_ID_REQUIRED', 'WALLPAPER_MONITOR_ID_REQUIRED'],
        ['WALLPAPER_MONITOR_NOT_FOUND', 'WALLPAPER_MONITOR_NOT_FOUND'],
        ['WALLPAPER_SOURCE_MISSING', 'WALLPAPER_SOURCE_MISSING'],
        ['WALLPAPER_DESKTOP_UNAVAILABLE', 'WALLPAPER_DESKTOP_UNAVAILABLE'],
      ];
      for (const [prefix, code] of known) {
        if (stderr.includes(prefix)) {
          throw new WallpaperInpaintError(code, stderr.slice(0, 800) || ('IDesktopWallpaper helper failed with ' + prefix), error);
        }
      }
      throw new WallpaperInpaintError(
        'WALLPAPER_DESKTOP_FAILED',
        'IDesktopWallpaper helper failed: ' + (stderr.slice(0, 800) || errorMessage(error)),
        error,
      );
    }
    try {
      const parsed = JSON.parse(result.stdout.trim());
      if (!isRecord(parsed) || parsed.ok !== true) throw new Error('helper response did not report ok:true');
      return parsed;
    } catch (error) {
      throw new WallpaperInpaintError('WALLPAPER_DESKTOP_FAILED', 'IDesktopWallpaper helper returned invalid JSON', error);
    }
  }

  async getSnapshot(monitorId?: string, signal?: AbortSignal): Promise<DesktopWallpaperSnapshot> {
    const args: string[] = [];
    if (monitorId !== undefined) args.push('-MonitorId', monitorId);
    const raw = await this.invoke('get', args, signal);
    if (typeof raw.wallpaperPath !== 'string' || raw.wallpaperPath.trim().length === 0) {
      throw new WallpaperInpaintError('WALLPAPER_SOURCE_MISSING', 'IDesktopWallpaper returned no wallpaper path');
    }
    const returnedMonitorId = typeof raw.monitorId === 'string' && raw.monitorId.length > 0 ? raw.monitorId : null;
    const position = raw.position === null || raw.position === undefined ? null : wallpaperPositionValue(raw.position);
    if (raw.position !== null && raw.position !== undefined && position === null) {
      throw new WallpaperInpaintError('WALLPAPER_DESKTOP_FAILED', 'IDesktopWallpaper returned an unknown wallpaper position');
    }
    return { monitorId: returnedMonitorId, wallpaperPath: raw.wallpaperPath, position };
  }

  async setWallpaper(path: string, options: DesktopWallpaperSetOptions, signal?: AbortSignal): Promise<void> {
    const args = ['-Path', path];
    if (options.monitorId !== null) args.push('-MonitorId', options.monitorId);
    if (options.position !== null) args.push('-Position', options.position);
    await this.invoke('set', args, signal);
  }
}


const WALLPAPER_MANIFEST_FILE = 'manifest.json';

function isSafeTransactionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

function manifestPathFor(assetDirectory: string, transactionId: string): string {
  return join(assetDirectory, transactionId, WALLPAPER_MANIFEST_FILE);
}

async function writeWallpaperManifest(path: string, manifest: WallpaperInpaintManifest): Promise<void> {
  const temp = path + '.tmp-' + process.pid + '-' + randomUUID();
  try {
    await fs.writeFile(temp, JSON.stringify(manifest), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temp, path);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw new WallpaperInpaintError('WALLPAPER_TRANSACTION_FAILED', 'wallpaper manifest write failed: ' + path + ': ' + errorMessage(error), error);
  }
}

function parseManifest(raw: unknown, expectedId: string): WallpaperInpaintManifest {
  if (!isRecord(raw) || raw.version !== 1 || raw.transactionId !== expectedId) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest is invalid or belongs to another transaction');
  }
  const state = raw.state;
  if (state !== 'staged' && state !== 'applied' && state !== 'restored' && state !== 'failed') {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has an invalid state');
  }
  if (typeof raw.createdAt !== 'number' || typeof raw.updatedAt !== 'number' || typeof raw.instruction !== 'string') {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid basic metadata');
  }
  for (const field of ['originalWallpaperPath', 'originalWallpaperHash', 'backupWallpaperPath'] as const) {
    if (typeof raw[field] !== 'string' || raw[field].length === 0) {
      throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest is missing ' + field);
    }
  }
  if (typeof raw.originalWallpaperBytes !== 'number' || !Number.isInteger(raw.originalWallpaperBytes) || raw.originalWallpaperBytes <= 0) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid original byte count');
  }
  let region: NormalizedRect;
  let mask: WallpaperMaskInput;
  try {
    region = parseNormalizedRect(raw.region, 'manifest.region', 'WALLPAPER_MANIFEST_INVALID');
    mask = validateWallpaperMask(raw.mask, region);
  } catch (error) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid mask/region: ' + errorMessage(error), error);
  }
  const maskSource = raw.maskSource === 'request' || raw.maskSource === 'segmentation' ? raw.maskSource : null;
  if (maskSource === null) throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid maskSource');
  const monitorId = raw.monitorId === null ? null : typeof raw.monitorId === 'string' ? raw.monitorId : null;
  if (raw.monitorId !== null && monitorId === null) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid monitorId');
  }
  const position = raw.position === null ? null : wallpaperPositionValue(raw.position);
  if (raw.position !== null && position === null) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid position');
  }
  const editedWallpaperPath = raw.editedWallpaperPath === null ? null : typeof raw.editedWallpaperPath === 'string' ? raw.editedWallpaperPath : null;
  if (raw.editedWallpaperPath !== null && editedWallpaperPath === null) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid edited path');
  }
  const editedWallpaperHash = raw.editedWallpaperHash === null ? null : typeof raw.editedWallpaperHash === 'string' ? raw.editedWallpaperHash : null;
  if (raw.editedWallpaperHash !== null && editedWallpaperHash === null) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid edited hash');
  }
  const editedWallpaperBytes = raw.editedWallpaperBytes === null ? null : typeof raw.editedWallpaperBytes === 'number' && Number.isInteger(raw.editedWallpaperBytes) ? raw.editedWallpaperBytes : null;
  if (raw.editedWallpaperBytes !== null && editedWallpaperBytes === null) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest has invalid edited bytes');
  }
  const appliedAt = raw.appliedAt === null ? null : typeof raw.appliedAt === 'number' ? raw.appliedAt : null;
  const restoredAt = raw.restoredAt === null ? null : typeof raw.restoredAt === 'number' ? raw.restoredAt : null;
  const restoredWallpaperPath = raw.restoredWallpaperPath === null ? null : typeof raw.restoredWallpaperPath === 'string' ? raw.restoredWallpaperPath : null;
  return {
    version: 1,
    transactionId: expectedId,
    state,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    instruction: raw.instruction,
    region,
    mask,
    maskSource,
    monitorId,
    position,
    originalWallpaperPath: raw.originalWallpaperPath as string,
    originalWallpaperHash: raw.originalWallpaperHash as string,
    originalWallpaperBytes: raw.originalWallpaperBytes,
    backupWallpaperPath: raw.backupWallpaperPath as string,
    editedWallpaperPath,
    editedWallpaperHash,
    editedWallpaperBytes,
    appliedAt,
    restoredAt,
    restoredWallpaperPath,
  };
}

async function readWallpaperManifest(assetDirectory: string, transactionId: string): Promise<{ readonly manifest: WallpaperInpaintManifest; readonly path: string }> {
  if (!isSafeTransactionId(transactionId)) {
    throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper transactionId is invalid');
  }
  const path = manifestPathFor(assetDirectory, transactionId);
  let raw: string;
  try {
    raw = await fs.readFile(path, 'utf8');
  } catch (error) {
    if ((error as { readonly code?: string }).code === 'ENOENT') {
      throw new WallpaperInpaintError('WALLPAPER_TRANSACTION_NOT_FOUND', 'wallpaper transaction manifest not found: ' + transactionId, error);
    }
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest is unreadable: ' + path, error);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (error) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest is not valid JSON: ' + path, error);
  }
  return { manifest: parseManifest(parsed, transactionId), path };
}

function validateStagedPng(bytes: Buffer): { readonly width: number; readonly height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 33 || !signature.every((byte, index) => bytes[index] === byte)) {
    throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_INVALID', 'wallpaper worker output is not a PNG image');
  }
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_INVALID', 'wallpaper worker output has no PNG IHDR header');
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_INVALID', 'wallpaper worker output has invalid PNG dimensions');
  }
  return { width, height };
}

export class WallpaperInpaintTransaction {
  private manifestValue: WallpaperInpaintManifest;
  private appliedValue = false;

  constructor(
    private readonly coordinator: WallpaperInpaintCoordinator,
    manifest: WallpaperInpaintManifest,
    private readonly manifestPath: string,
  ) {
    this.manifestValue = manifest;
  }

  get manifest(): WallpaperInpaintManifest {
    return this.manifestValue;
  }

  get applied(): boolean {
    return this.appliedValue;
  }

  get result(): WallpaperInpaintResult | null {
    return this.appliedValue ? resultFromManifest(this.manifestValue, this.manifestPath) : null;
  }

  async apply(signal?: AbortSignal): Promise<WallpaperInpaintResult> {
    if (this.appliedValue) {
      throw new WallpaperInpaintError('WALLPAPER_APPLY_FAILED', 'wallpaper transaction is already applied');
    }
    const editedPath = this.manifestValue.editedWallpaperPath;
    if (editedPath === null) {
      throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction has no staged edited image');
    }
    await this.coordinator.assertOriginalUnchanged(this.manifestValue);
    let adapterAttempted = false;
    let applied = false;
    try {
      adapterAttempted = true;
      await this.coordinator.setManifestWallpaper(editedPath, this.manifestValue, signal);
      applied = true;
      const appliedAt = this.coordinator.clockNow();
      const next: WallpaperInpaintManifest = {
        ...this.manifestValue,
        state: 'applied',
        appliedAt,
        updatedAt: appliedAt,
      };
      await writeWallpaperManifest(this.manifestPath, next);
      this.manifestValue = next;
      this.appliedValue = true;
      return resultFromManifest(next, this.manifestPath);
    } catch (error) {
      let rollbackFailure: unknown = null;
      if (adapterAttempted) {
        try {
          await this.coordinator.restoreManifestWallpaper(this.manifestValue, undefined);
        } catch (rollbackError) {
          rollbackFailure = rollbackError;
        }
      }
      this.appliedValue = false;
      let failed: WallpaperInpaintManifest = {
        ...this.manifestValue,
        state: 'failed',
        updatedAt: this.coordinator.clockNow(),
      };
      try {
        await writeWallpaperManifest(this.manifestPath, failed);
        this.manifestValue = failed;
      } catch { /* the apply failure below remains the actionable error */ }
      if (rollbackFailure !== null) {
        throw new WallpaperInpaintError(
          'WALLPAPER_APPLY_FAILED',
          'wallpaper apply failed and rollback also failed: ' + errorMessage(error) + ' / rollback: ' + errorMessage(rollbackFailure),
          error,
        );
      }
      if (error instanceof WallpaperInpaintError) throw error;
      throw new WallpaperInpaintError('WALLPAPER_APPLY_FAILED', 'wallpaper apply failed: ' + errorMessage(error), error);
    }
  }

  async rollback(signal?: AbortSignal): Promise<void> {
    if (!this.appliedValue) {
      if (this.manifestValue.state !== 'failed' && this.manifestValue.state !== 'restored') {
        const failed: WallpaperInpaintManifest = {
          ...this.manifestValue,
          state: 'failed',
          updatedAt: this.coordinator.clockNow(),
        };
        try {
          await writeWallpaperManifest(this.manifestPath, failed);
          this.manifestValue = failed;
        } catch { /* a pre-commit rollback must not mask the original failure */ }
      }
      return;
    }
    let restored;
    try {
      restored = await this.coordinator.restoreManifestWallpaper(this.manifestValue, signal);
    } catch (error) {
      if (error instanceof WallpaperInpaintError) throw error;
      throw new WallpaperInpaintError('WALLPAPER_RESTORE_FAILED', 'wallpaper rollback failed: ' + errorMessage(error), error);
    }
    const restoredAt = this.coordinator.clockNow();
    const next: WallpaperInpaintManifest = {
      ...this.manifestValue,
      state: 'restored',
      restoredAt,
      updatedAt: restoredAt,
      restoredWallpaperPath: restored.restoredWallpaperPath,
    };
    await writeWallpaperManifest(this.manifestPath, next);
    this.manifestValue = next;
    this.appliedValue = false;
  }
}

function resultFromManifest(manifest: WallpaperInpaintManifest, manifestPath: string): WallpaperInpaintResult {
  if (
    manifest.state !== 'applied'
    || manifest.editedWallpaperPath === null
    || manifest.editedWallpaperHash === null
    || manifest.editedWallpaperBytes === null
    || manifest.appliedAt === null
  ) {
    throw new WallpaperInpaintError('WALLPAPER_MANIFEST_INVALID', 'wallpaper transaction manifest is not an applied result');
  }
  return {
    transactionId: manifest.transactionId,
    manifestPath,
    originalWallpaperPath: manifest.originalWallpaperPath,
    originalWallpaperHash: manifest.originalWallpaperHash,
    originalWallpaperBytes: manifest.originalWallpaperBytes,
    backupWallpaperPath: manifest.backupWallpaperPath,
    editedWallpaperPath: manifest.editedWallpaperPath,
    editedWallpaperHash: manifest.editedWallpaperHash,
    editedWallpaperBytes: manifest.editedWallpaperBytes,
    monitorId: manifest.monitorId,
    position: manifest.position,
    instruction: manifest.instruction,
    region: manifest.region,
    mask: manifest.mask,
    maskSource: manifest.maskSource,
    createdAt: manifest.createdAt,
    appliedAt: manifest.appliedAt,
  };
}

export interface WallpaperInpaintReversibleAction extends ReversibleAction {
  readonly result: WallpaperInpaintResult | null;
}

export class WallpaperInpaintCoordinator {
  readonly assetDirectory: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly clockNow: () => number;
  private readonly wallpaper: DesktopWallpaperAdapter;
  private readonly inpainting: WallpaperInpaintBackend | undefined;
  private readonly segmentation: WallpaperSegmentationBackend | undefined;
  private readonly nextId: () => string;

  constructor(options: WallpaperInpaintCoordinatorOptions = {}) {
    this.assetDirectory = options.assetDirectory ?? defaultWallpaperInpaintDirectory();
    const timeoutMs = options.timeoutMs ?? WALLPAPER_INPAINT_DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > WALLPAPER_INPAINT_MAX_TIMEOUT_MS) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper timeoutMs is outside the bounded positive integer range');
    }
    this.timeoutMs = timeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? WALLPAPER_INPAINT_MAX_OUTPUT_BYTES;
    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper maxOutputBytes must be a positive integer');
    }
    this.maxOutputBytes = maxOutputBytes;
    this.wallpaper = options.wallpaper ?? new WindowsDesktopWallpaperAdapter({
      ...(options.desktopHelperPath !== undefined ? { helperPath: options.desktopHelperPath } : {}),
      ...(options.powershellPath !== undefined ? { powershellPath: options.powershellPath } : {}),
    });
    this.inpainting = options.inpainting;
    this.segmentation = options.segmentation;
    this.clockNow = options.now ?? Date.now;
    this.nextId = options.randomId ?? (() => 'wp-' + randomUUID());
    if (typeof this.assetDirectory !== 'string' || this.assetDirectory.trim().length === 0) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper asset directory must be non-empty');
    }
  }

  private newTransactionId(): string {
    const id = this.nextId();
    if (!isSafeTransactionId(id)) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'generated wallpaper transaction id is not a safe path segment');
    }
    return id;
  }

  async assertOriginalUnchanged(source: {
    readonly originalWallpaperPath: string;
    readonly originalWallpaperHash: string;
    readonly originalWallpaperBytes: number;
  }): Promise<void> {
    let info: { readonly hash: string; readonly bytes: number };
    try {
      const stat = await fs.stat(source.originalWallpaperPath);
      if (!stat.isFile()) throw new Error('not a file');
      info = await sha256File(source.originalWallpaperPath);
    } catch (error) {
      throw new WallpaperInpaintError('WALLPAPER_SOURCE_CHANGED', 'original wallpaper is missing or unreadable; refusing further mutation: ' + source.originalWallpaperPath, error);
    }
    if (info.hash !== source.originalWallpaperHash || info.bytes !== source.originalWallpaperBytes) {
      throw new WallpaperInpaintError('WALLPAPER_SOURCE_CHANGED', 'original wallpaper changed during the transaction; refusing to overwrite or apply stale output');
    }
  }

  /** @internal used by the reversible action commit. */
  async setManifestWallpaper(path: string, manifest: WallpaperInpaintManifest, signal?: AbortSignal): Promise<void> {
    await runWallpaperBounded(
      'desktop wallpaper apply',
      this.timeoutMs,
      signal,
      { timeout: 'WALLPAPER_APPLY_FAILED', cancelled: 'WALLPAPER_CANCELLED', failed: 'WALLPAPER_APPLY_FAILED' },
      async (boundedSignal) => {
        await this.wallpaper.setWallpaper(path, {
          monitorId: manifest.monitorId,
          position: manifest.position,
        }, boundedSignal);
      },
    );
  }

  /** @internal used by apply rollback and explicit restore. */
  async restoreManifestWallpaper(
    manifest: WallpaperInpaintManifest,
    signal?: AbortSignal,
  ): Promise<{ readonly restoredWallpaperPath: string; readonly restoredWallpaperHash: string; readonly usedBackup: boolean }> {
    let backupInfo: { readonly hash: string; readonly bytes: number };
    try {
      const backupStat = await fs.stat(manifest.backupWallpaperPath);
      if (!backupStat.isFile()) throw new Error('backup is not a file');
      backupInfo = await sha256File(manifest.backupWallpaperPath);
    } catch (error) {
      throw new WallpaperInpaintError('WALLPAPER_RESTORE_UNAVAILABLE', 'wallpaper backup is missing or unreadable: ' + manifest.backupWallpaperPath, error);
    }
    if (backupInfo.hash !== manifest.originalWallpaperHash || backupInfo.bytes !== manifest.originalWallpaperBytes) {
      throw new WallpaperInpaintError('WALLPAPER_RESTORE_UNAVAILABLE', 'wallpaper backup hash does not match the original snapshot');
    }
    let restoredPath = manifest.originalWallpaperPath;
    let usedBackup = false;
    try {
      const originalInfo = await sha256File(restoredPath);
      if (originalInfo.hash !== manifest.originalWallpaperHash || originalInfo.bytes !== manifest.originalWallpaperBytes) {
        restoredPath = manifest.backupWallpaperPath;
        usedBackup = true;
      }
    } catch {
      restoredPath = manifest.backupWallpaperPath;
      usedBackup = true;
    }
    await runWallpaperBounded(
      'desktop wallpaper restore',
      this.timeoutMs,
      signal,
      { timeout: 'WALLPAPER_RESTORE_FAILED', cancelled: 'WALLPAPER_RESTORE_FAILED', failed: 'WALLPAPER_RESTORE_FAILED' },
      async (boundedSignal) => {
        await this.wallpaper.setWallpaper(restoredPath, {
          monitorId: manifest.monitorId,
          position: manifest.position,
        }, boundedSignal);
      },
    );
    return { restoredWallpaperPath: restoredPath, restoredWallpaperHash: manifest.originalWallpaperHash, usedBackup };
  }

  async stage(
    input: WallpaperInpaintRequest,
    options: WallpaperInpaintRunOptions = {},
  ): Promise<WallpaperInpaintTransaction> {
    const request = validateWallpaperInpaintRequest(input);
    const signal = options.signal;
    if (signal?.aborted) throw new WallpaperInpaintError('WALLPAPER_CANCELLED', 'wallpaper inpainting request was cancelled');
    if (this.inpainting === undefined) {
      throw new WallpaperInpaintError('WALLPAPER_INPAINT_BACKEND_UNCONFIGURED', 'no wallpaper inpainting backend is configured');
    }
    if (request.mask === undefined && this.segmentation === undefined) {
      throw new WallpaperInpaintError('WALLPAPER_SEGMENTATION_UNCONFIGURED', 'wallpaper inpainting requires a mask or a configured segmentation backend');
    }
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    const inpainting = this.inpainting;
    await runWallpaperBounded(
      'wallpaper inpainting preflight',
      timeoutMs,
      signal,
      { timeout: 'WALLPAPER_BACKEND_TIMEOUT', cancelled: 'WALLPAPER_BACKEND_CANCELLED', failed: 'WALLPAPER_BACKEND_FAILED' },
      async () => { await inpainting.preflight?.(); },
    );
    if (request.mask === undefined && this.segmentation !== undefined) {
      const segmentation = this.segmentation;
      await runWallpaperBounded(
        'wallpaper segmentation preflight',
        timeoutMs,
        signal,
        { timeout: 'WALLPAPER_SEGMENTATION_TIMEOUT', cancelled: 'WALLPAPER_SEGMENTATION_CANCELLED', failed: 'WALLPAPER_SEGMENTATION_FAILED' },
        async () => { await segmentation.preflight?.(); },
      );
    }
    const snapshot = await runWallpaperBounded(
      'IDesktopWallpaper snapshot',
      timeoutMs,
      signal,
      { timeout: 'WALLPAPER_DESKTOP_TIMEOUT', cancelled: 'WALLPAPER_CANCELLED', failed: 'WALLPAPER_DESKTOP_FAILED' },
      async (boundedSignal) => this.wallpaper.getSnapshot(request.monitorId, boundedSignal),
    );
    if (typeof snapshot.wallpaperPath !== 'string' || snapshot.wallpaperPath.trim().length === 0) {
      throw new WallpaperInpaintError('WALLPAPER_SOURCE_MISSING', 'IDesktopWallpaper returned no source wallpaper path');
    }
    if (snapshot.monitorId !== null && typeof snapshot.monitorId !== 'string') {
      throw new WallpaperInpaintError('WALLPAPER_DESKTOP_FAILED', 'IDesktopWallpaper adapter returned an invalid monitorId');
    }
    const snapshotPosition = snapshot.position === null ? null : wallpaperPositionValue(snapshot.position);
    if (snapshot.position !== null && snapshotPosition === null) {
      throw new WallpaperInpaintError('WALLPAPER_DESKTOP_FAILED', 'IDesktopWallpaper adapter returned an invalid position');
    }
    const monitorId = request.monitorId ?? snapshot.monitorId ?? null;
    const originalWallpaperPath = resolvePath(snapshot.wallpaperPath);
    let originalBytes: Buffer;
    try {
      const sourceStat = await fs.stat(originalWallpaperPath);
      if (!sourceStat.isFile() || sourceStat.size <= 0) {
        throw new WallpaperInpaintError('WALLPAPER_SOURCE_MISSING', 'IDesktopWallpaper source image is not a non-empty file: ' + originalWallpaperPath);
      }
      originalBytes = await fs.readFile(originalWallpaperPath);
    } catch (error) {
      if (error instanceof WallpaperInpaintError) throw error;
      throw new WallpaperInpaintError('WALLPAPER_SOURCE_MISSING', 'IDesktopWallpaper source image is missing: ' + originalWallpaperPath, error);
    }
    const originalWallpaperHash = sha256Hex(originalBytes);
    const originalWallpaperBytes = originalBytes.length;
    const transactionId = this.newTransactionId();
    const stageDir = join(this.assetDirectory, transactionId);
    const manifestPath = manifestPathFor(this.assetDirectory, transactionId);
    try {
      await fs.mkdir(this.assetDirectory, { recursive: true, mode: 0o700 });
      await fs.mkdir(stageDir, { recursive: false, mode: 0o700 });
    } catch (error) {
      throw new WallpaperInpaintError('WALLPAPER_TRANSACTION_FAILED', 'wallpaper transaction staging directory could not be created: ' + stageDir, error);
    }
    const sourceExtension = extname(originalWallpaperPath).toLowerCase();
    const safeExtension = /^\.[a-z0-9]{1,10}$/.test(sourceExtension) ? sourceExtension : '.img';
    const backupWallpaperPath = join(stageDir, 'original' + safeExtension);
    const backupTemp = backupWallpaperPath + '.partial';
    try {
      await fs.copyFile(originalWallpaperPath, backupTemp, fsConstants.COPYFILE_EXCL);
      const check = await sha256File(backupTemp);
      if (check.hash !== originalWallpaperHash || check.bytes !== originalWallpaperBytes) {
        throw new WallpaperInpaintError('WALLPAPER_SOURCE_CHANGED', 'original wallpaper changed while creating its backup copy');
      }
      await fs.rename(backupTemp, backupWallpaperPath);
      await this.assertOriginalUnchanged({
        originalWallpaperPath, originalWallpaperHash, originalWallpaperBytes,
      });
    } catch (error) {
      await fs.unlink(backupTemp).catch(() => {});
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      if (error instanceof WallpaperInpaintError) throw error;
      throw new WallpaperInpaintError('WALLPAPER_BACKUP_FAILED', 'could not create immutable wallpaper backup: ' + backupWallpaperPath + ': ' + errorMessage(error), error);
    }

    let mask = request.mask;
    let maskSource: 'request' | 'segmentation' = 'request';
    if (mask === undefined) {
      const segmentation = this.segmentation!;
      let candidate: WallpaperMaskInput;
      try {
        candidate = await runWallpaperBounded(
          'wallpaper segmentation backend',
          timeoutMs,
          signal,
          { timeout: 'WALLPAPER_SEGMENTATION_TIMEOUT', cancelled: 'WALLPAPER_SEGMENTATION_CANCELLED', failed: 'WALLPAPER_SEGMENTATION_FAILED' },
          async (boundedSignal) => segmentation.segment({
            imagePath: backupWallpaperPath,
            region: request.region,
            instruction: request.instruction,
            timeoutMs,
            signal: boundedSignal,
          }),
        );
        mask = validateWallpaperMask(candidate, request.region);
        maskSource = 'segmentation';
      } catch (error) {
        await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        if (error instanceof WallpaperInpaintError) throw error;
        throw new WallpaperInpaintError('WALLPAPER_SEGMENTATION_FAILED', 'wallpaper segmentation failed: ' + errorMessage(error), error);
      }
    }
    const createdAt = this.clockNow();
    let manifest: WallpaperInpaintManifest = {
      version: 1,
      transactionId,
      state: 'staged',
      createdAt,
      updatedAt: createdAt,
      instruction: request.instruction,
      region: request.region,
      mask,
      maskSource,
      monitorId,
      position: snapshotPosition,
      originalWallpaperPath,
      originalWallpaperHash,
      originalWallpaperBytes,
      backupWallpaperPath,
      editedWallpaperPath: null,
      editedWallpaperHash: null,
      editedWallpaperBytes: null,
      appliedAt: null,
      restoredAt: null,
      restoredWallpaperPath: null,
    };
    await writeWallpaperManifest(manifestPath, manifest);
    const partialPath = join(stageDir, 'edited.partial.png');
    const editedWallpaperPath = join(stageDir, 'edited.png');
    try {
      await runWallpaperBounded(
        'wallpaper inpainting backend',
        timeoutMs,
        signal,
        { timeout: 'WALLPAPER_BACKEND_TIMEOUT', cancelled: 'WALLPAPER_BACKEND_CANCELLED', failed: 'WALLPAPER_BACKEND_FAILED' },
        async (boundedSignal) => inpainting.inpaint({
          imagePath: backupWallpaperPath,
          outputPath: partialPath,
          mask,
          region: request.region,
          instruction: request.instruction,
          timeoutMs,
          signal: boundedSignal,
          ...(request.seed !== undefined ? { seed: request.seed } : {}),
        }),
      );
      const outputStat = await fs.stat(partialPath).catch((error: unknown) => {
        if ((error as { readonly code?: string }).code === 'ENOENT') {
          throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_MISSING', 'wallpaper inpainting worker did not create the staged output');
        }
        throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_INVALID', 'wallpaper worker output is unreadable', error);
      });
      if (!outputStat.isFile()) {
        throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_INVALID', 'wallpaper worker output is not a file');
      }
      if (outputStat.size <= 0) {
        throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_INVALID', 'wallpaper worker output is empty');
      }
      if (outputStat.size > this.maxOutputBytes) {
        throw new WallpaperInpaintError('WALLPAPER_WORKER_OUTPUT_TOO_LARGE', 'wallpaper worker output exceeds the configured byte cap');
      }
      const editedBytes = await fs.readFile(partialPath);
      validateStagedPng(editedBytes);
      const editedWallpaperHash = sha256Hex(editedBytes);
      if (editedWallpaperHash === originalWallpaperHash) {
        throw new WallpaperInpaintError('WALLPAPER_OUTPUT_UNCHANGED', 'wallpaper worker output is byte-identical to the original; refusing to apply a no-op');
      }
      await fs.rename(partialPath, editedWallpaperPath);
      const updatedAt = this.clockNow();
      manifest = {
        ...manifest,
        editedWallpaperPath,
        editedWallpaperHash,
        editedWallpaperBytes: editedBytes.length,
        updatedAt,
      };
      await writeWallpaperManifest(manifestPath, manifest);
      return new WallpaperInpaintTransaction(this, manifest, manifestPath);
    } catch (error) {
      await fs.unlink(partialPath).catch(() => {});
      try {
        const failed: WallpaperInpaintManifest = {
          ...manifest,
          state: 'failed',
          updatedAt: this.clockNow(),
          ...(manifest.editedWallpaperPath !== null && manifest.editedWallpaperHash !== null && manifest.editedWallpaperBytes !== null
            ? { editedWallpaperPath: manifest.editedWallpaperPath, editedWallpaperHash: manifest.editedWallpaperHash, editedWallpaperBytes: manifest.editedWallpaperBytes }
            : {}),
        };
        await writeWallpaperManifest(manifestPath, failed);
      } catch { /* the primary worker/validation error is more actionable */ }
      if (error instanceof WallpaperInpaintError) throw error;
      throw new WallpaperInpaintError('WALLPAPER_TRANSACTION_FAILED', 'wallpaper staging transaction failed: ' + errorMessage(error), error);
    }
  }

  async run(input: WallpaperInpaintRequest, options: WallpaperInpaintRunOptions = {}): Promise<WallpaperInpaintResult> {
    const transaction = await this.stage(input, options);
    return transaction.apply(options.signal);
  }

  async restore(transactionId: string, options: WallpaperInpaintRunOptions = {}): Promise<WallpaperInpaintRestoreResult> {
    const { manifest, path } = await readWallpaperManifest(this.assetDirectory, transactionId);
    if (manifest.state === 'restored') {
      return {
        transactionId,
        restoredWallpaperPath: manifest.restoredWallpaperPath ?? manifest.originalWallpaperPath,
        restoredWallpaperHash: manifest.originalWallpaperHash,
        usedBackup: manifest.restoredWallpaperPath === manifest.backupWallpaperPath,
        alreadyRestored: true,
        restoredAt: manifest.restoredAt ?? this.clockNow(),
      };
    }
    if (manifest.state !== 'applied') {
      throw new WallpaperInpaintError('WALLPAPER_TRANSACTION_NOT_APPLIED', 'wallpaper transaction is not applied (state=' + manifest.state + ') and cannot be restored');
    }
    const restored = await this.restoreManifestWallpaper(manifest, options.signal);
    const restoredAt = this.clockNow();
    const next: WallpaperInpaintManifest = {
      ...manifest,
      state: 'restored',
      restoredAt,
      updatedAt: restoredAt,
      restoredWallpaperPath: restored.restoredWallpaperPath,
    };
    await writeWallpaperManifest(path, next);
    return {
      transactionId,
      restoredWallpaperPath: restored.restoredWallpaperPath,
      restoredWallpaperHash: restored.restoredWallpaperHash,
      usedBackup: restored.usedBackup,
      alreadyRestored: false,
      restoredAt,
    };
  }

  createReversibleAction(
    op: ActionOp,
    request: WallpaperInpaintRequest,
    signal?: AbortSignal,
  ): WallpaperInpaintReversibleAction {
    if (op.kind !== WALLPAPER_INPAINT_ACTION_KIND) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'createReversibleAction requires a wallpaper.inpaint action');
    }
    if (op.irreversible === true) {
      throw new WallpaperInpaintError('WALLPAPER_INVALID_REQUEST', 'wallpaper.inpaint must stay reversible');
    }
    let transaction: WallpaperInpaintTransaction | undefined;
    let result: WallpaperInpaintResult | null = null;
    const action: WallpaperInpaintReversibleAction = {
      op,
      get result() { return result; },
      prepare: async () => {
        transaction = await this.stage(request, signal !== undefined ? { signal } : {});
        result = null;
      },
      commit: async () => {
        if (!transaction) throw new WallpaperInpaintError('WALLPAPER_TRANSACTION_FAILED', 'wallpaper transaction was not prepared');
        result = await transaction.apply(signal);
      },
      rollback: async () => {
        if (transaction) await transaction.rollback();
        result = null;
      },
    };
    return action;
  }
}
