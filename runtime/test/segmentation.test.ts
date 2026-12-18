import assert from 'node:assert/strict';
import test from 'node:test';
import { segmentationMaskBounds } from '../src/native-layer1.js';

test('segmentationMaskBounds decodes alternating background/foreground RLE', () => {
  const bounds = segmentationMaskBounds({
    width: 4,
    height: 3,
    threshold: 0.5,
    predictedIou: 0.8,
    counts: [1, 2, 3, 2, 6],
    foregroundPixels: 4,
  });
  assert.deepEqual(bounds, { x: 1, y: 0, width: 3, height: 2 });
  assert.equal(segmentationMaskBounds({
    width: 4,
    height: 3,
    threshold: 0.5,
    predictedIou: 0,
    counts: [12],
    foregroundPixels: 0,
  }), null);
});
