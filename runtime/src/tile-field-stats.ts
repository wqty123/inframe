/**
 * #374 node.peel T0 TileField background classification -> textureTile derivation.
 *
 * PR #393 made `node.peel` run the real backdrop synthesis RPC but left
 * `textureTile` as an explicit payload switch. This pure-TS module derives the
 * flag from the T0 TileField classification (the same 64px / 1-4 downsample
 * TileKind taxonomy as native/win-layer1/src/tile_field.rs):
 *
 *   explicit payload flag (true or false) > T0 statistics > safe fallback false
 *
 * Only classification metadata crosses this boundary: no pixels are invented.
 * When T0 statistics are missing, malformed, empty, or too low-coverage, the
 * result is the non-texture ring path (safe fallback), never a fabricated
 * texture result and never a fabricated image patch.
 *
 * T0 TileKind codes (Rust TileKind repr):
 *   0 = flat, 1 = gradient, 2 = texture, 3 = photo, 4 = unknown.
 */

import type { Rect } from './types.js';

/** Native T0 tile edge in physical pixels (tile_field.rs TILE_SIZE). */
export const T0_TILE_SIZE_PX = 64;

export const T0_TILE_KINDS = ['flat', 'gradient', 'texture', 'photo', 'unknown'] as const;
export type T0TileKind = (typeof T0_TILE_KINDS)[number];

const T0_TILE_KIND_BY_CODE: Readonly<Record<number, T0TileKind>> = {
  0: 'flat',
  1: 'gradient',
  2: 'texture',
  3: 'photo',
  4: 'unknown',
};
const T0_TILE_KIND_SET: ReadonlySet<string> = new Set(T0_TILE_KINDS);

/** Minimum share of known (classified) tiles before statistics are trusted. */
export const T0_TEXTURE_TILE_MIN_KNOWN_SHARE = 0.5;
/** Minimum share of known tiles classified T0 'texture' to select the tile path. */
export const T0_TEXTURE_TILE_MIN_TEXTURE_SHARE = 0.5;

/** One compact T0 TileField classification observation (no pixels, metadata only). */
export interface T0TileFieldSnapshot {
  /** Frame width in physical pixels. */
  readonly width: number;
  /** Frame height in physical pixels. */
  readonly height: number;
  /** Tile edge in physical pixels (default 64, the T0 TileField value). */
  readonly tileSize?: number;
  /** Screen-space physical pixel origin of the field top-left (default 0,0). */
  readonly originX?: number;
  readonly originY?: number;
  /** Optional explicit grid dims; default ceil(width / tileSize), ceil(height / tileSize). */
  readonly cols?: number;
  readonly rows?: number;
  /** Row-major T0 TileKind names or Rust enum codes (length = cols * rows). */
  readonly kinds: readonly (T0TileKind | number)[];
  /** Optional observation wall time; lets callers reject stale snapshots. */
  readonly capturedAtMs?: number;
  readonly throttled10Hz?: boolean;
}

/** Per-region T0 classification aggregate for the node box (known-only shares). */
export interface T0TileFieldRegionStats {
  readonly totalTiles: number;
  readonly knownTiles: number;
  readonly flat: number;
  readonly gradient: number;
  readonly texture: number;
  readonly photo: number;
  readonly unknown: number;
  /** texture / knownTiles (0 when no known tiles). */
  readonly textureShare: number;
  readonly photoShare: number;
  /** unknown / totalTiles. */
  readonly unknownShare: number;
}

export type T0TextureTileDecisionSource = 'explicit' | 't0_tile_field' | 'fallback';

export interface T0TextureTileDecision {
  readonly textureTile: boolean;
  readonly source: T0TextureTileDecisionSource;
  /** Stable explanation code (see TEXTURE_TILE_REASONS below). */
  readonly reason: T0TextureTileReason;
}

export type T0TextureTileReason =
  | 'EXPLICIT_TEXTURE_TILE_PAYLOAD'
  | 'T0_TILE_FIELD_UNAVAILABLE'
  | 'T0_TILE_FIELD_EMPTY'
  | 'T0_TILE_FIELD_INVALID'
  | 'T0_TILE_FIELD_NO_KNOWN_TILES'
  | 'T0_TILE_FIELD_LOW_KNOWN_COVERAGE'
  | 'T0_BACKGROUND_TEXTURE_DOMINANT'
  | 'T0_BACKGROUND_NOT_TEXTURE';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function finitePositive(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Normalize a T0 TileKind name or Rust enum code; unknown values map to 'unknown'. */
export function normalizeT0TileKind(value: unknown): T0TileKind {
  if (typeof value === 'number') {
    return T0_TILE_KIND_BY_CODE[value] ?? 'unknown';
  }
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (T0_TILE_KIND_SET.has(lowered)) return lowered as T0TileKind;
    if (/^[0-4]$/.test(lowered)) return T0_TILE_KIND_BY_CODE[Number(lowered)] ?? 'unknown';
  }
  return 'unknown';
}

/**
 * Aggregate T0 tile classifications for tiles intersecting `region`.
 *
 * `field` is validated defensively (untrusted JSON): malformed dimensions,
 * mismatched kinds length, empty/zero-area regions and non-finite values yield
 * null rather than guessing. Unknown kinds stay in `unknown` and never count
 * toward the texture numerator or denominator.
 */
export function t0TileFieldRegionStats(field: unknown, region: unknown): T0TileFieldRegionStats | null {
  if (!isRecord(field) || !isRecord(region)) return null;
  const width = finitePositive(field.width);
  const height = finitePositive(field.height);
  if (width === undefined || height === undefined) return null;
  const tileSize = field.tileSize === undefined ? T0_TILE_SIZE_PX : finitePositive(field.tileSize);
  if (tileSize === undefined || tileSize <= 0) return null;
  const originX = field.originX === undefined ? 0 : finiteNumber(field.originX);
  const originY = field.originY === undefined ? 0 : finiteNumber(field.originY);
  if (originX === undefined || originY === undefined) return null;
  const expectedCols = Math.ceil(width / tileSize);
  const expectedRows = Math.ceil(height / tileSize);
  const cols = field.cols === undefined ? expectedCols : field.cols;
  const rows = field.rows === undefined ? expectedRows : field.rows;
  if (!isNonNegativeInteger(cols) || !isNonNegativeInteger(rows) || cols === 0 || rows === 0) return null;

  const rawKinds = field.kinds !== undefined ? field.kinds : field.tileKinds;
  if (!Array.isArray(rawKinds) || rawKinds.length !== cols * rows) return null;

  const rx = finiteNumber(region.x);
  const ry = finiteNumber(region.y);
  const rw = finitePositive(region.width);
  const rh = finitePositive(region.height);
  if (rx === undefined || ry === undefined || rw === undefined || rh === undefined) return null;

  const startCol = Math.max(0, Math.floor((rx - originX) / tileSize));
  const endCol = Math.min(cols - 1, Math.floor((rx + rw - 1e-9 - originX) / tileSize));
  const startRow = Math.max(0, Math.floor((ry - originY) / tileSize));
  const endRow = Math.min(rows - 1, Math.floor((ry + rh - 1e-9 - originY) / tileSize));
  if (startCol > endCol || startRow > endRow) return null;

  let flat = 0;
  let gradient = 0;
  let texture = 0;
  let photo = 0;
  let unknown = 0;
  for (let row = startRow; row <= endRow; row += 1) {
    for (let col = startCol; col <= endCol; col += 1) {
      const kind = normalizeT0TileKind(rawKinds[row * cols + col]);
      if (kind === 'flat') flat += 1;
      else if (kind === 'gradient') gradient += 1;
      else if (kind === 'texture') texture += 1;
      else if (kind === 'photo') photo += 1;
      else unknown += 1;
    }
  }
  const totalTiles = flat + gradient + texture + photo + unknown;
  if (totalTiles === 0) return null;
  const knownTiles = totalTiles - unknown;
  return {
    totalTiles,
    knownTiles,
    flat,
    gradient,
    texture,
    photo,
    unknown,
    textureShare: knownTiles > 0 ? texture / knownTiles : 0,
    photoShare: knownTiles > 0 ? photo / knownTiles : 0,
    unknownShare: unknown / totalTiles,
  };
}

/** Aggregate the whole TileField (convenience when no node region is needed). */
export function t0TileFieldStats(field: unknown): T0TileFieldRegionStats | null {
  if (!isRecord(field)) return null;
  for (const key of ['width', 'height'] as const) {
    if (finitePositive(field[key]) === undefined) return null;
  }
  const width = finitePositive(field.width)!;
  const height = finitePositive(field.height)!;
  return t0TileFieldRegionStats(field, { x: 0, y: 0, width, height });
}

/**
 * Decide textureTile from T0 region stats.
 *
 * Requires enough classified coverage (>=50% known, at least one known tile)
 * and a texture-dominant background (>=50% of known tiles are 'texture' and
 * more than the photo share). Everything else falls back to textureTile=false:
 * solid/plane path, ghost-slot fallback remains native's honest no-pixel path.
 */
export function deriveTextureTileFromStats(stats: T0TileFieldRegionStats | null | undefined): T0TextureTileDecision {
  if (stats === null || stats === undefined) {
    return { textureTile: false, source: 'fallback', reason: 'T0_TILE_FIELD_UNAVAILABLE' };
  }
  if (!isRecord(stats)) {
    return { textureTile: false, source: 'fallback', reason: 'T0_TILE_FIELD_INVALID' };
  }
  const flat = stats.flat;
  const gradient = stats.gradient;
  const texture = stats.texture;
  const photo = stats.photo;
  const unknown = stats.unknown;
  const countsValid = [flat, gradient, texture, photo, unknown]
    .every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (!countsValid) {
    return { textureTile: false, source: 'fallback', reason: 'T0_TILE_FIELD_INVALID' };
  }
  const total = flat + gradient + texture + photo + unknown;
  if (total === 0) {
    return { textureTile: false, source: 'fallback', reason: 'T0_TILE_FIELD_EMPTY' };
  }
  const known = total - unknown;
  if (known === 0) {
    return { textureTile: false, source: 'fallback', reason: 'T0_TILE_FIELD_NO_KNOWN_TILES' };
  }
  if (known / total < T0_TEXTURE_TILE_MIN_KNOWN_SHARE) {
    return { textureTile: false, source: 'fallback', reason: 'T0_TILE_FIELD_LOW_KNOWN_COVERAGE' };
  }
  const textureShare = texture / known;
  const photoShare = photo / known;
  if (textureShare >= T0_TEXTURE_TILE_MIN_TEXTURE_SHARE && textureShare > photoShare) {
    return { textureTile: true, source: 't0_tile_field', reason: 'T0_BACKGROUND_TEXTURE_DOMINANT' };
  }
  return { textureTile: false, source: 't0_tile_field', reason: 'T0_BACKGROUND_NOT_TEXTURE' };
}

/**
 * Read an explicit node.peel textureTile override from the action payload.
 * `textureTile` and the legacy alias `isTextureTile` both accept booleans;
 * any explicit true wins (legacy OR behavior), an explicit false is honored
 * only when neither flag is true. Non-boolean values are not overrides.
 */
export function readNodePeelTextureTileOverride(payload: unknown): boolean | undefined {
  if (!isRecord(payload)) return undefined;
  if (payload.textureTile === true || payload.isTextureTile === true) return true;
  if (payload.textureTile === false || payload.isTextureTile === false) return false;
  return undefined;
}

/**
 * Full precedence resolution: explicit payload -> derived T0 stats -> fallback false.
 * This pure function is the single source of truth used by node.peel.
 */
export function resolveNodePeelTextureTile(input: {
  readonly explicit?: boolean;
  readonly stats?: T0TileFieldRegionStats | null;
} = {}): T0TextureTileDecision {
  if (input.explicit === true || input.explicit === false) {
    return { textureTile: input.explicit, source: 'explicit', reason: 'EXPLICIT_TEXTURE_TILE_PAYLOAD' };
  }
  return deriveTextureTileFromStats(input.stats);
}
