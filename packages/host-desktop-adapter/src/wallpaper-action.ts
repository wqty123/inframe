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

/**
 * Scenario G wallpaper replacement as an `IReversibleAction` (metadata kind
 * `wallpaper_replace`). Non-destructive: never overwrites the user's original
 * file; `rollback()` restores the previous wallpaper path. Compatible with
 * `TransactionCoordinator.execute()`; the commit payload carries
 * `{ monitorId, previousWallpaperPath, previousHash, newWallpaperPath }` for
 * the Recall Ledger.
 */
export function createDesktopWallpaperReplaceAction(
  wallpaper: DesktopWallpaperPort,
  options: DesktopWallpaperReplaceOptions,
): IReversibleAction {
  const newPath = options.newWallpaperPath?.trim() ?? '';
  if (!options || typeof options.sessionId !== 'string' || options.sessionId.length === 0 || newPath.length === 0) {
    throw new DesktopWallpaperError('WALLPAPER_REPLACE_INVALID', 'sessionId and newWallpaperPath are required');
  }
  const monitorId = options.monitorId;
  const actionId = options.actionId ?? `wallpaper_replace:${monitorId ?? 'primary'}:${(wallpaperActionCounter += 1).toString(36)}`;

  let previous: DesktopWallpaperSnapshot | null = null;
  let prepared = false;
  let applied = false;
  let committed = false;

  return {
    metadata: {
      actionId,
      kind: 'wallpaper_replace',
      description: options.description ?? `Replace wallpaper${monitorId ? ` on ${monitorId}` : ''} with ${newPath}`,
      sessionId: options.sessionId,
    },

    async prepare(): Promise<void> {
      let snapshot: DesktopWallpaperSnapshot | null;
      try {
        snapshot = await wallpaper.getWallpaper(monitorId);
      } catch (err) {
        throw new DesktopWallpaperError(
          'WALLPAPER_UNAVAILABLE',
          `Failed to read current wallpaper: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!snapshot || typeof snapshot.path !== 'string' || snapshot.path.length === 0) {
        throw new DesktopWallpaperError('WALLPAPER_UNAVAILABLE', 'Current wallpaper path could not be resolved');
      }
      if (options.expectedPreviousHash !== undefined && snapshot.hash !== options.expectedPreviousHash) {
        throw new DesktopWallpaperError(
          'WALLPAPER_PREVIOUS_MISMATCH',
          `Current wallpaper hash ${String(snapshot.hash)} does not match expected ${options.expectedPreviousHash}`,
        );
      }
      previous = { ...snapshot };
      prepared = true;
      applied = false;
      committed = false;
    },

    async preview(): Promise<void> {
      if (!prepared) {
        throw new DesktopWallpaperError('WALLPAPER_ACTION_NOT_PREPARED', 'preview() called before prepare()');
      }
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
      committed = true;
      return {
        monitorId: monitorId ?? 'primary',
        previousWallpaperPath: previous.path,
        ...(previous.hash === undefined ? {} : { previousHash: previous.hash }),
        newWallpaperPath: newPath,
      };
    },

    async rollback(): Promise<void> {
      if (!applied || previous === null) return;
      if (!committed && !applied) return;
      await wallpaper.setWallpaper(previous.path, monitorId);
      applied = false;
      committed = false;
    },
  };
}
