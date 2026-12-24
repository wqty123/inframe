import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PixelSegmentationError,
  PixelSegmentationProvider,
  WinUiaSceneError,
  WinUiaSceneProvider,
  segmentationLabelKind,
  uiaControlTypeKind,
  type RawSegmentationSegment,
  type SegmentationBackendPort,
  type WinUiaElement,
  type WinUiaTreePort,
} from '../src/index.js';
import type { SceneQueryContext } from '@inframe/core-types';

const VIEWPORT = { x: 0, y: 0, width: 1000, height: 800 };

function uiaCtx(overrides: Partial<SceneQueryContext> = {}): SceneQueryContext {
  return { appId: 'notepad', windowHandle: '0x1234', viewport: VIEWPORT, ...overrides };
}

function makeUiaTree(elements: readonly WinUiaElement[]): WinUiaTreePort {
  return { capture: async () => elements };
}

function sampleElements(): WinUiaElement[] {
  return [
    {
      runtimeId: 'e1',
      name: '  Save   document ',
      controlType: 'Button',
      boundingBox: { x: 500, y: 300, width: 100, height: 40 },
      isEnabled: true,
      automationId: 'btnSave',
    },
    {
      runtimeId: 'e2',
      name: 'Password',
      controlType: 'Edit',
      boundingBox: { x: 10, y: 10, width: 300, height: 60 },
      isPassword: true,
    },
    {
      runtimeId: 'e3',
      name: 'A very long paragraph ' + 'lorem ipsum dolor sit amet '.repeat(10),
      controlType: 'text',
      boundingBox: { x: 10, y: 100, width: 400, height: 200 },
    },
    {
      runtimeId: 'e4',
      name: 'pic',
      controlType: 'Image',
      boundingBox: { x: 10, y: 320, width: 50, height: 50 },
      isEnabled: false,
    },
    {
      runtimeId: 'e5',
      name: 'Off screen pane',
      controlType: 'Pane',
      boundingBox: { x: 2000, y: 2000, width: 100, height: 100 },
    },
    {
      runtimeId: 'e6',
      name: 'Root pane',
      controlType: 'Pane',
      boundingBox: { x: 0, y: 0, width: 2000, height: 2000 },
    },
    { runtimeId: '', name: 'bad id', controlType: 'Button', boundingBox: { x: 1, y: 1, width: 2, height: 2 } },
    { runtimeId: 'e7', name: 'zero size', controlType: 'Button', boundingBox: { x: 1, y: 1, width: 0, height: 10 } },
  ];
}

describe('@inframe/host-desktop-adapter — WinUiaSceneProvider', () => {
  it('maps UIA control types to VisualEntityKind', () => {
    assert.equal(uiaControlTypeKind('Button'), 'ui_control');
    assert.equal(uiaControlTypeKind(' splitbutton '), 'ui_control');
    assert.equal(uiaControlTypeKind('Edit'), 'ui_control');
    assert.equal(uiaControlTypeKind('Document'), 'text_block');
    assert.equal(uiaControlTypeKind('TEXT'), 'text_block');
    assert.equal(uiaControlTypeKind('Image'), 'image_region');
    assert.equal(uiaControlTypeKind('Pane'), 'unknown');
    assert.equal(uiaControlTypeKind(''), 'unknown');
  });

  it('extracts viewport-clipped candidates with kinds, attributes, labels and focus prior', async () => {
    const provider = new WinUiaSceneProvider({ tree: makeUiaTree(sampleElements()), now: () => 777 });
    assert.equal(provider.id, 'win-uia');
    assert.equal(provider.source, 'win_uia');
    assert.equal(provider.priority, 90);

    const snapshot = await provider.extractCandidates(uiaCtx({ focusPoint: { x: 520, y: 320 } }));
    assert.equal(snapshot.source, 'win_uia');
    assert.equal(snapshot.capturedAtMonotonicMs, 777);
    assert.deepEqual(
      snapshot.candidates.map((c) => c.id),
      ['e1', 'e2', 'e3', 'e4', 'e6'],
    );

    const byId = new Map(snapshot.candidates.map((c) => [c.id, c]));
    const save = byId.get('e1');
    assert.equal(save?.kind, 'ui_control');
    assert.equal(save?.label, 'Save document');
    assert.deepEqual(save?.attributes, ['button', 'automation:btnSave']);
    assert.equal(save?.nativeRef, 'e1');
    assert.equal(save?.prior, 1);
    assert.deepEqual(save?.box, { x: 500, y: 300, width: 100, height: 40 });

    const password = byId.get('e2');
    assert.deepEqual(password?.attributes, ['edit', 'password']);
    assert.equal(password?.prior, 0.8);

    const text = byId.get('e3');
    assert.equal(text?.kind, 'text_block');
    assert.equal(text?.label?.length, 120);
    assert.ok(text?.label?.endsWith('…'));

    const image = byId.get('e4');
    assert.equal(image?.kind, 'image_region');
    assert.deepEqual(image?.attributes, ['image', 'disabled']);

    assert.equal(byId.get('e6')?.kind, 'unknown');
    assert.equal(byId.has('e5'), false);
    assert.equal(byId.has('e7'), false);

    // Returned boxes are copies, not references to the tree snapshot.
    const elements = sampleElements();
    const isolated = new WinUiaSceneProvider({ tree: makeUiaTree(elements) });
    const isolatedSnapshot = await isolated.extractCandidates(uiaCtx());
    (isolatedSnapshot.candidates[0]?.box as { x: number }).x = 999;
    assert.equal(elements[0]?.boundingBox.x, 500);
  });

  it('filters by requestedKinds and respects appIds constraints', async () => {
    const provider = new WinUiaSceneProvider({
      tree: makeUiaTree(sampleElements()),
      appIds: ['notepad', 'wordpad'],
      maxLabelLength: 8,
      now: () => 100,
    });
    const snapshot = await provider.extractCandidates(uiaCtx({ requestedKinds: ['ui_control', 'text_block'] }));
    assert.deepEqual(
      snapshot.candidates.map((c) => c.id),
      ['e1', 'e2', 'e3'],
    );
    assert.equal(snapshot.candidates[0]?.label, 'Save do…');

    const restricted = new WinUiaSceneProvider({ tree: makeUiaTree(sampleElements()), appIds: ['msedge'] });
    assert.equal(restricted.supports(uiaCtx()), false);
    await assert.rejects(
      () => restricted.extractCandidates(uiaCtx()),
      (err: unknown) => err instanceof WinUiaSceneError && err.code === 'UIA_SCENE_UNSUPPORTED',
    );
  });

  it('reports unsupported contexts and UIA tree failures explicitly', async () => {
    const provider = new WinUiaSceneProvider({ tree: makeUiaTree([]) });
    assert.equal(provider.supports(uiaCtx({ windowHandle: undefined })), false);
    assert.equal(provider.supports(uiaCtx({ windowHandle: '' })), false);
    assert.equal(provider.supports(uiaCtx({ viewport: { x: 0, y: 0, width: 0, height: 800 } })), false);
    assert.equal(provider.supports(uiaCtx({ appId: '' })), true);

    await assert.rejects(
      () => provider.extractCandidates(uiaCtx({ windowHandle: undefined })),
      (err: unknown) => err instanceof WinUiaSceneError && err.code === 'UIA_SCENE_UNSUPPORTED',
    );

    const failing = new WinUiaSceneProvider({
      tree: {
        capture: async () => {
          throw new Error('UIA_E_ELEMENTNOTAVAILABLE');
        },
      },
    });
    await assert.rejects(
      () => failing.extractCandidates(uiaCtx()),
      (err: unknown) => err instanceof WinUiaSceneError && err.code === 'UIA_TREE_UNAVAILABLE' && /UIA_E_ELEMENTNOTAVAILABLE/.test(err.message),
    );

    const malformed = new WinUiaSceneProvider({
      tree: { capture: async () => 'nope' as unknown as readonly WinUiaElement[] },
    });
    await assert.rejects(
      () => malformed.extractCandidates(uiaCtx()),
      (err: unknown) => err instanceof WinUiaSceneError && err.code === 'UIA_TREE_UNAVAILABLE',
    );
  });
});

function pixelCtx(overrides: Partial<SceneQueryContext> = {}): SceneQueryContext {
  return { appId: 'explorer', viewport: VIEWPORT, ...overrides };
}

function fakeBackend(segments: readonly RawSegmentationSegment[]): SegmentationBackendPort & { requests: unknown[] } {
  const requests: unknown[] = [];
  return {
    name: 'fake-seg',
    requests,
    isAvailable: () => true,
    async segment(req) {
      requests.push(req);
      return segments;
    },
  };
}

function sampleSegments(): RawSegmentationSegment[] {
  return [
    { id: 's1', label: 'person', box: { x: 100, y: 100, width: 200, height: 400 }, score: 0.9, maskRef: 'm1' },
    { id: 's2', label: 'person head', box: { x: 110, y: 105, width: 190, height: 380 }, score: 0.7 },
    { id: 's3', label: 'chart', box: { x: 400, y: 50, width: 300, height: 200 }, score: 0.8 },
    { id: 's4', label: 'noise', box: { x: 0, y: 0, width: 10, height: 10 }, score: 0.2 },
    { id: 's5', label: 'background wallpaper', box: { x: -50, y: -50, width: 300, height: 300 }, score: 0.6 },
    { id: 's6', label: 'button', box: { x: 2000, y: 50, width: 100, height: 40 }, score: 0.95 },
    { id: 's7', label: 'mystery', box: { x: 700, y: 600, width: 50, height: 50 }, score: 0.5 },
    { id: 's8', label: 'broken score', box: { x: 10, y: 10, width: 20, height: 20 }, score: 1.5 },
    { id: '', label: 'no id', box: { x: 10, y: 10, width: 20, height: 20 }, score: 0.9 },
  ];
}

describe('@inframe/host-desktop-adapter — PixelSegmentationProvider', () => {
  it('classifies open-vocabulary labels deterministically', () => {
    assert.equal(segmentationLabelKind('Desktop icon'), 'desktop_icon');
    assert.equal(segmentationLabelKind('桌面图标'), 'desktop_icon');
    assert.equal(segmentationLabelKind('person'), 'person');
    assert.equal(segmentationLabelKind('人像'), 'person');
    assert.equal(segmentationLabelKind('Bar chart'), 'chart');
    assert.equal(segmentationLabelKind('折线图'), 'chart');
    assert.equal(segmentationLabelKind('Button'), 'ui_control');
    assert.equal(segmentationLabelKind('Paragraph text'), 'text_block');
    assert.equal(segmentationLabelKind('段落文字'), 'text_block');
    assert.equal(segmentationLabelKind('Photo'), 'image_region');
    assert.equal(segmentationLabelKind('壁纸'), 'image_region');
    assert.equal(segmentationLabelKind('unclassified blob'), 'unknown');
    assert.equal(segmentationLabelKind('Mystery', { mystery: 'chart' }), 'chart');
  });

  it('thresholds, clips, suppresses overlapping segments and sorts by score', async () => {
    const backend = fakeBackend(sampleSegments());
    const provider = new PixelSegmentationProvider({
      backend,
      now: () => 555,
      labels: ['person', 'chart', 'icon', 'text'],
      maxSegments: 12,
    });
    const snapshot = await provider.extractCandidates(pixelCtx({ focusPoint: { x: 450, y: 120 } }));
    assert.equal(snapshot.source, 'pixel_segmentation');
    assert.equal(snapshot.capturedAtMonotonicMs, 555);
    assert.deepEqual(
      snapshot.candidates.map((c) => c.id),
      ['seg:s1', 'seg:s3', 'seg:s5', 'seg:s7'],
    );

    const byId = new Map(snapshot.candidates.map((c) => [c.id, c]));
    const person = byId.get('seg:s1');
    assert.equal(person?.kind, 'person');
    assert.equal(person?.nativeRef, 's1');
    assert.deepEqual(person?.attributes, ['person', 'mask:m1']);
    assert.equal(person?.prior, 0.9);

    const clipped = byId.get('seg:s5');
    assert.equal(clipped?.kind, 'image_region');
    assert.deepEqual(clipped?.box, { x: 0, y: 0, width: 250, height: 250 });
    assert.equal(clipped?.prior, 0.6);

    assert.equal(byId.get('seg:s7')?.kind, 'unknown');
    assert.deepEqual(backend.requests, [
      { viewport: VIEWPORT, labels: ['person', 'chart', 'icon', 'text'], maxSegments: 12 },
    ]);
  });

  it('applies requestedKinds, kind overrides, NMS threshold and minScore', async () => {
    const backend = fakeBackend(sampleSegments());
    const provider = new PixelSegmentationProvider({
      backend,
      kindOverrides: { mystery: 'chart' },
      minScore: 0.45,
      iouThreshold: 0.65,
    });

    const filtered = await provider.extractCandidates(pixelCtx({ requestedKinds: ['chart', 'image_region'] }));
    assert.deepEqual(
      filtered.candidates.map((c) => c.id),
      ['seg:s3', 'seg:s5', 'seg:s7'],
    );
    assert.equal(filtered.candidates[2]?.kind, 'chart');

    const keepOverlaps = new PixelSegmentationProvider({ backend, iouThreshold: 0.99 });
    const withOverlap = await keepOverlaps.extractCandidates(pixelCtx());
    assert.deepEqual(
      withOverlap.candidates.map((c) => c.id),
      ['seg:s1', 'seg:s3', 'seg:s2', 'seg:s5', 'seg:s7'],
    );

    const strict = new PixelSegmentationProvider({ backend, minScore: 0.75 });
    const strictResult = await strict.extractCandidates(pixelCtx());
    assert.deepEqual(
      strictResult.candidates.map((c) => c.id),
      ['seg:s1', 'seg:s3'],
    );
  });

  it('fails loudly for unsupported contexts, unavailable backends and backend errors', async () => {
    const unavailable = new PixelSegmentationProvider({ backend: { isAvailable: () => false, segment: async () => [] } });
    assert.equal(unavailable.supports(pixelCtx()), true);
    await assert.rejects(
      () => unavailable.extractCandidates(pixelCtx()),
      (err: unknown) => err instanceof PixelSegmentationError && err.code === 'SEGMENTATION_BACKEND_UNAVAILABLE',
    );

    const throwingAvail = new PixelSegmentationProvider({
      backend: {
        isAvailable: () => {
          throw new Error('worker crashed');
        },
        segment: async () => [],
      },
    });
    await assert.rejects(
      () => throwingAvail.extractCandidates(pixelCtx()),
      (err: unknown) => err instanceof PixelSegmentationError && err.code === 'SEGMENTATION_BACKEND_UNAVAILABLE',
    );

    const provider = new PixelSegmentationProvider({ backend: fakeBackend([]) });
    assert.equal(provider.supports(pixelCtx({ appId: '' })), false);
    assert.equal(provider.supports(pixelCtx({ viewport: { x: 0, y: 0, width: 0, height: 10 } })), false);
    await assert.rejects(
      () => provider.extractCandidates(pixelCtx({ appId: '' })),
      (err: unknown) => err instanceof PixelSegmentationError && err.code === 'SEGMENTATION_UNSUPPORTED',
    );

    const failing = new PixelSegmentationProvider({
      backend: {
        segment: async () => {
          throw new Error('CUDA out of memory');
        },
      },
    });
    await assert.rejects(
      () => failing.extractCandidates(pixelCtx()),
      (err: unknown) => err instanceof PixelSegmentationError && err.code === 'SEGMENTATION_FAILED' && /CUDA out of memory/.test(err.message),
    );

    const malformed = new PixelSegmentationProvider({
      backend: { segment: async () => null as unknown as readonly RawSegmentationSegment[] },
    });
    await assert.rejects(
      () => malformed.extractCandidates(pixelCtx()),
      (err: unknown) => err instanceof PixelSegmentationError && err.code === 'SEGMENTATION_FAILED',
    );
  });
});


describe('@inframe/host-desktop-adapter — scene provider hardening', () => {
  it('fails closed on malformed UIA contexts, elements, duplicate ids and protection markers', async () => {
    const provider = new WinUiaSceneProvider({ tree: makeUiaTree([]) });
    assert.equal(provider.supports(undefined as unknown as SceneQueryContext), false);
    assert.equal(provider.supports(null as unknown as SceneQueryContext), false);
    assert.equal(provider.supports(uiaCtx({ viewport: undefined as unknown as SceneQueryContext['viewport'] })), false);
    assert.equal(provider.supports(uiaCtx({ viewport: { x: Number.NaN, y: 0, width: 100, height: 100 } })), false);
    assert.equal(provider.supports(uiaCtx({ viewport: { x: 0, y: 0, width: -10, height: 100 } })), false);
    await assert.rejects(
      () => provider.extractCandidates(undefined as unknown as SceneQueryContext),
      (err: unknown) => err instanceof WinUiaSceneError && err.code === 'UIA_SCENE_UNSUPPORTED',
    );
    assert.equal(uiaControlTypeKind(undefined as unknown as string), 'unknown');
    assert.equal(uiaControlTypeKind('   '), 'unknown');

    const elements = [
      { runtimeId: 'dup', name: 'First', controlType: 'Button', boundingBox: { x: 0, y: 0, width: 10, height: 10 } },
      { runtimeId: 'dup', name: 'Second', controlType: 'Button', boundingBox: { x: 20, y: 20, width: 10, height: 10 } },
      {
        runtimeId: 'edit1',
        name: 'Search',
        controlType: 'Edit',
        boundingBox: { x: 50, y: 0, width: 100, height: 20 },
        isEditable: true,
      },
      {
        runtimeId: 'pw',
        name: 'Password',
        controlType: 'Edit',
        boundingBox: { x: 160, y: 0, width: 100, height: 20 },
        isPassword: true,
        isEditable: true,
      },
      { runtimeId: 123, name: 'bad id', controlType: 'Button', boundingBox: { x: 0, y: 0, width: 5, height: 5 } },
      { runtimeId: 'badbox', controlType: 'Button', boundingBox: null },
      { runtimeId: 'nonstr', name: 42, controlType: 7, boundingBox: { x: 0, y: 50, width: 10, height: 10 }, automationId: 9 },
      null,
    ] as unknown as WinUiaElement[];
    const treeProvider = new WinUiaSceneProvider({ tree: makeUiaTree(elements), now: () => 42 });
    const snapshot = await treeProvider.extractCandidates(uiaCtx());
    assert.deepEqual(
      snapshot.candidates.map((c) => c.id),
      ['dup', 'edit1', 'pw', 'nonstr'],
    );
    const byId = new Map(snapshot.candidates.map((c) => [c.id, c]));
    assert.equal(byId.get('dup')?.label, 'First');
    assert.deepEqual(byId.get('edit1')?.attributes, ['edit', 'editable']);
    assert.deepEqual(byId.get('pw')?.attributes, ['edit', 'editable', 'password']);
    assert.equal(byId.get('nonstr')?.kind, 'unknown');
    assert.equal(byId.get('nonstr')?.label, undefined);
    assert.deepEqual(byId.get('nonstr')?.attributes, []);

    // Empty requestedKinds behaves like the DOM scene provider: nothing is requested, nothing is returned.
    const none = await treeProvider.extractCandidates(uiaCtx({ requestedKinds: [] }));
    assert.deepEqual(none.candidates, []);
    assert.equal(treeProvider.supports(uiaCtx({ viewport: undefined as unknown as SceneQueryContext['viewport'] })), false);

    // The provider copies appIds so later caller mutation cannot widen its scope.
    const appIds = ['notepad'];
    const scoped = new WinUiaSceneProvider({ tree: makeUiaTree(elements), appIds });
    appIds.push('explorer');
    assert.equal(scoped.supports(uiaCtx({ appId: 'explorer' })), false);
  });

  it('rejects non-finite scores and duplicate backend ids, enforces maxSegments after ordering and keeps deterministic ties', async () => {
    const segments: RawSegmentationSegment[] = [
      { id: 'b', label: 'person', box: { x: 0, y: 0, width: 100, height: 100 }, score: 0.8 },
      { id: 'a', label: 'chart', box: { x: 200, y: 0, width: 100, height: 100 }, score: 0.8 },
      { id: 'c', label: 'mystery', box: { x: 400, y: 0, width: 100, height: 100 }, score: 0.9 },
      { id: 'd', label: 'text', box: { x: 600, y: 0, width: 100, height: 100 }, score: 0.7 },
      { id: 'dup', label: 'person', box: { x: 0, y: 200, width: 50, height: 50 }, score: 0.6 },
      { id: 'dup', label: 'person', box: { x: 100, y: 200, width: 50, height: 50 }, score: 0.95 },
    ];
    const provider = new PixelSegmentationProvider({ backend: fakeBackend(segments), maxSegments: 3 });
    const snapshot = await provider.extractCandidates(pixelCtx());
    assert.deepEqual(
      snapshot.candidates.map((c) => c.id),
      ['seg:dup', 'seg:c', 'seg:a'],
    );
    const keptDup = snapshot.candidates[0];
    assert.deepEqual(keptDup?.box, { x: 100, y: 200, width: 50, height: 50 });
    assert.equal(keptDup?.prior, 0.95);
    assert.equal(snapshot.candidates.find((c) => c.id === 'seg:c')?.kind, 'unknown');

    // Reversed input order yields the same deterministic order.
    const reversed = new PixelSegmentationProvider({
      backend: fakeBackend([...segments].reverse()),
      maxSegments: 3,
    });
    const reversedSnapshot = await reversed.extractCandidates(pixelCtx());
    assert.deepEqual(
      reversedSnapshot.candidates.map((c) => c.id),
      ['seg:dup', 'seg:c', 'seg:a'],
    );

    const scores: RawSegmentationSegment[] = [
      { id: 'nan', label: 'person', box: { x: 0, y: 0, width: 10, height: 10 }, score: Number.NaN },
      { id: 'inf', label: 'person', box: { x: 20, y: 0, width: 10, height: 10 }, score: Number.POSITIVE_INFINITY },
      { id: 'neg', label: 'person', box: { x: 40, y: 0, width: 10, height: 10 }, score: -0.1 },
      { id: 'str', label: 'person', box: { x: 60, y: 0, width: 10, height: 10 }, score: '0.9' as unknown as number },
      { id: 'zero', label: 'unknown thing', box: { x: 80, y: 0, width: 10, height: 10 }, score: 0 },
      { id: 'ok', label: 'person', box: { x: 100, y: 0, width: 10, height: 10 }, score: 1 },
    ];
    const zeroMin = new PixelSegmentationProvider({ backend: fakeBackend(scores), minScore: 0 });
    const zeroSnapshot = await zeroMin.extractCandidates(pixelCtx());
    assert.deepEqual(
      zeroSnapshot.candidates.map((c) => c.id),
      ['seg:ok', 'seg:zero'],
    );
    assert.equal(zeroSnapshot.candidates[1]?.kind, 'unknown');
    assert.deepEqual(zeroSnapshot.candidates[1]?.attributes, ['unknown thing']);

    // Empty requestedKinds matches the DOM/UIA providers: nothing is requested, nothing is returned.
    const none = await zeroMin.extractCandidates(pixelCtx({ requestedKinds: [] }));
    assert.deepEqual(none.candidates, []);

    // Unknown/gibberish labels stay 'unknown' and override keys are trimmed/case-insensitive.
    assert.equal(segmentationLabelKind('zzz!!! ???'), 'unknown');
    assert.equal(segmentationLabelKind(undefined as unknown as string), 'unknown');
    assert.equal(segmentationLabelKind('   '), 'unknown');
    assert.equal(segmentationLabelKind('mystery', { ' Mystery ': 'chart' }), 'chart');
  });
});
