import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deltaEOK,
  measurePerceptualPair,
  oklabToSrgb,
  oklchDifference,
  oklchToSrgb,
  samplePerceptualBackground,
  solvePerceptualContrast,
  srgbToOklab,
  srgbToOklch,
  wcagContrastRatio,
} from '../src/index.js';

function close(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, message ?? `${actual} is not within ${tolerance} of ${expected}`);
}

test('OKLab/OKLCH conversion matches reference sRGB red and round-trips', () => {
  const lab = srgbToOklab([255, 0, 0]);
  assert.ok(lab);
  close(lab.L, 0.6279553606, 1e-7);
  close(lab.a, 0.2248630611, 1e-7);
  close(lab.b, 0.1258462985, 1e-7);
  const lch = srgbToOklch([255, 0, 0]);
  assert.ok(lch);
  close(lch.L, 0.6279553606, 1e-7);
  close(lch.C, 0.2576833077, 1e-7);
  close(lch.h, 29.2338851923, 1e-7);
  assert.deepEqual(oklabToSrgb(lab), [255, 0, 0]);
  assert.deepEqual(oklchToSrgb(lch), [255, 0, 0]);
  const gray = srgbToOklab([128, 128, 128]);
  assert.ok(gray);
  assert.ok(Math.abs(gray.a) < 1e-6 && Math.abs(gray.b) < 1e-6, 'gray stays on the OKLab neutral axis');
  close(gray.L, 0.5998708017, 1e-7);
  close(deltaEOK({ L: 0, a: 0, b: 0 }, { L: 1, a: 0, b: 0 }), 1, 1e-9);
  close(wcagContrastRatio([0, 0, 0], [255, 255, 255]), 21, 1e-9);
  assert.equal(srgbToOklab([300, 0, 0]), null);
  assert.equal(srgbToOklch([0, 0, Number.NaN]), null);
  assert.equal(oklabToSrgb({ L: Number.NaN, a: 0, b: 0 }), null);
  assert.equal(oklchToSrgb({ L: 0.5, C: -0.1, h: 0 }), null);
});

test('OKLCH difference uses circular hue separation and exposes L/C/dE components', () => {
  const diff = oklchDifference({ L: 0.5, C: 0.1, h: 359 }, { L: 0.6, C: 0.2, h: 1 });
  close(diff.deltaH, 2, 1e-9, '359deg and 1deg are 2deg apart, not 358deg');
  close(diff.deltaL, 0.1, 1e-12);
  close(diff.deltaC, 0.1, 1e-12);
  assert.ok(diff.deltaE > 0.1);
  const achromatic = oklchDifference({ L: 0.5, C: 0, h: 180 }, { L: 0.5, C: 0, h: 20 });
  assert.equal(achromatic.deltaH, 0, 'hue is undefined for achromatic pairs');
  const pair = measurePerceptualPair([255, 0, 0], [0, 0, 0]);
  assert.ok(pair);
  assert.ok(pair.deltaE > 0.6);
  assert.ok(pair.wcagContrastRatio > 4.5);
  assert.equal(measurePerceptualPair([255, 0, 0], [0, 0, 300]), null);
});

test('background normalization samples solid, gradient and repeating texture tiles', () => {
  assert.deepEqual(samplePerceptualBackground([12, 34, 56]), [{ rgb: [12, 34, 56], weight: 1 }]);
  assert.deepEqual(samplePerceptualBackground({ kind: 'solid', rgb: [1, 2, 3] }), [{ rgb: [1, 2, 3], weight: 1 }]);
  const gradient = samplePerceptualBackground({
    kind: 'gradient',
    stops: [{ rgb: [0, 0, 0] }, { rgb: [255, 255, 255] }],
    sampleCount: 5,
  });
  assert.ok(gradient);
  assert.equal(gradient.length, 5);
  close(gradient.reduce((sum, sample) => sum + sample.weight, 0), 1, 1e-12);
  assert.deepEqual(gradient[0]!.rgb, [0, 0, 0]);
  assert.deepEqual(gradient[2]!.rgb, [127.5, 127.5, 127.5]);
  assert.deepEqual(gradient[4]!.rgb, [255, 255, 255]);
  const positioned = samplePerceptualBackground({
    kind: 'gradient',
    stops: [{ rgb: [0, 0, 0], at: 0.25 }, { rgb: [255, 255, 255], at: 0.75 }],
    sampleCount: 3,
  });
  assert.ok(positioned);
  assert.deepEqual(positioned[0]!.rgb, [0, 0, 0], 'samples before the first stop clamp to it');
  assert.deepEqual(positioned[1]!.rgb, [127.5, 127.5, 127.5]);
  assert.deepEqual(positioned[2]!.rgb, [255, 255, 255], 'samples after the last stop clamp to it');
  const tile = samplePerceptualBackground({
    kind: 'texture',
    tile: [[[0, 0, 0], [255, 255, 255]], [[255, 255, 255], [0, 0, 0]]],
  });
  assert.deepEqual(tile, [{ rgb: [0, 0, 0], weight: 0.5 }, { rgb: [255, 255, 255], weight: 0.5 }]);
  const weighted = samplePerceptualBackground({
    kind: 'texture', colors: [[10, 10, 10], [240, 240, 240]], weights: [3, 1],
  });
  assert.ok(weighted);
  close(weighted[0]!.weight, 0.75, 1e-12);
  close(weighted[1]!.weight, 0.25, 1e-12);
  assert.equal(samplePerceptualBackground({ kind: 'gradient', stops: [] }), null);
  assert.equal(samplePerceptualBackground({ kind: 'texture', colors: [[0, 0, 0]], weights: [1, 2] }), null);
  assert.equal(samplePerceptualBackground({ kind: 'texture', tile: [[[0, 0, 300]]] }), null);
});

test('perceptual solver chooses a readable default foreground for dark and light solid backgrounds', () => {
  const dark = solvePerceptualContrast([20, 24, 30]);
  assert.ok(dark);
  assert.equal(dark.ok, true);
  assert.equal(dark.strategy, 'foreground_only');
  assert.deepEqual(dark.foreground, [245, 245, 245]);
  assert.equal(dark.plate, null);
  assert.ok(dark.minDeltaE >= 0.5 - 1e-9);
  assert.ok(dark.minDeltaL >= 0.25 - 1e-9);
  assert.ok(dark.minWcagContrastRatio > 4.5);
  assert.equal(dark.sampleCount, 1);

  const light = solvePerceptualContrast([245, 245, 245]);
  assert.ok(light);
  assert.equal(light.ok, true);
  assert.equal(light.strategy, 'foreground_only');
  assert.deepEqual(light.foreground, [20, 20, 20]);
  assert.equal(light.plate, null);
  assert.ok(light.minDeltaE >= 0.5 - 1e-9);
});

test('low-contrast solid background gets a real plate recommendation instead of fake contrast', () => {
  const mid = solvePerceptualContrast([128, 128, 128]);
  assert.ok(mid);
  assert.equal(mid.ok, true);
  assert.equal(mid.strategy, 'plate');
  assert.ok(mid.plate);
  assert.ok(mid.plate.alpha > 0 && mid.plate.alpha <= 0.85);
  assert.ok(mid.minDeltaE >= 0.5 - 1e-9);
  assert.ok(mid.minDeltaL >= 0.25 - 1e-9);
  assert.ok(mid.minWcagContrastRatio >= 4.5);
  assert.deepEqual(mid.foreground, [20, 20, 20]);

  const custom = solvePerceptualContrast([180, 180, 180], {
    foregroundCandidates: [[170, 170, 170]],
    targetDeltaE: 0.5,
    targetDeltaL: 0.25,
  });
  assert.ok(custom);
  assert.equal(custom.ok, true);
  assert.equal(custom.strategy, 'plate');
  assert.deepEqual(custom.foreground, [170, 170, 170], 'the supplied foreground is kept; only a plate is added');
  assert.ok(custom.plate);
  assert.ok(custom.plate.alpha <= 0.85);
  assert.ok(custom.minDeltaE >= 0.5 - 1e-9);

  const noPlate = solvePerceptualContrast([128, 128, 128], { allowPlate: false });
  assert.ok(noPlate);
  assert.equal(noPlate.ok, false, 'without plate permission the solver reports the gap honestly');
  assert.equal(noPlate.strategy, 'unmet');
  assert.equal(noPlate.plate, null);
});

test('gradient and regular texture backgrounds are evaluated at every sample, not just the average', () => {
  const gradient = solvePerceptualContrast({
    kind: 'gradient', stops: [{ rgb: [10, 10, 10] }, { rgb: [250, 250, 250] }],
  });
  assert.ok(gradient);
  assert.equal(gradient.ok, true);
  assert.equal(gradient.strategy, 'plate');
  assert.equal(gradient.sampleCount, 9);
  assert.ok(gradient.plate);
  assert.ok(gradient.plate.alpha > 0 && gradient.plate.alpha <= 0.85);
  assert.ok(gradient.minDeltaE >= 0.5 - 1e-9);
  assert.ok(gradient.minDeltaL >= 0.25 - 1e-9);

  const gradientNoPlate = solvePerceptualContrast({
    kind: 'gradient', stops: [{ rgb: [10, 10, 10] }, { rgb: [250, 250, 250] }],
  }, { allowPlate: false });
  assert.ok(gradientNoPlate);
  assert.equal(gradientNoPlate.ok, false, 'no single unassisted foreground covers both gradient ends');

  const texture = solvePerceptualContrast({
    kind: 'texture', tile: [[[0, 0, 0], [250, 250, 250]], [[250, 250, 250], [0, 0, 0]]],
  });
  assert.ok(texture);
  assert.equal(texture.ok, true);
  assert.equal(texture.strategy, 'plate');
  assert.equal(texture.sampleCount, 2);
  assert.ok(texture.plate);
  assert.ok(texture.minDeltaE >= 0.5 - 1e-9);
  assert.ok(texture.minDeltaL >= 0.25 - 1e-9);

  const textureNoPlate = solvePerceptualContrast({
    kind: 'texture', tile: [[[0, 0, 0], [250, 250, 250]]],
  }, { allowPlate: false });
  assert.ok(textureNoPlate);
  assert.equal(textureNoPlate.ok, false);
});

test('perceptual solver fails closed on invalid input and reports unreachable targets honestly', () => {
  assert.equal(solvePerceptualContrast({ kind: 'gradient', stops: [] }), null);
  assert.equal(solvePerceptualContrast([128, 128, 128], { targetDeltaE: 0 }), null);
  assert.equal(solvePerceptualContrast([128, 128, 128], { targetDeltaL: -1 }), null);
  assert.equal(solvePerceptualContrast([128, 128, 128], { maxPlateAlpha: 2 }), null);
  assert.equal(solvePerceptualContrast([128, 128, 128], { foregroundCandidates: [] }), null);
  assert.equal(solvePerceptualContrast([128, 128, 128], { foregroundCandidates: [[300, 0, 0]] }), null);
  const unreachable = solvePerceptualContrast([128, 128, 128], { targetDeltaE: 1.5, targetDeltaL: 1 });
  assert.ok(unreachable);
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.strategy, 'unmet');
  assert.ok(unreachable.minDeltaE < 1.5);
  assert.ok(!unreachable.plate || unreachable.plate.alpha <= 0.85);
});
