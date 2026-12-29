import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEVELOPER_ANNOTATION_BUNDLE_KIND,
  DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION,
  DEVELOPER_ANNOTATION_MAX_CURVE_HANDLES,
  DEVELOPER_ANNOTATION_MAX_ELEMENTS,
  DEVELOPER_ANNOTATION_MAX_NOTE_CHARS,
  DEVELOPER_ANNOTATION_MAX_NOTES,
  DEVELOPER_COLOR_PROPERTIES,
  DEVELOPER_TYPOGRAPHY_PROPERTIES,
  DeveloperAnnotationBundleBuilder,
  parseDeveloperAnnotationBundle,
  serializeDeveloperAnnotationBundle,
  validateDeveloperAnnotationBundle,
} from '../src/developer-annotation-bundle.js';
import type { DeveloperAnnotationBundlePayload } from '../src/developer-annotation-bundle.js';

const BOUNDS = { x: 100, y: 200, width: 320, height: 180 } as const;
const IDENTITY = { dx: 0, dy: 0, dw: 0, dh: 0, scaleX: 1, scaleY: 1 } as const;

function withPanel() {
  return new DeveloperAnnotationBundleBuilder({
    elements: [{ elementId: 'panel', bounds: BOUNDS }],
  });
}

function samplePayload(): DeveloperAnnotationBundlePayload {
  const builder = withPanel();
  builder.translateElement('panel', 4, 6);
  builder.setColorEdit('panel', 'text', [240, 241, 242]);
  builder.setTypographyEdit('panel', 'fontSize', 16);
  builder.setCurveTension('panel', 'knob', 0.5);
  builder.addSpatialNote({ id: 'note:one', elementId: 'panel', nx: 0.25, ny: 0.5, text: 'note' });
  return builder.compile();
}

function mutatedPayload(): any {
  return JSON.parse(JSON.stringify(samplePayload())) as any;
}

test('bundle construction compiles ids, bounds delta, edits, tension handles and multi-point notes', () => {
  const builder = new DeveloperAnnotationBundleBuilder({
    elements: [
      { elementId: 'chart:beta', bounds: { x: 0, y: 0, width: 10, height: 20 } },
      { elementId: 'chart:alpha', bounds: BOUNDS },
    ],
  });
  assert.equal(builder.elementCount, 2);
  assert.deepEqual(builder.trackedElementIds, ['chart:alpha', 'chart:beta']);

  builder.translateElement('chart:alpha', 10, -5);
  assert.deepEqual(builder.compile().elements[0]?.targetBounds, {
    x: 110,
    y: 195,
    width: 320,
    height: 180,
  });
  builder.setElementBounds('chart:alpha', { x: 110, y: 195, width: 400, height: 180 });
  builder.setTypographyEdit('chart:alpha', 'fontWeight', 650);
  builder.setTypographyEdit('chart:alpha', 'fontSize', 18);
  builder.setTypographyEdit('chart:alpha', 'fontFamily', '  "Segoe UI", sans-serif  ');
  builder.setColorEdit('chart:alpha', 'text', [250, 240, 230]);
  builder.setColorEdit('chart:alpha', 'accent', [255, 128, 0]);
  builder.setCurveTension('chart:alpha', 'handle-b', 0.75);
  builder.setCurveTension('chart:alpha', 'handle-a', 0.25);

  const first = builder.addSpatialNote({
    elementId: 'chart:alpha',
    nx: 0.5,
    ny: 0.25,
    text: '  tighten this gap  ',
  });
  assert.equal(first.id, 'note-1');
  assert.deepEqual(first, {
    id: 'note-1',
    index: 0,
    elementId: 'chart:alpha',
    text: 'tighten this gap',
    nx: 0.5,
    ny: 0.25,
    x: 200,
    y: 45,
    px: 310,
    py: 240,
  });
  const second = builder.addSpatialNote({
    id: 'pin:two',
    elementId: 'chart:alpha',
    nx: 0.1,
    ny: 0.9,
    text: 'lower left',
  });
  assert.equal(second.index, 1);
  assert.equal(second.x, 40);
  assert.equal(second.px, 150);

  const payload = builder.compile();
  assert.deepEqual(payload, {
    kind: DEVELOPER_ANNOTATION_BUNDLE_KIND,
    protocolVersion: DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION,
    elementIds: ['chart:alpha', 'chart:beta'],
    elements: [
      {
        elementId: 'chart:alpha',
        originalBounds: { ...BOUNDS },
        targetBounds: { x: 110, y: 195, width: 400, height: 180 },
        transformDelta: { dx: 10, dy: -5, dw: 80, dh: 0, scaleX: 1.25, scaleY: 1 },
        colorEdits: [
          { property: 'text', rgb: [250, 240, 230] },
          { property: 'accent', rgb: [255, 128, 0] },
        ],
        typographyEdits: [
          { property: 'fontFamily', value: '"Segoe UI", sans-serif' },
          { property: 'fontSize', value: 18 },
          { property: 'fontWeight', value: 650 },
        ],
        curveTensionEdits: [
          { handleId: 'handle-a', tension: 0.25 },
          { handleId: 'handle-b', tension: 0.75 },
        ],
      },
      {
        elementId: 'chart:beta',
        originalBounds: { x: 0, y: 0, width: 10, height: 20 },
        targetBounds: { x: 0, y: 0, width: 10, height: 20 },
        transformDelta: { ...IDENTITY },
        colorEdits: [],
        typographyEdits: [],
        curveTensionEdits: [],
      },
    ],
    notes: [first, second],
  });
  assert.equal(DEVELOPER_COLOR_PROPERTIES.length, 4);
  assert.equal(DEVELOPER_TYPOGRAPHY_PROPERTIES.length, 7);

  assert.deepEqual(validateDeveloperAnnotationBundle(payload), payload);
  const serialized = serializeDeveloperAnnotationBundle(payload);
  assert.deepEqual(parseDeveloperAnnotationBundle(serialized), payload);
});

test('incremental geometry: translations accumulate, absolute bounds win, retracking stays idempotent', () => {
  const builder = withPanel();
  builder.trackElement('panel', BOUNDS);
  assert.throws(() => builder.trackElement('panel', { ...BOUNDS, width: 10 }), /already tracked/);

  builder.translateElement('panel', 5, 5);
  builder.translateElement('panel', 5, -2);
  let payload = builder.compile();
  assert.deepEqual(payload.elements[0]?.targetBounds, { x: 110, y: 203, width: 320, height: 180 });
  assert.deepEqual(payload.elements[0]?.transformDelta, {
    dx: 10,
    dy: 3,
    dw: 0,
    dh: 0,
    scaleX: 1,
    scaleY: 1,
  });

  builder.setElementBounds('panel', { x: 7, y: 8, width: 30, height: 40 });
  payload = builder.compile();
  assert.deepEqual(payload.elements[0]?.targetBounds, { x: 7, y: 8, width: 30, height: 40 });
  assert.deepEqual(payload.elements[0]?.transformDelta, {
    dx: -93,
    dy: -192,
    dw: -290,
    dh: -140,
    scaleX: 30 / 320,
    scaleY: 40 / 180,
  });
  assert.deepEqual(payload.elements[0]?.originalBounds, { ...BOUNDS });

  builder.setElementBounds('panel', BOUNDS);
  assert.deepEqual(builder.compile().elements[0]?.transformDelta, { ...IDENTITY });
});

test('incremental edits overwrite per property and clear only removes the selected key', () => {
  const builder = withPanel();
  builder.setColorEdit('panel', 'accent', [1, 2, 3]);
  builder.setColorEdit('panel', 'accent', [9, 8, 7]);
  builder.setColorEdit('panel', 'text', [10, 11, 12]);
  assert.equal(builder.clearColorEdit('panel', 'text'), true);
  assert.equal(builder.clearColorEdit('panel', 'text'), false);

  builder.setTypographyEdit('panel', 'fontSize', 12);
  builder.setTypographyEdit('panel', 'fontSize', 15);
  builder.setTypographyEdit('panel', 'fontStyle', 'italic');
  builder.setTypographyEdit('panel', 'letterSpacing', -2);
  assert.equal(builder.clearTypographyEdit('panel', 'fontStyle'), true);
  assert.equal(builder.clearTypographyEdit('panel', 'fontStyle'), false);

  builder.setCurveTension('panel', 'tens-a', 0.2);
  builder.setCurveTension('panel', 'tens-a', 0.9);
  builder.setCurveTension('panel', 'tens-b', 0.4);
  assert.equal(builder.clearCurveTension('panel', 'tens-b'), true);
  assert.equal(builder.clearCurveTension('panel', 'tens-b'), false);

  const element = builder.compile().elements[0]!;
  assert.deepEqual(element.colorEdits, [{ property: 'accent', rgb: [9, 8, 7] }]);
  assert.deepEqual(element.typographyEdits, [
    { property: 'fontSize', value: 15 },
    { property: 'letterSpacing', value: -2 },
  ]);
  assert.deepEqual(element.curveTensionEdits, [{ handleId: 'tens-a', tension: 0.9 }]);
});

test('incremental notes: clamping, updates, removal reindexing and auto ids behave predictably', () => {
  const builder = withPanel();
  const first = builder.addSpatialNote({ elementId: 'panel', nx: 0.5, ny: 0.5, text: ' first ' });
  assert.equal(first.id, 'note-1');
  const clamped = builder.addSpatialNote({
    id: 'custom',
    elementId: 'panel',
    nx: 1.5,
    ny: -0.2,
    text: 'clamped',
  });
  assert.equal(clamped.nx, 1);
  assert.equal(clamped.ny, 0);

  const updated = builder.updateSpatialNote('note-1', { text: ' updated ', nx: 0.25, ny: 0.75 });
  assert.deepEqual(updated, {
    id: 'note-1',
    index: 0,
    elementId: 'panel',
    text: 'updated',
    nx: 0.25,
    ny: 0.75,
    x: 80,
    y: 135,
    px: 180,
    py: 335,
  });
  assert.equal(builder.removeSpatialNote('custom'), true);
  assert.equal(builder.removeSpatialNote('missing'), false);

  let payload = builder.compile();
  assert.equal(payload.notes.length, 1);
  assert.equal(payload.notes[0]?.id, 'note-1');
  assert.equal(payload.notes[0]?.index, 0);

  const next = builder.addSpatialNote({ elementId: 'panel', nx: 0, ny: 0, text: 'next' });
  assert.equal(next.id, 'note-2');
  assert.equal(next.index, 1);
  builder.clearSpatialNotes();
  assert.equal(builder.noteCount, 0);
  const fresh = builder.addSpatialNote({ elementId: 'panel', nx: 0, ny: 0, text: 'fresh' });
  assert.equal(fresh.id, 'note-1');

  payload = builder.compile();
  assert.equal(payload.notes.length, 1);
});

test('malformed builder inputs throw before mutating the pending bundle', () => {
  assert.throws(
    () => new DeveloperAnnotationBundleBuilder({ elements: 'nope' } as unknown as { elements: [] }),
    /elements must be an array/,
  );
  const builder = withPanel();
  const baseline = builder.serialize();

  assert.throws(() => builder.trackElement('', BOUNDS), /non-empty/);
  assert.throws(
    () => builder.trackElement('x', { x: Number.NaN, y: 0, width: 1, height: 1 }),
    /finite number/,
  );
  assert.throws(
    () => builder.trackElement('y', { x: 0, y: 0, width: -1, height: 1 }),
    /non-negative/,
  );
  assert.throws(() => builder.setElementBounds('ghost', BOUNDS), /unknown developer annotation element/);
  assert.throws(() => builder.translateElement('panel', Number.POSITIVE_INFINITY, 0), /finite number/);

  assert.throws(() => builder.setColorEdit('panel', 'pink' as never, [1, 2, 3]), /color property/);
  assert.throws(() => builder.setColorEdit('panel', 'text', [1, 2] as never), /tuple/);
  assert.throws(() => builder.setColorEdit('panel', 'text', [1, 2, 300]), /between 0 and 255/);
  assert.throws(() => builder.setColorEdit('panel', 'text', [Number.NaN, 0, 0]), /finite number/);

  assert.throws(
    () => builder.setTypographyEdit('panel', 'fontVariant' as never, 'small-caps'),
    /typography property/,
  );
  assert.throws(() => builder.setTypographyEdit('panel', 'fontSize', 3), /fontSize/);
  assert.throws(() => builder.setTypographyEdit('panel', 'fontWeight', 600.5), /integer/);
  assert.throws(() => builder.setTypographyEdit('panel', 'fontStyle', 'slanted'), /fontStyle/);
  assert.throws(() => builder.setTypographyEdit('panel', 'fontFamily', '   '), /non-empty/);
  assert.throws(() => builder.setTypographyEdit('panel', 'fontFamily', 'A\nB'), /control/);

  assert.throws(() => builder.setCurveTension('panel', '', 0.5), /non-empty/);
  assert.throws(() => builder.setCurveTension('panel', 'h', 1.1), /between 0 and 1/);
  assert.throws(() => builder.setCurveTension('panel', 'h', Number.NaN), /finite number/);

  assert.throws(
    () => builder.addSpatialNote({ elementId: 'ghost', nx: 0, ny: 0, text: 'note' }),
    /unknown developer annotation element/,
  );
  assert.throws(
    () => builder.addSpatialNote({ elementId: 'panel', nx: Number.NaN, ny: 0, text: 'note' }),
    /finite number/,
  );
  assert.throws(
    () => builder.addSpatialNote({
      elementId: 'panel',
      nx: 0,
      ny: 0,
      text: 'x'.repeat(DEVELOPER_ANNOTATION_MAX_NOTE_CHARS + 1),
    }),
    /at most/,
  );
  assert.throws(
    () => builder.addSpatialNote({ elementId: 'panel', nx: 0, ny: 0, text: '   ' }),
    /non-empty/,
  );
  assert.equal(builder.serialize(), baseline, 'rejected mutations must leave the pending bundle unchanged');

  builder.addSpatialNote({ id: 'dupe', elementId: 'panel', nx: 0, ny: 0, text: 'ok' });
  assert.throws(
    () => builder.addSpatialNote({ id: 'dupe', elementId: 'panel', nx: 0, ny: 0, text: 'again' }),
    /duplicate/,
  );
  assert.throws(() => builder.updateSpatialNote('missing', { text: 'x' }), /unknown developer spatial note/);

  const afterFailed = builder.compile();
  assert.equal(afterFailed.elements.length, builder.elementCount);
  const beforeValidAdd = builder.serialize();
  const afterValidAdd = builder.addSpatialNote({ elementId: 'panel', nx: 0, ny: 0, text: 'ok' });
  assert.equal(builder.noteCount, 2);
  assert.equal(afterValidAdd.id, 'note-1');
  assert.notEqual(beforeValidAdd, builder.serialize());
});

test('bundle limits are enforced for elements, notes and curve handles', () => {
  const elements = new DeveloperAnnotationBundleBuilder();
  for (let index = 0; index < DEVELOPER_ANNOTATION_MAX_ELEMENTS; index += 1) {
    elements.trackElement('e' + index, BOUNDS);
  }
  assert.equal(elements.elementCount, DEVELOPER_ANNOTATION_MAX_ELEMENTS);
  assert.throws(() => elements.trackElement('overflow', BOUNDS), /exceeds 64 elements/);

  const notes = withPanel();
  for (let index = 0; index < DEVELOPER_ANNOTATION_MAX_NOTES; index += 1) {
    notes.addSpatialNote({ elementId: 'panel', nx: 0, ny: 0, text: 'n' + index });
  }
  assert.equal(notes.noteCount, DEVELOPER_ANNOTATION_MAX_NOTES);
  assert.throws(
    () => notes.addSpatialNote({ elementId: 'panel', nx: 0, ny: 0, text: 'overflow' }),
    /exceeds 256 notes/,
  );

  const curves = withPanel();
  for (let index = 0; index < DEVELOPER_ANNOTATION_MAX_CURVE_HANDLES; index += 1) {
    curves.setCurveTension('panel', 'h' + index, index / 100);
  }
  assert.throws(
    () => curves.setCurveTension('panel', 'overflow', 0.5),
    /exceeds 32 curve tension handles/,
  );
});

test('payload validation rejects malformed or internally inconsistent bundles', () => {
  const valid = samplePayload();
  assert.deepEqual(validateDeveloperAnnotationBundle(valid), valid);

  const wrongKind = mutatedPayload();
  wrongKind.kind = 'inframe.wrong';
  assert.throws(() => validateDeveloperAnnotationBundle(wrongKind), /kind/);

  const wrongVersion = mutatedPayload();
  wrongVersion.protocolVersion = 2;
  assert.throws(() => validateDeveloperAnnotationBundle(wrongVersion), /protocolVersion/);

  const duplicateElementIds = mutatedPayload();
  duplicateElementIds.elementIds.push(duplicateElementIds.elementIds[0]);
  assert.throws(() => validateDeveloperAnnotationBundle(duplicateElementIds), /duplicate/);

  const missingElementId = mutatedPayload();
  missingElementId.elementIds = [];
  assert.throws(() => validateDeveloperAnnotationBundle(missingElementId), /exactly match/);

  const wrongDelta = mutatedPayload();
  wrongDelta.elements[0].transformDelta.dx += 1;
  assert.throws(() => validateDeveloperAnnotationBundle(wrongDelta), /transformDelta\.dx/);

  const duplicateColor = mutatedPayload();
  duplicateColor.elements[0].colorEdits.push({ ...duplicateColor.elements[0].colorEdits[0] });
  assert.throws(() => validateDeveloperAnnotationBundle(duplicateColor), /duplicate color/);

  const badColor = mutatedPayload();
  badColor.elements[0].colorEdits[0].rgb = [0, 0, 999];
  assert.throws(() => validateDeveloperAnnotationBundle(badColor), /between 0 and 255/);

  const wrongNoteIndex = mutatedPayload();
  wrongNoteIndex.notes[0].index = 2;
  assert.throws(() => validateDeveloperAnnotationBundle(wrongNoteIndex), /array position/);

  const wrongNoteAnchor = mutatedPayload();
  wrongNoteAnchor.notes[0].nx = 1.2;
  assert.throws(() => validateDeveloperAnnotationBundle(wrongNoteAnchor), /normalized coordinates/);

  const wrongNotePixel = mutatedPayload();
  wrongNotePixel.notes[0].px += 1;
  assert.throws(() => validateDeveloperAnnotationBundle(wrongNotePixel), /coordinates do not match/);

  const ghostNote = mutatedPayload();
  ghostNote.notes[0].elementId = 'ghost';
  assert.throws(() => validateDeveloperAnnotationBundle(ghostNote), /unknown element/);

  const duplicateNote = mutatedPayload();
  const noteCopy = { ...duplicateNote.notes[0], index: 1 };
  duplicateNote.notes.push(noteCopy);
  assert.throws(() => validateDeveloperAnnotationBundle(duplicateNote), /duplicate developer spatial note id/);

  assert.throws(() => parseDeveloperAnnotationBundle('{not json'), SyntaxError);
  assert.throws(() => parseDeveloperAnnotationBundle('null'), /must be an object/);
});

test('Enter-to-commit serialization is deterministic, canonical and consumes pending state', () => {
  const builder = new DeveloperAnnotationBundleBuilder({
    elements: [{ elementId: 'beta', bounds: { x: 0, y: 0, width: 10, height: 20 } }],
  });
  builder.trackElement('alpha', BOUNDS);
  builder.translateElement('alpha', 2, 3);
  builder.setColorEdit('alpha', 'text', [1, 2, 3]);
  builder.setTypographyEdit('alpha', 'fontSize', 18);
  builder.setCurveTension('alpha', 'h', 0.3);
  builder.addSpatialNote({ id: 'n1', elementId: 'alpha', nx: 0.5, ny: 0.5, text: 'hello' });

  const preview = builder.serialize();
  assert.equal(builder.elementCount, 2);
  assert.equal(builder.noteCount, 1);
  assert.equal(preview, builder.serialize(), 'preview serialization does not consume edits');

  const json = builder.serializeOnEnter();
  assert.equal(builder.elementCount, 0);
  assert.equal(builder.noteCount, 0);
  const committed = parseDeveloperAnnotationBundle(json);
  assert.equal(committed.elementIds[0], 'alpha');
  assert.equal(committed.elementIds[1], 'beta');
  assert.equal(committed.notes[0]?.text, 'hello');
  assert.equal(committed.elements[0]?.transformDelta.dx, 2);
  assert.equal(committed.elements[0]?.colorEdits[0]?.rgb[0], 1);

  assert.deepEqual(builder.compileOnEnter(), {
    kind: DEVELOPER_ANNOTATION_BUNDLE_KIND,
    protocolVersion: DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION,
    elementIds: [],
    elements: [],
    notes: [],
  });

  const alias = withPanel();
  alias.setColorEdit('panel', 'accent', [7, 8, 9]);
  const first = alias.commitOnEnter();
  assert.equal(first.elements.length, 1);
  assert.equal(alias.elementCount, 0);
  assert.equal(alias.commitOnEnter().elements.length, 0);
});

test('serialization is independent of edit/registration order and canonicalizes key order', () => {
  const alphaA = new DeveloperAnnotationBundleBuilder();
  alphaA.trackElement('beta', { x: 0, y: 0, width: 10, height: 20 });
  alphaA.trackElement('alpha', BOUNDS);
  alphaA.setColorEdit('alpha', 'text', [1, 2, 3]);
  alphaA.setColorEdit('alpha', 'background', [4, 5, 6]);
  alphaA.setTypographyEdit('alpha', 'letterSpacing', 2);
  alphaA.setTypographyEdit('alpha', 'fontSize', 15);
  alphaA.setCurveTension('alpha', 'h2', 0.2);
  alphaA.setCurveTension('alpha', 'h1', 0.4);
  alphaA.addSpatialNote({ id: 'n2', elementId: 'alpha', nx: 0.5, ny: 0.5, text: 'second' });
  alphaA.addSpatialNote({ id: 'n1', elementId: 'alpha', nx: 0.25, ny: 0.25, text: 'first' });

  const alphaB = new DeveloperAnnotationBundleBuilder({
    elements: [
      { elementId: 'alpha', bounds: BOUNDS },
      { elementId: 'beta', bounds: { x: 0, y: 0, width: 10, height: 20 } },
    ],
  });
  alphaB.setCurveTension('alpha', 'h1', 0.4);
  alphaB.setCurveTension('alpha', 'h2', 0.2);
  alphaB.setTypographyEdit('alpha', 'fontSize', 15);
  alphaB.setTypographyEdit('alpha', 'letterSpacing', 2);
  alphaB.setColorEdit('alpha', 'background', [4, 5, 6]);
  alphaB.setColorEdit('alpha', 'text', [1, 2, 3]);
  alphaB.addSpatialNote({ id: 'n2', elementId: 'alpha', nx: 0.5, ny: 0.5, text: 'second' });
  alphaB.addSpatialNote({ id: 'n1', elementId: 'alpha', nx: 0.25, ny: 0.25, text: 'first' });

  assert.equal(alphaA.serialize(), alphaB.serialize());
  assert.deepEqual(alphaA.compile(), alphaB.compile());

  const shuffled = JSON.parse(JSON.stringify({
    notes: alphaA.compile().notes,
    protocolVersion: DEVELOPER_ANNOTATION_BUNDLE_PROTOCOL_VERSION,
    elements: alphaA.compile().elements,
    elementIds: alphaA.compile().elementIds,
    kind: DEVELOPER_ANNOTATION_BUNDLE_KIND,
  })) as DeveloperAnnotationBundlePayload;
  assert.equal(serializeDeveloperAnnotationBundle(shuffled), alphaA.serialize());
});
