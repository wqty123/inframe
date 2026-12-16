import test from 'node:test';
import assert from 'node:assert/strict';
import { placeInBlankSpace, inheritSurfaceTheme } from '../src/index.js';

test('placeInBlankSpace picks right margin when free and avoids occupied regions', () => {
  const anchor = { x: 100, y: 100, width: 300, height: 80 };
  const viewport = { width: 1200, height: 800 };

  const freeRight = placeInBlankSpace(anchor, { width: 260, height: 140 }, viewport);
  assert.equal(freeRight.side, 'right');
  assert.equal(freeRight.overlapRatio, 0);

  const rightBlocked = placeInBlankSpace(anchor, { width: 260, height: 140 }, viewport, [
    { x: 400, y: 80, width: 400, height: 220 },
  ]);
  assert.equal(rightBlocked.side, 'bottom');
  assert.equal(rightBlocked.overlapRatio, 0);
});

test('inheritSurfaceTheme selects dark text for paper-white PDF and light text for dark mode', () => {
  assert.equal(inheritSurfaceTheme({ r: 252, g: 252, b: 250 }).mode, 'light');
  assert.equal(inheritSurfaceTheme({ r: 24, g: 26, b: 32 }).mode, 'dark');
});
