import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { VisualEntityCandidate } from '@inframe/core-types';
import {
  MultimodalDeicticResolver,
  normalizeOrthogonalCommand
} from '../src/multimodal-resolver.js';

const wallpaperPeople: VisualEntityCandidate[] = [
  { id: 'person_1', kind: 'person', label: 'left person', box: { x: 100, y: 200, width: 140, height: 360 } },
  { id: 'person_2', kind: 'person', label: 'second person', box: { x: 320, y: 200, width: 140, height: 360 } },
  { id: 'person_3', kind: 'person', label: 'third person', box: { x: 500, y: 200, width: 140, height: 360 } },
  { id: 'person_4', kind: 'person', label: 'right person', box: { x: 760, y: 200, width: 140, height: 360 } }
];

const desktopIcons: VisualEntityCandidate[] = [
  { id: 'icon_notes', kind: 'desktop_icon', label: 'Notes.lnk', box: { x: 40, y: 40, width: 64, height: 64 } },
  { id: 'icon_game', kind: 'desktop_icon', label: 'Game.lnk', box: { x: 40, y: 140, width: 64, height: 64 } },
  { id: 'icon_trash', kind: 'desktop_icon', label: 'Recycle Bin', box: { x: 40, y: 240, width: 64, height: 64 } }
];

describe('MultimodalDeicticResolver & Orthogonal 3-Axis Normalization', () => {
  it('resolves Scenario G via complementary gaze + spatial language ("从左往右第三个" + "衣服") when webcam gaze is noisy', () => {
    const resolver = new MultimodalDeicticResolver();

    const gazeOnly = resolver.resolve(wallpaperPeople, {
      gaze: { x: 480, y: 360, dwellMs: 420, confidence: 0.8, sigmaPx: 95 }
    });
    assert.equal(gazeOnly.status, 'ambiguous_top_k');

    const fused = resolver.resolve(wallpaperPeople, {
      gaze: { x: 480, y: 360, dwellMs: 420, confidence: 0.8, sigmaPx: 95 },
      spatial: { kindFilter: 'person', axis: 'left_to_right', ordinal: 3, partLabel: '衣服' }
    });

    assert.equal(fused.status, 'resolved');
    assert.equal(fused.resolvedTarget?.id, 'person_3');
    assert.equal(fused.partLabel, '衣服');
    assert.ok(fused.confidence > 0.85);
  });

  it('normalizes hover+Space+typing and gaze+voice into the exact same target for desktop icon removal', () => {
    const cmdKeyboardMouse = normalizeOrthogonalCommand({
      commandId: 'cmd-1',
      rawUtterance: '把这个移走',
      activationChannel: 'hotkey_text',
      candidates: desktopIcons,
      evidence: {
        pointer: { x: 70, y: 170, dwellMs: 300, velocityPxPerSec: 12 }
      }
    });

    const cmdEyeVoice = normalizeOrthogonalCommand({
      commandId: 'cmd-2',
      rawUtterance: '把这个移走',
      activationChannel: 'voice_with_gaze',
      candidates: desktopIcons,
      evidence: {
        gaze: { x: 72, y: 168, dwellMs: 380, confidence: 0.9, sigmaPx: 40 }
      }
    });

    assert.equal(cmdKeyboardMouse.targetResolution.status, 'resolved');
    assert.equal(cmdEyeVoice.targetResolution.status, 'resolved');
    assert.equal(cmdKeyboardMouse.targetResolution.resolvedTarget?.id, 'icon_game');
    assert.equal(cmdEyeVoice.targetResolution.resolvedTarget?.id, 'icon_game');
  });

  it('prevents accidental fast pointer pass-through from overriding steady gaze lock', () => {
    const resolver = new MultimodalDeicticResolver();
    const res = resolver.resolve(wallpaperPeople, {
      pointer: { x: 160, y: 350, dwellMs: 20, velocityPxPerSec: 1600 },
      gaze: { x: 570, y: 350, dwellMs: 500, confidence: 0.92, sigmaPx: 55 }
    });

    assert.equal(res.status, 'resolved');
    assert.equal(res.resolvedTarget?.id, 'person_3');
  });
});
