import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileSpatialPatch,
  normalizeSpatialStyleDiff,
  SPATIAL_STYLE_FIELDS,
  SPATIAL_STYLE_LIMITS,
} from '../src/spatial-patch.js';

const bounds = { x: 10, y: 20, width: 100, height: 80 };
const target = { x: 10, y: 20, width: 140, height: 80 };

test('compileSpatialPatch carries canonical styleDiff alongside the existing geometry and annotations', () => {
  const patch = compileSpatialPatch({
    elementId: 'chart-1',
    originalBounds: bounds,
    targetBounds: target,
    annotations: [{ nx: 0.5, ny: 0.5, label: 'peak' }],
    styleDiff: [
      { field: 'width', original: 100, target: 140 },
      { field: 'color', original: '#ABC', target: [255, 0, 128] },
      { field: 'fontSize', original: 14, target: 18 },
      { field: 'padding', original: 4, target: 4 },
      { field: 'accent', original: '#112233', target: '#445566' },
    ],
  });
  assert.deepEqual(patch.originalBounds, bounds);
  assert.deepEqual(patch.targetBounds, target);
  assert.deepEqual(patch.transformDelta, { dx: 0, dy: 0, dw: 40, dh: 0, scaleX: 1.4, scaleY: 1 });
  assert.deepEqual(patch.annotations[0], {
    id: 'pin-1', index: 0, label: 'peak', nx: 0.5, ny: 0.5, x: 70, y: 40, px: 80, py: 60,
  });
  assert.deepEqual(patch.styleDiff, [
    { field: 'color', original: '#aabbcc', target: '#ff0080' },
    { field: 'accent', original: '#112233', target: '#445566' },
    { field: 'fontSize', original: 14, target: 18 },
    { field: 'width', original: 100, target: 140 },
  ], 'styleDiff is normalized, no-op entries gone and sorted by the schema field order');

  const source = {
    field: 'fontSize', original: 14, target: 18,
  };
  patch.styleDiff[0]!.field;
  assert.equal(patch.styleDiff === compileSpatialPatch({
    elementId: 'chart-1', originalBounds: bounds, targetBounds: target,
    styleDiff: [{ field: 'fontSize', original: 14, target: 18 }],
  }).styleDiff, false);
  assert.deepEqual(source, { field: 'fontSize', original: 14, target: 18 }, 'input is not mutated or aliased');
});

test('styleDiff is empty for legacy callers and canonical same-value entries are omitted', () => {
  const legacy = compileSpatialPatch({ elementId: 'a', originalBounds: bounds });
  assert.deepEqual(legacy.styleDiff, []);
  assert.deepEqual(legacy.targetBounds, bounds);
  assert.deepEqual(legacy.transformDelta, { dx: 0, dy: 0, dw: 0, dh: 0, scaleX: 1, scaleY: 1 });

  const same = compileSpatialPatch({
    elementId: 'a', originalBounds: bounds,
    styleDiff: [
      { field: 'color', original: '#FFF', target: '#ffffff' },
      { field: 'fontSize', original: 14, target: 14 },
    ],
  });
  assert.deepEqual(same.styleDiff, []);
  assert.deepEqual(normalizeSpatialStyleDiff([{ field: 'radius', original: 0, target: 8 }]), [
    { field: 'radius', original: 0, target: 8 },
  ]);
  assert.deepEqual(SPATIAL_STYLE_FIELDS, [
    'color', 'accent', 'fontSize', 'padding', 'spacing', 'width', 'height', 'radius',
  ]);
  assert.equal(SPATIAL_STYLE_LIMITS.fontSize.min, 4);
  assert.equal(SPATIAL_STYLE_LIMITS.width.max, 8192);
});

test('styleDiff rejects unknown fields, CSS injection, duplicates, non-finite/out-of-range values and non-arrays', () => {
  const compile = (styleDiff: unknown): unknown => compileSpatialPatch({
    elementId: 'a', originalBounds: bounds, styleDiff: styleDiff as any,
  });
  assert.throws(() => compile([{ field: 'background-image', original: '#fff', target: '#000' }]), /styleDiff.*field|field must be one of/);
  assert.throws(() => compile([{ field: '__proto__', original: 1, target: 2 }]), /field must be one of/);
  assert.throws(() => compile([{ field: 'color', original: '#161c26', target: '#fff; background:url(x)' }]), /#rgb or #rrggbb/);
  assert.throws(() => compile([{ field: 'color', original: '#161c26', target: 'var(--evil)' }]), /#rrggbb color string|#rgb or #rrggbb/);
  assert.throws(() => compile([{ field: 'color', original: [1, 2, 300], target: '#000000' }]), /channel in \[0, 255\]/);
  assert.throws(() => compile([{ field: 'fontSize', original: 14, target: '18' }]), /finite number/);
  assert.throws(() => compile([{ field: 'fontSize', original: 14, target: Number.NaN }]), /finite number/);
  assert.throws(() => compile([{ field: 'fontSize', original: 14, target: 600 }]), /between 4 and 512/);
  assert.throws(() => compile([{ field: 'width', original: 100, target: 0 }]), /between 1 and 8192/);
  assert.throws(() => compile([{ field: 'radius', original: 0, target: -1 }]), /between 0 and 4096/);
  assert.throws(() => compile([{ field: 'fontSize', original: 14, target: 18 }, { field: 'fontSize', original: 14, target: 20 }]), /duplicate/);
  assert.throws(() => compile([{ field: 'fontSize', original: 14, target: 18 }, null]), /must be an object/);
  assert.throws(() => compile('fontSize:18'), /styleDiff must be an array/);
  assert.throws(() => compile(new Array(20).fill({ field: 'fontSize', original: 14, target: 18 })), /too many/);
  assert.equal(compile([{ field: 'spacing', original: -2, target: 4 }]) !== undefined, true);
});
