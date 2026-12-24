import type { IReversibleAction } from '@inframe/core-types';

export interface DesktopWallpaperSnapshot {
  readonly path: string;
  readonly hash?: string;
  readonly monitorId?: string;
}

/**
 * Port over `IDesktopWallpaper` (Win32 COM) with registry / `SystemParametersInfoW`
 * fallbacks. Paths are the original full-resolution wallpaper files, never screenshots.
 */
export interface DesktopWallpaperPort {
  getWallpaper(monitorId?: string): Promise<DesktopWallpaperSnapshot | null>;
  setWallpaper(path: string, monitorId?: string): Promise<void>;
}

export type DesktopWallpaperErrorCode =
  | 'WALLPAPER_REPLACE_INVALID'
  | 'WALLPAPER_ACTION_NOT_PREPARED'
  | 'WALLPAPER_ACTION_ALREADY_APPLIED'
  | 'WALLPAPER_UNAVAILABLE'
  | 'WALLPAPER_PREVIOUS_MISMATCH';

export class DesktopWallpaperError extends Error {
  readonly code: DesktopWallpaperErrorCode;

  constructor(code: DesktopWallpaperErrorCode, message: string) {
    super(message);
    this.name = 'DesktopWallpaperError';
    this.code = code;
  }
}

export interface DesktopWallpaperReplaceOptions {
  readonly sessionId: string;
  readonly newWallpaperPath: string;
  readonly actionId?: string;
  /** Target monitor; omitted = primary / all monitors depending on the port. */
  readonly monitorId?: string;
  readonly description?: string;
  /** Optional optimistic-concurrency guard: fail prepare if the current wallpaper hash differs. */
  readonly expectedPreviousHash?: string;
}

let wallpaperActionCounter = 0;

function invalid(message: string): DesktopWallpaperError {
  return new DesktopWallpaperError('WALLPAPER_REPLACE_INVALID', message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

interface NormalizedOptions {
  readonly sessionId: string;
  readonly newPath: string;
  readonly actionId: string | undefined;
  readonly monitorId: string | undefined;
  readonly description: string | undefined;
  readonly expectedPreviousHash: string | undefined;
}

/**
 * Validates untrusted caller input before any property is dereferenced so
 * malformed options always surface as a typed `DesktopWallpaperError` instead
 * of a `TypeError`.
 */
function normalizeOptions(wallpaper: DesktopWallpaperPort, options: DesktopWallpaperReplaceOptions): NormalizedOptions {
  if (
    !wallpaper ||
    typeof wallpaper !== 'object' ||
    typeof wallpaper.getWallpaper !== 'function' ||
    typeof wallpaper.setWallpaper !== 'function'
  ) {
    throw invalid('wallpaper port with getWallpaper() and setWallpaper() is required');
  }
  if (!options || typeof options !== 'object') {
    throw invalid('options are required');
  }
  if (!isNonEmptyString(options.sessionId)) {
    throw invalid('sessionId must be a non-empty string');
  }
  if (!isNonEmptyString(options.newWallpaperPath)) {
    throw invalid('newWallpaperPath must be a non-empty string');
  }
  if (options.actionId !== undefined && !isNonEmptyString(options.actionId)) {
    throw invalid('actionId must be a non-empty string when provided');
  }
  if (options.monitorId !== undefined && !isNonEmptyString(options.monitorId)) {
    throw invalid('monitorId must be a non-empty string when provided');
  }
  if (options.description !== undefined && typeof options.description !== 'string') {
    throw invalid('description must be a string when provided');
  }
  if (options.expectedPreviousHash !== undefined && !isNonEmptyString(options.expectedPreviousHash)) {
    throw invalid('expectedPreviousHash must be a non-empty string when provided');
  }
  return {
    sessionId: options.sessionId.trim(),
    newPath: options.newWallpaperPath.trim(),
    actionId: options.actionId?.trim(),
    monitorId: options.monitorId?.trim(),
    description: options.description?.trim() ? options.description : undefined,
    expectedPreviousHash: options.expectedPreviousHash,
  };
}

/**
 * Scenario G wallpaper replacement as an `IReversibleAction` (metadata kind
 * `wallpaper_replace`). Non-destructive: never overwrites the user's original
 * file; `rollback()` restores the previous wallpaper path. Compatible with
 * `TransactionCoordinator.execute()`; the commit payload carries
 * `{ monitorId, previousWallpaperPath, previousHash, newWallpaperPath }` for
 * the Recall Ledger (`previousHash` is omitted when the port does not expose one).
 *
 * State machine (fail-closed):
 * - `prepare()` records the current wallpaper snapshot; it is refused while the
 *   replacement wallpaper is applied (`WALLPAPER_ACTION_ALREADY_APPLIED`) so a
 *   re-prepare can never drop the previous-wallpaper tracking.
 * - `preview()` / `commit()` only mark the action applied after `setWallpaper`
 *   resolves; a rejected apply leaves nothing to undo.
 * - `rollback()` restores the previous wallpaper whenever it is applied
 *   (previewed or committed), is idempotent, and keeps the action applied on
 *   failure so a retry (or the transaction coordinator) can restore it later.
 */
export function createDesktopWallpaperReplaceAction(
  wallpaper: DesktopWallpaperPort,
  options: DesktopWallpaperReplaceOptions,
): IReversibleAction {
  const normalized = normalizeOptions(wallpaper, options);
  const { sessionId, newPath, monitorId, expectedPreviousHash } = normalized;
  const actionId =
    normalized.actionId ?? `wallpaper_replace:${monitorId ?? 'primary'}:${(wallpaperActionCounter += 1).toString(36)}`;
  const description =
    normalized.description ?? `Replace wallpaper${monitorId ? ` on ${monitorId}` : ''} with ${newPath}`;

  let previous: DesktopWallpaperSnapshot | null = null;
  let prepared = false;
  let applied = false;

  return {
    metadata: {
      actionId,
      kind: 'wallpaper_replace',
      description,
      sessionId,
    },

    async prepare(): Promise<void> {
      if (applied) {
        throw new DesktopWallpaperError(
          'WALLPAPER_ACTION_ALREADY_APPLIED',
          'prepare() refused while the replacement wallpaper is applied; rollback() first',
        );
      }
      let snapshot: DesktopWallpaperSnapshot | null;
      try {
        snapshot = await wallpaper.getWallpaper(monitorId);
      } catch (err) {
        throw new DesktopWallpaperError(
          'WALLPAPER_UNAVAILABLE',
          `Failed to read current wallpaper: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!snapshot || typeof snapshot.path !== 'string' || snapshot.path.trim().length === 0) {
        throw new DesktopWallpaperError('WALLPAPER_UNAVAILABLE', 'Current wallpaper path could not be resolved');
      }
      if (snapshot.hash !== undefined && typeof snapshot.hash !== 'string') {
        throw new DesktopWallpaperError('WALLPAPER_UNAVAILABLE', 'Current wallpaper hash is malformed');
      }
      if (expectedPreviousHash !== undefined && snapshot.hash !== expectedPreviousHash) {
        throw new DesktopWallpaperError(
          'WALLPAPER_PREVIOUS_MISMATCH',
          `Current wallpaper hash ${String(snapshot.hash)} does not match expected ${expectedPreviousHash}`,
        );
      }
      // Only commit to the new snapshot once every check passed.
      previous = { ...snapshot };
      prepared = true;
      // `applied` is guaranteed false here (checked above).
    },

    async preview(): Promise<void> {
      if (!prepared || previous === null) {
        throw new DesktopWallpaperError('WALLPAPER_ACTION_NOT_PREPARED', 'preview() called before prepare()');
      }
      if (applied) return;
      await wallpaper.setWallpaper(newPath, monitorId);
      applied = true;
    },

    async commit(): Promise<Record<string, unknown>> {
      if (!prepared || previous === null) {
        throw new DesktopWallpaperError('WALLPAPER_ACTION_NOT_PREPARED', 'commit() called before prepare()');
      }
      if (!applied) {
        await wallpaper.setWallpaper(newPath, monitorId);
        applied = true;
      }
      return {
        monitorId: monitorId ?? 'primary',
        previousWallpaperPath: previous.path,
        ...(previous.hash === undefined ? {} : { previousHash: previous.hash }),
        newWallpaperPath: newPath,
      };
    },

    async rollback(): Promise<void> {
      if (!applied || previous === null) return;
      // Keep `applied` intact when the restore fails so the caller can retry
      // instead of silently leaking the replacement.
      await wallpaper.setWallpaper(previous.path, monitorId);
      applied = false;
    },
  };
}
