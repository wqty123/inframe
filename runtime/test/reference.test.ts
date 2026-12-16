import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReferenceFusion, detectDeictic } from '../src/reference.js';
import type { SceneCandidate } from '../src/index.js';

const candidates: readonly SceneCandidate[] = [
  { id: 'p1', kind: 'paragraph', label: '段落 A', box: { x: 100, y: 100, width: 120, height: 60 } },
  { id: 'f1', kind: 'formula', label: '公式 E=mc²', box: { x: 300, y: 100, width: 160, height: 60 } },
  { id: 'c1', kind: 'chart', label: '图 1', box: { x: 100, y: 300, width: 80, height: 60 } },
  { id: 'c2', kind: 'chart', label: '图 2', box: { x: 220, y: 300, width: 80, height: 60 } },
  { id: 'c3', kind: 'chart', label: '图 3', box: { x: 340, y: 300, width: 80, height: 60 } },
];
const word = { word: '这里', startMs: 1000, endMs: 1200 };

describe('P3 gaze-first reference fusion', () => {
  it('detects the deictic forms from the acceptance criteria', () => {
    assert.deepEqual(detectDeictic('这里没看懂'), { deictic: true, selector: 'point' });
    assert.deepEqual(detectDeictic('中间那个换成白色'), { deictic: true, selector: 'center' });
    assert.equal(detectDeictic('把所有图表排成心形').selector, 'label');
    assert.equal(detectDeictic('打开设置').deictic, false);
  });

  it('uses the fixation at t_word - 200ms as the primary pointing signal', () => {
    const fusion = new ReferenceFusion()
      .pushGaze({ ts: 800, x: 350, y: 120, confidence: 0.9, sigmaPx: 14 })
      .pushGaze({ ts: 990, x: 380, y: 130, confidence: 0.95, sigmaPx: 12 })
      .pushGaze({ ts: 1250, x: 120, y: 600, confidence: 0.9, sigmaPx: 10 });
    assert.equal(fusion.gazeAtWord(word)!.ts, 990, 'post-utterance fixation must not leak into the word window');
    const result = fusion.resolve('这里没看懂', word, candidates);
    assert.equal(result.target!.id, 'f1');
    assert.equal(result.method, 'gaze');
    assert.ok(result.confidence > 0);
    assert.deepEqual(result.gazePoint, { x: 380, y: 130 });
  });

  it('lets mouse hover and text selection take over when more precise', () => {
    const gazeElsewhere = new ReferenceFusion()
      .pushGaze({ ts: 1000, x: 350, y: 120, confidence: 0.95, sigmaPx: 12 })
      .pushPointer({ ts: 1150, x: 130, y: 330 });
    const hovered = gazeElsewhere.resolve('这里没看懂', word, candidates);
    assert.equal(hovered.target!.id, 'c1');
    assert.equal(hovered.method, 'pointer');

    const selected = new ReferenceFusion()
      .pushGaze({ ts: 1000, x: 350, y: 120, confidence: 0.95, sigmaPx: 12 })
      .setSelection({ ts: 1100, rect: { x: 350, y: 105, width: 40, height: 20 } });
    const fromSelection = selected.resolve('这里没看懂', word, candidates);
    assert.equal(fromSelection.target!.id, 'f1');
    assert.equal(fromSelection.method, 'selection');
    assert.equal(fromSelection.confidence, 0.96);
  });

  it('resolves "中间那个" as the middle object in the gaze band', () => {
    const fusion = new ReferenceFusion()
      .pushGaze({ ts: 1000, x: 250, y: 325, confidence: 0.85, sigmaPx: 20 });
    const result = fusion.resolve('把中间那个换成白色', word, candidates);
    assert.equal(result.target!.id, 'c2');
    assert.equal(result.method, 'gaze_spatial');
  });

  it('fails closed when no gaze/selection/hover maps to a candidate', () => {
    const result = new ReferenceFusion().resolve('这里没看懂', word, candidates);
    assert.equal(result.target, null);
    assert.equal(result.method, 'none');
    assert.equal(result.confidence, 0);
    assert.equal(result.alternatives.length, 5);
  });
});
