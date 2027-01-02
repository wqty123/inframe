import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEB_MV3_CIRCLE_HIT_SOURCE,
  adaptLocalDoAnnotationStep,
  circleHitToLocalDoAnnotationStep,
  hitTestWebMv3Circle,
  localDoOverlayHtml,
  runWebMv3CircleToAsk,
  webBlockNodeId,
  webMv3CircleLocalDoProtocol,
} from '../src/web-mv3/index.js';
import { NewtypeRuntime } from '../src/bridge.js';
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

function flowSnapshot() {
  return makeSnapshot({
    documentKey: 'web:7:circle-ask',
    blocks: [
      makeBlock({ ref: 'w1', selector: '#heading', tagName: 'h1', heading: 1, text: 'Heading text', rect: { x: 160, y: 40, width: 500, height: 32 } }),
      makeBlock({ ref: 'w2', selector: '#target', text: 'Circle this exact DOM text block', rect: { x: 160, y: 200, width: 320, height: 48 } }),
      makeBlock({ ref: 'w3', selector: '#input', tagName: 'input', text: 'focus input', editable: true, rect: { x: 160, y: 360, width: 260, height: 32 } }),
    ],
  });
}

test('circle-to-ask glue: local hit selects a real id, selection resolves observe focus, question becomes localDo', async () => {
  const snapshot = flowSnapshot();
  const targetId = webBlockNodeId(snapshot.documentKey, 'w2');
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const question = 'What is this DOM block?';
    const result = runWebMv3CircleToAsk(runtime, snapshot, ellipseStroke(320, 224, 180, 44), {
      question, hwnd: 4242, stepId: 'circle-question-1', nowTs: 50_000,
    });
    assert.equal(result.protocol, 'newtype.circle-to-ask.v1');
    assert.equal(result.status, 'needs_model');
    assert.equal(result.selected?.reference.id, targetId);
    assert.equal(result.selected?.reference.source, WEB_MV3_CIRCLE_HIT_SOURCE);
    assert.equal(result.hitTest.selected?.contextSlice.label, 'Circle this exact DOM text block');
    assert.equal(result.focusResolved, true);
    assert.equal(result.observe?.focus?.resolvedCandidate?.id, targetId);
    assert.equal(result.observe?.intent, question);
    assert.equal(result.observe?.viewMode, 'full');
    assert.equal(result.observeRequest?.intent, question);
    assert.equal(result.observeRequest?.viewMode, 'full');
    assert.equal(result.observeRequest?.candidates?.length, 3);
    assert.ok(result.observe?.spatialObjects && result.observe.spatialObjects.length >= 3);
    assert.deepEqual(result.selectionPoint, { x: 320, y: 224 });
    assert.equal(result.candidateCount, 3);
    assert.equal(result.questionStep?.stepId, 'circle-question-1');
    assert.equal(result.questionStep?.text, question);
    assert.equal(result.questionStep?.targetObjectId, targetId);
    assert.equal(result.questionProtocol?.protocol, 'newtype.local-do.v1');
    assert.equal(result.questionProtocol?.mode, 'replace');
    assert.equal(validateLocalDoProtocol(result.questionProtocol).ok, true);
    assert.ok(result.timings.hitTestMs >= 0 && result.timings.observeMs >= 0 && result.timings.totalMs >= 0);
    assert.ok(runtime.latestSceneCandidates().some((candidate) => candidate.id === targetId));

    const missed = runWebMv3CircleToAsk(runtime, snapshot, ellipseStroke(900, 430, 20, 20), {
      question, hwnd: 4242, nowTs: 50_001,
    });
    assert.equal(missed.status, 'no_hit');
    assert.equal(missed.selected, null);
    assert.equal(missed.observe, null);
    assert.equal(missed.questionStep, null);
    assert.equal(missed.hitTest.fallback?.kind, 'pixel_region');
  } finally {
    await runtime.stop();
  }
});

test('adaptive localDo replacement consumes the PR 410 typesetting and contrast exports', () => {
  const snapshot = flowSnapshot();
  const hit = hitTestWebMv3Circle(snapshot, ellipseStroke(320, 224, 180, 44)).selected!;
  const questionStep = circleHitToLocalDoAnnotationStep(hit, { stepId: 'circle-answer-1', text: 'What is this DOM block?' });
  const answer = 'This circled DOM text block is a real page element captured through the MV3 snapshot.';
  const replacement = adaptLocalDoAnnotationStep(questionStep, answer, { background: [122, 122, 122] });
  assert.equal(replacement.typeset.ok, true);
  assert.equal(replacement.typeset.strategy, 'line_height_adjust');
  assert.ok(replacement.typeset.fontSize < replacement.previousFontSize);
  assert.ok(replacement.typeset.lineHeight <= 1.45);
  assert.equal(replacement.step.stepId, 'circle-answer-1');
  assert.equal(replacement.step.targetObjectId, hit.reference.id);
  assert.equal(replacement.step.text, answer);
  assert.equal(replacement.visibleText, answer);
  assert.equal(replacement.step.style?.fontSize, replacement.typeset.fontSize);
  assert.equal(replacement.step.style?.lineHeight, replacement.typeset.lineHeight);
  assert.equal(replacement.contrast?.ok, true);
  assert.equal(replacement.contrast?.strategy, 'plate');
  assert.ok(replacement.contrast?.plate);
  assert.equal(replacement.step.style?.textColor, 'rgb(20,20,20)');
  assert.equal(replacement.step.style?.fillColor, 'rgba(255,255,255,0.252)');
  assert.equal(replacement.protocol.mode, 'append');
  assert.equal(validateLocalDoProtocol(replacement.protocol).ok, true);
  const overlayHtml = localDoOverlayHtml([replacement.step]);
  assert.ok(overlayHtml.includes('line-height:1.15'));
  assert.ok(overlayHtml.includes('color:rgb(20,20,20)'));
  assert.ok(overlayHtml.includes('background-color:rgba(255,255,255,0.252)'));
  assert.ok(overlayHtml.includes('white-space:pre-line'));

  const initialState = applyLocalDoProtocol(undefined, webMv3CircleLocalDoProtocol(questionStep));
  const merged = applyLocalDoProtocol(initialState, replacement.protocol);
  assert.equal(merged.steps.length, 1, 'same stepId append replaces the question bubble in place');
  const mergedStep = merged.steps[0]!;
  assert.equal(mergedStep.stepId, 'circle-answer-1');
  assert.equal(mergedStep.type, 'annotation');
  if (mergedStep.type === 'annotation') assert.equal(mergedStep.text, answer);
});

test('adaptive localDo fail-closed fallback truncates visibly and light backgrounds need no plate', () => {
  const snapshot = flowSnapshot();
  const hit = hitTestWebMv3Circle(snapshot, ellipseStroke(320, 224, 180, 44)).selected!;
  const questionStep = circleHitToLocalDoAnnotationStep(hit, { stepId: 'circle-answer-2', text: 'Explain' });
  const longAnswer = 'This answer is deliberately far too long for the tiny circled DOM box. '.repeat(8);
  const replacement = adaptLocalDoAnnotationStep(questionStep, longAnswer, { background: [238, 242, 255] });
  assert.equal(replacement.typeset.ok, false);
  assert.equal(replacement.typeset.truncated, true);
  assert.ok(replacement.visibleText.includes('…'));
  assert.ok(replacement.visibleText.length < longAnswer.length);
  assert.equal(replacement.typeset.droppedAnchors, 0);
  assert.equal(replacement.contrast?.ok, true);
  assert.equal(replacement.contrast?.strategy, 'foreground_only');
  assert.equal(replacement.step.style?.fillColor, 'transparent');
  assert.equal(validateLocalDoProtocol(replacement.protocol).ok, true);
  const invalid = validateLocalDoProtocol({ ...replacement.protocol, steps: [{ ...replacement.step, style: { ...replacement.step.style, lineHeight: 0.1 } }] });
  assert.equal(invalid.ok, false);
});
