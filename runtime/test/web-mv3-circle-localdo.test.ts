import test from 'node:test';
import assert from 'node:assert/strict';
import {
  circleHitToLocalDoAnnotationStep,
  hitTestWebMv3Circle,
  localDoOverlayHtml,
  localDoStepDomId,
  webBlockNodeId,
  webMv3CircleHitCandidates,
  webMv3CircleLocalDoProtocol,
  WEB_MV3_CIRCLE_HIT_SOURCE,
} from '../src/web-mv3/index.js';
import { applyLocalDoProtocol, validateLocalDoProtocol } from '../src/local-do-steps.js';
import { makeBlock, makeSnapshot } from './web-mv3-fixture.js';

function ellipseStroke(x: number, y: number, rx: number, ry: number, count = 24) {
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / count;
    points.push({ x: x + Math.cos(angle) * rx, y: y + Math.sin(angle) * ry });
  }
  points.push({ ...points[0]! });
  return points;
}

function wiringSnapshot() {
  return makeSnapshot({
    documentKey: 'web:7:doc-circle',
    blocks: [
      makeBlock({ ref: 'w1', selector: '#e2e-heading', tagName: 'h1', heading: 1, text: 'Newtype Circle Hit E2E', rect: { x: 160, y: 40, width: 500, height: 32 } }),
      makeBlock({ ref: 'w2', selector: '#circle-target', tagName: 'p', text: 'Circle this exact DOM text block', rect: { x: 160, y: 200, width: 320, height: 48 } }),
      makeBlock({ ref: 'w3', selector: '#secret', tagName: 'input', text: '', password: true, editable: true, rect: { x: 160, y: 360, width: 260, height: 32 } }),
      makeBlock({ ref: 'w4', selector: '#offscreen', text: 'offscreen', visible: false, rect: { x: 160, y: 900, width: 100, height: 30 } }),
    ],
  });
}

test('web-mv3 circle wiring: snapshot blocks become deterministic DOM hit candidates', () => {
  const snapshot = wiringSnapshot();
  const candidates = webMv3CircleHitCandidates(snapshot, { hwnd: 4242 });
  assert.equal(candidates.length, 2, 'visible non-password blocks only');
  assert.equal(candidates[1]!.id, webBlockNodeId(snapshot.documentKey, 'w2'));
  assert.equal(candidates[1]!.source, WEB_MV3_CIRCLE_HIT_SOURCE);
  assert.equal(candidates[1]!.label, 'Circle this exact DOM text block');
  assert.deepEqual(candidates[1]!.box, { x: 160, y: 200, width: 320, height: 48 });
  assert.equal(candidates[1]!.hwnd, 4242);
  assert.ok(!candidates.some((c) => c.id.endsWith(':w3')), 'password blocks stay out by default');
  const withPassword = webMv3CircleHitCandidates(snapshot, { includePassword: true });
  assert.ok(withPassword.some((c) => c.id.endsWith(':w3') && c.text === undefined));
});

test('web-mv3 circle wiring: real DOM box hit is local, deterministic and targets the circuit block', () => {
  const snapshot = wiringSnapshot();
  const target = snapshot.blocks.find((b) => b.selector === '#circle-target')!;
  const cx = target.rect.x + target.rect.width / 2;
  const cy = target.rect.y + target.rect.height / 2;
  const stroke = ellipseStroke(cx, cy, target.rect.width / 2 + 20, target.rect.height / 2 + 20);
  const started = performance.now();
  const result = hitTestWebMv3Circle(snapshot, stroke, { hwnd: 4242 });
  const hitTestMs = performance.now() - started;
  assert.equal(result.selected?.reference.id, webBlockNodeId(snapshot.documentKey, 'w2'));
  assert.equal(result.selected?.reference.source, WEB_MV3_CIRCLE_HIT_SOURCE);
  assert.equal(result.selected?.contextSlice.label, 'Circle this exact DOM text block');
  assert.ok((result.selected?.score ?? 0) > 0.9);
  assert.equal(result.fallback, null);
  assert.ok(result.evaluated >= 2);
  assert.ok(hitTestMs < 25, 'local hit test should stay sub-frame: ' + hitTestMs);

  const emptySpot = ellipseStroke(900, 400, 30, 30);
  const miss = hitTestWebMv3Circle(snapshot, emptySpot);
  assert.equal(miss.selected, null);
  assert.equal(miss.fallback?.kind, 'pixel_region');
  assert.deepEqual(miss.fallback?.box, { x: 870, y: 370, width: 60, height: 60 });
  const offscreen = hitTestWebMv3Circle(snapshot, ellipseStroke(1150, 650, 30, 30));
  assert.equal(offscreen.fallback, null, 'viewport-clipped fallback is null when the stroke is off-screen');
});

test('web-mv3 circle wiring: selected hit becomes a valid localDo annotation and appends in place', () => {
  const snapshot = wiringSnapshot();
  const stroke = ellipseStroke(320, 224, 180, 44);
  const hit = hitTestWebMv3Circle(snapshot, stroke).selected!;
  assert.ok(hit);
  const step = circleHitToLocalDoAnnotationStep(hit, {
    stepId: 'circle-note-1',
    text: 'Explain this circled DOM block',
    interactive: false,
  });
  assert.equal(step.targetObjectId, hit.reference.id);
  assert.deepEqual(step.rect, hit.contextSlice.box);
  const initial = validateLocalDoProtocol(webMv3CircleLocalDoProtocol(step));
  assert.equal(initial.ok, true);
  if (!initial.ok) return;
  const state1 = applyLocalDoProtocol(undefined, initial.value);
  assert.equal(state1.steps.length, 1);

  const updatedStep = { ...step, text: 'Explain this circled DOM block — updated in place' };
  const incoming = validateLocalDoProtocol({
    protocol: 'newtype.local-do.v1',
    mode: 'append',
    steps: [updatedStep],
  });
  assert.equal(incoming.ok, true);
  if (!incoming.ok) return;
  const state2 = applyLocalDoProtocol(state1, incoming.value);
  assert.equal(state2.steps.length, 1);
  const merged = state2.steps[0]!;
  assert.equal(merged.stepId, 'circle-note-1');
  assert.equal(merged.type, 'annotation');
  if (merged.type !== 'annotation') return;
  assert.equal(merged.text, updatedStep.text);
  assert.equal(merged.targetObjectId, hit.reference.id);

  const html = localDoOverlayHtml(state2.steps);
  assert.ok(html.includes('data-local-do-step-id="circle-note-1"'));
  assert.ok(html.includes('id="' + localDoStepDomId('circle-note-1') + '"'));
  assert.ok(html.includes('data-local-do-target-object-id="' + hit.reference.id + '"'));
  assert.ok(html.includes(updatedStep.text));
  assert.ok(!html.includes('<script'));
  const escaped = localDoOverlayHtml([{ ...updatedStep, text: '<img src=x onerror=alert(1)>' }]);
  assert.ok(escaped.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!escaped.includes('<img'));
  assert.equal(localDoStepDomId('circle-note-1'), localDoStepDomId('circle-note-1'));
  assert.notEqual(localDoStepDomId('circle-note-1'), localDoStepDomId('circle-note-2'));
});
