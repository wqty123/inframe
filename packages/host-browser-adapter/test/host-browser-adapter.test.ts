import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserDomTextSurface } from '../src/index.js';

test('BrowserDomTextSurface writes L3 text, builds attention-weighted ContextBundle, and rolls back cleanly', async () => {
  const surface = new BrowserDomTextSurface({
    surfaceId: 'tab_1',
    url: 'https://arxiv.org/html/2501.00001',
    title: 'Attention Paper',
    generation: 3,
    viewport: { width: 1440, height: 900 },
    blocks: [
      { ref: 'b1', selector: '#sec1-p1', tagName: 'p', text: 'Original English paragraph.', rect: { x: 120, y: 180, width: 520, height: 60 } },
      { ref: 'b2', selector: '#eq1', tagName: 'div', text: 'W(r,t) = alpha * dwell', rect: { x: 120, y: 260, width: 320, height: 40 } },
    ],
  });

  const bundle = surface.buildContextBundle('b1', { b2: 2.1, b1: 1.2 });
  assert.equal(bundle?.weightedBlocks[0].ref, 'b2');

  const l4 = await surface.write('b1', '中文段落', { depth: 4, fitBox: true });
  assert.equal(l4.ok, false);

  const l3 = await surface.write('b1', '中文段落', { depth: 3, fitBox: true });
  assert.equal(l3.ok, true);
  assert.equal((await surface.read('b1')).text, '中文段落');

  assert.equal(surface.rollbackAll(), 1);
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});
