import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ISceneGraphProvider } from '@inframe/core-types';
import { CompositeSceneGraphProvider } from '../src/scene-chain.js';

describe('CompositeSceneGraphProvider', () => {
  it('queries providers by priority and deduplicates entity IDs across DOM/UIA and pixel backends', async () => {
    const domProvider: ISceneGraphProvider = {
      id: 'dom',
      source: 'dom_a11y',
      priority: 100,
      supports: () => true,
      extractCandidates: async () => ({
        source: 'dom_a11y',
        capturedAtMonotonicMs: 1000,
        candidates: [
          { id: 'btn_1', kind: 'ui_control', box: { x: 10, y: 10, width: 80, height: 32 } }
        ]
      })
    };

    const pixelProvider: ISceneGraphProvider = {
      id: 'pixel',
      source: 'pixel_segmentation',
      priority: 50,
      supports: () => true,
      extractCandidates: async () => ({
        source: 'pixel_segmentation',
        capturedAtMonotonicMs: 1005,
        candidates: [
          { id: 'btn_1', kind: 'unknown', box: { x: 10, y: 10, width: 80, height: 32 } },
          { id: 'person_3', kind: 'person', box: { x: 400, y: 200, width: 120, height: 300 } }
        ]
      })
    };

    const chain = new CompositeSceneGraphProvider([pixelProvider, domProvider]);
    const res = await chain.collect({
      appId: 'desktop',
      viewport: { x: 0, y: 0, width: 1920, height: 1080 }
    });

    assert.equal(res.candidates.length, 2);
    assert.equal(res.candidates[0].kind, 'ui_control'); // higher-priority DOM wins
    assert.equal(res.candidates[1].id, 'person_3');
  });
});
