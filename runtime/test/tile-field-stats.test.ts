import test from 'node:test';
import assert from 'node:assert/strict';
import {
  T0_TEXTURE_TILE_MIN_KNOWN_SHARE,
  T0_TEXTURE_TILE_MIN_TEXTURE_SHARE,
  deriveTextureTileFromStats,
  normalizeT0TileKind,
  readNodePeelTextureTileOverride,
  resolveNodePeelTextureTile,
  t0TileFieldRegionStats,
  t0TileFieldStats,
  type T0TileFieldRegionStats,
  type T0TileFieldSnapshot,
} from '../src/index.js';

const KINDS = [
  'flat', 'flat', 'gradient', 'gradient',
  'texture', 'texture', 'texture', 'photo',
  'unknown', 'flat', 'texture', 'photo',
] as const;
const FIELD: T0TileFieldSnapshot = { width: 256, height: 192, tileSize: 64, kinds: KINDS };
const CTRL_FIELD: T0TileFieldSnapshot = { width: 256, height: 192, tileSize: 64, kinds: KINDS };

test('#374 tile-field-stats: normalize T0 kind names/codes and explicit payload override precedence', () => {
  assert.equal(normalizeT0TileKind(0), 'flat');
  assert.equal(normalizeT0TileKind(1), 'gradient');
  assert.equal(normalizeT0TileKind(2), 'texture');
  assert.equal(normalizeT0TileKind(3), 'photo');
  assert.equal(normalizeT0TileKind(4), 'unknown');
  assert.equal(normalizeT0TileKind('Texture'), 'texture');
  assert.equal(normalizeT0TileKind('  PHOTO '), 'photo');
  assert.equal(normalizeT0TileKind(7), 'unknown');
  assert.equal(normalizeT0TileKind('not-a-kind'), 'unknown');

  assert.equal(readNodePeelTextureTileOverride({ textureTile: true }), true);
  assert.equal(readNodePeelTextureTileOverride({ isTextureTile: true }), true);
  assert.equal(readNodePeelTextureTileOverride({ textureTile: false }), false);
  assert.equal(readNodePeelTextureTileOverride({ isTextureTile: false }), false);
  // Legacy OR behavior for conflicting true flags wins over an explicit false.
  assert.equal(readNodePeelTextureTileOverride({ textureTile: true, isTextureTile: false }), true);
  assert.equal(readNodePeelTextureTileOverride({ textureTile: false, isTextureTile: true }), true);
  // Non-boolean values are not explicit overrides.
  assert.equal(readNodePeelTextureTileOverride({ textureTile: 'true', isTextureTile: 1 }), undefined);
  assert.equal(readNodePeelTextureTileOverride(null), undefined);
  assert.equal(readNodePeelTextureTileOverride('textureTile'), undefined);
});

test('#374 tile-field-stats: region stats intersect only the node box tiles, honoring origin and partial boxes', () => {
  const row1 = t0TileFieldRegionStats(FIELD, { x: 0, y: 64, width: 128, height: 64 });
  assert.ok(row1);
  assert.equal(row1.totalTiles, 2);
  assert.equal(row1.texture, 2);
  assert.equal(row1.textureShare, 1);
  assert.equal(row1.unknown, 0);
  assert.equal(row1.unknownShare, 0);

  // Partially overlapping a 64px grid: cols 0..2, rows 0..1 = 6 tiles.
  const partial = t0TileFieldRegionStats(FIELD, { x: 40, y: 40, width: 100, height: 60 });
  assert.ok(partial);
  assert.equal(partial.totalTiles, 6);
  assert.equal(partial.flat, 2);
  assert.equal(partial.gradient, 1);
  assert.equal(partial.texture, 3);
  assert.equal(partial.photo, 0);
  assert.ok(Math.abs(partial.textureShare - 0.5) < 1e-12);

  // Only the unknown tile.
  const unknownOnly = t0TileFieldRegionStats(FIELD, { x: 0, y: 128, width: 64, height: 64 });
  assert.ok(unknownOnly);
  assert.equal(unknownOnly.totalTiles, 1);
  assert.equal(unknownOnly.knownTiles, 0);
  assert.equal(unknownOnly.textureShare, 0);

  // Screen-space origin shifts the grid mapping.
  const offsetField = { ...FIELD, originX: 100, originY: 50 };
  const offsetHit = t0TileFieldRegionStats(offsetField, { x: 164, y: 114, width: 64, height: 64 });
  assert.ok(offsetHit);
  assert.equal(offsetHit.totalTiles, 1);
  assert.equal(offsetHit.texture, 1);

  const all = t0TileFieldStats(FIELD);
  assert.ok(all);
  assert.equal(all.totalTiles, 12);
  assert.equal(all.flat, 3);
  assert.equal(all.gradient, 2);
  assert.equal(all.texture, 4);
  assert.equal(all.photo, 2);
  assert.equal(all.unknown, 1);
  assert.equal(all.knownTiles, 11);
});

test('#374 tile-field-stats: malformed or empty statistics are unavailable (null), never guessed', () => {
  assert.equal(t0TileFieldRegionStats(null, { x: 0, y: 0, width: 10, height: 10 }), null);
  assert.equal(t0TileFieldRegionStats({ ...FIELD, width: 0 }, { x: 0, y: 0, width: 10, height: 10 }), null);
  assert.equal(t0TileFieldRegionStats({ ...FIELD, kinds: [] }, { x: 0, y: 0, width: 10, height: 10 }), null);
  assert.equal(t0TileFieldRegionStats({ ...FIELD, kinds: ['flat'] }, { x: 0, y: 0, width: 10, height: 10 }), null);
  assert.equal(t0TileFieldRegionStats(FIELD, { x: 1000, y: 1000, width: 10, height: 10 }), null);
  assert.equal(t0TileFieldRegionStats(FIELD, { x: 0, y: 0, width: 0, height: 10 }), null);
  assert.equal(t0TileFieldRegionStats(FIELD, { x: Number.NaN, y: 0, width: 10, height: 10 }), null);
  assert.equal(t0TileFieldRegionStats({ ...FIELD, tileSize: 0 }, { x: 0, y: 0, width: 10, height: 10 }), null);
  assert.equal(t0TileFieldStats(null), null);
});

test('#374 tile-field-stats: textureTile derives only from a texture-dominant, sufficiently covered T0 region', () => {
  const dominant = deriveTextureTileFromStats({
    totalTiles: 4, knownTiles: 4, flat: 1, gradient: 0, texture: 3, photo: 0, unknown: 0,
    textureShare: 0.75, photoShare: 0, unknownShare: 0,
  });
  assert.deepEqual(dominant, {
    textureTile: true, source: 't0_tile_field', reason: 'T0_BACKGROUND_TEXTURE_DOMINANT',
  });

  const flat = deriveTextureTileFromStats({
    totalTiles: 2, knownTiles: 2, flat: 1, gradient: 1, texture: 0, photo: 0, unknown: 0,
    textureShare: 0, photoShare: 0, unknownShare: 0,
  });
  assert.equal(flat.textureTile, false);
  assert.equal(flat.source, 't0_tile_field');
  assert.equal(flat.reason, 'T0_BACKGROUND_NOT_TEXTURE');

  // A texture/photo tie must not select the periodic-texture path.
  const tie = deriveTextureTileFromStats({
    totalTiles: 2, knownTiles: 2, flat: 0, gradient: 0, texture: 1, photo: 1, unknown: 0,
    textureShare: 0.5, photoShare: 0.5, unknownShare: 0,
  });
  assert.equal(tie.textureTile, false);
  assert.equal(tie.reason, 'T0_BACKGROUND_NOT_TEXTURE');

  // 50% texture of known is enough, and it must exceed the photo share.
  const boundary = deriveTextureTileFromStats({
    totalTiles: 4, knownTiles: 4, flat: 1, gradient: 0, texture: 2, photo: 1, unknown: 0,
    textureShare: 0.5, photoShare: 0.25, unknownShare: 0,
  });
  assert.equal(boundary.textureTile, true);

  const lowCoverage = deriveTextureTileFromStats({
    totalTiles: 4, knownTiles: 1, flat: 1, gradient: 0, texture: 0, photo: 0, unknown: 3,
    textureShare: 0, photoShare: 0, unknownShare: 0.75,
  });
  assert.equal(lowCoverage.textureTile, false);
  assert.equal(lowCoverage.source, 'fallback');
  assert.equal(lowCoverage.reason, 'T0_TILE_FIELD_LOW_KNOWN_COVERAGE');
  // Exactly the minimum known share is still trusted.
  assert.equal(T0_TEXTURE_TILE_MIN_KNOWN_SHARE, 0.5);

  const noKnown = deriveTextureTileFromStats({
    totalTiles: 1, knownTiles: 0, flat: 0, gradient: 0, texture: 0, photo: 0, unknown: 1,
    textureShare: 0, photoShare: 0, unknownShare: 1,
  });
  assert.equal(noKnown.reason, 'T0_TILE_FIELD_NO_KNOWN_TILES');
  const emptyStats: T0TileFieldRegionStats = {
    totalTiles: 0, knownTiles: 0, flat: 0, gradient: 0, texture: 0, photo: 0, unknown: 0,
    textureShare: 0, photoShare: 0, unknownShare: 0,
  };
  const empty = deriveTextureTileFromStats(emptyStats);
  assert.equal(empty.reason, 'T0_TILE_FIELD_EMPTY');
  const invalid = deriveTextureTileFromStats({ ...emptyStats, flat: -1 });
  assert.equal(invalid.reason, 'T0_TILE_FIELD_INVALID');
  assert.equal(deriveTextureTileFromStats(null).reason, 'T0_TILE_FIELD_UNAVAILABLE');
  assert.equal(deriveTextureTileFromStats(undefined).textureTile, false);
  assert.equal(T0_TEXTURE_TILE_MIN_TEXTURE_SHARE, 0.5);
});

test('#374 tile-field-stats: resolution precedence is explicit payload > T0 stats > safe fallback', () => {
  const textureStats = t0TileFieldRegionStats(FIELD, { x: 0, y: 64, width: 128, height: 64 });
  assert.ok(textureStats);
  assert.equal(resolveNodePeelTextureTile({ stats: textureStats }).textureTile, true);
  assert.equal(resolveNodePeelTextureTile({ stats: textureStats }).source, 't0_tile_field');

  const explicitTrue = resolveNodePeelTextureTile({ explicit: true, stats: null });
  assert.deepEqual(explicitTrue, {
    textureTile: true, source: 'explicit', reason: 'EXPLICIT_TEXTURE_TILE_PAYLOAD',
  });
  const explicitFalse = resolveNodePeelTextureTile({ explicit: false, stats: textureStats });
  assert.equal(explicitFalse.textureTile, false);
  assert.equal(explicitFalse.source, 'explicit');

  // No explicit flag and no T0 stats: safe fallback false.
  assert.deepEqual(resolveNodePeelTextureTile({ stats: null }), {
    textureTile: false, source: 'fallback', reason: 'T0_TILE_FIELD_UNAVAILABLE',
  });
  assert.equal(resolveNodePeelTextureTile().textureTile, false);
  assert.equal(resolveNodePeelTextureTile().source, 'fallback');
});
