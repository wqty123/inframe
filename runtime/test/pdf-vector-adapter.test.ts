import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOCUMENT_VECTOR_COORDINATE_SPACE,
  DOCUMENT_VECTOR_STREAM_VERSION,
  PdfVectorStreamAdapter,
  UNIVERSAL_MCP_TOOL_NAMES,
  applyDocumentVectorAffine,
  buildPdfVectorLivingNodes,
  buildPdfVectorRenderPlan,
  documentVectorPageContentHash,
  extractDocumentVectorPages,
  normRectToPhysicalRect,
  normalizePdfVectorPage,
  pdfPageToNormalizedMatrix,
  pdfVectorNodeId,
  pdfVectorRenderCacheKey,
  pdfVectorStreamAdapter,
  planNodeToChartTransform,
  validateLivingNodeWire,
  type DocumentVectorColor,
  type DocumentVectorPageStream,
  type DocumentVectorRotation,
  type PdfRect,
  type PdfVectorLivingNodeContext,
  type PdfVectorObjectSource,
  type PdfVectorPageSource,
  type PdfVectorPathObject,
  type PdfVectorViewport,
} from '../src/index.js';

const DOC_HASH = 'sha256:' + '0123456789abcdef'.repeat(4);
const CROP_BOX: PdfRect = { left: 10, bottom: 20, right: 210, top: 120 }; // 200 x 100 pt
const MEDIA_BOX: PdfRect = { left: 0, bottom: 0, right: 220, top: 140 };
const PATH_BOX: PdfRect = { left: 30, bottom: 30, right: 90, top: 70 };

function page(overrides: Partial<PdfVectorPageSource> = {}): PdfVectorPageSource {
  return {
    documentHash: DOC_HASH,
    pageIndex: 0,
    pageCount: 3,
    mediaBox: MEDIA_BOX,
    cropBox: CROP_BOX,
    rotation: 0,
    objects: [],
    ...overrides,
  };
}

function pathObject(objectIndex = 0, overrides: Partial<PdfVectorPathObject> = {}): PdfVectorPathObject {
  return {
    kind: 'path',
    objectIndex,
    bounds: PATH_BOX,
    segments: [
      { type: 'move', x: 30, y: 30 },
      { type: 'line', x: 90, y: 30 },
      { type: 'cubic', x1: 90, y1: 50, x2: 90, y2: 70, x: 50, y: 70 },
      { type: 'close' },
    ],
    ...overrides,
  };
}

test('#374 PDF vector adapter: CropBox + top-left normalization preserves path geometry and paint', () => {
  const fillColor: DocumentVectorColor = { r: 0.1, g: 0.2, b: 0.3, alpha: 0.5 };
  const strokeColor: DocumentVectorColor = { r: 0.9, g: 0, b: 0 };
  const source = page({
    objects: [
      pathObject(0, {
        fillColor,
        strokeColor,
        strokeWidthPt: 2.5,
        fillRule: 'evenodd',
      }),
    ],
  });
  const stream: DocumentVectorPageStream = normalizePdfVectorPage(source);

  assert.equal(stream.version, DOCUMENT_VECTOR_STREAM_VERSION);
  assert.equal(stream.sourceKind, 'pdf');
  assert.equal(stream.coordinateSpace, DOCUMENT_VECTOR_COORDINATE_SPACE);
  assert.equal(stream.pageIndex, 0);
  assert.equal(stream.pageCount, 3);
  assert.equal(stream.rotation, 0);
  assert.equal(stream.pageWidthPt, 200);
  assert.equal(stream.pageHeightPt, 100);
  assert.equal(stream.completeness, 'complete');
  assert.match(stream.contentHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(stream.commands.length, 1);
  assert.equal(stream.unresolved.length, 0);

  const command = stream.commands[0];
  if (command === undefined || command.kind !== 'path') assert.fail('expected one path command');
  assert.deepEqual(command.bounds, { x: 0.1, y: 0.5, w: 0.3, h: 0.4 });
  assert.deepEqual(command.segments, [
    { type: 'move', x: 0.1, y: 0.9 },
    { type: 'line', x: 0.4, y: 0.9 },
    { type: 'cubic', x1: 0.4, y1: 0.7, x2: 0.4, y2: 0.5, x: 0.2, y: 0.5 },
    { type: 'close' },
  ]);
  assert.deepEqual(command.style, {
    fill: { color: fillColor, rule: 'evenodd' },
    stroke: { color: strokeColor, width: 2.5 },
  });
  // No mutation of the input is required: deterministic normalized output round-trips as JSON.
  assert.deepEqual(normalizePdfVectorPage(JSON.parse(JSON.stringify(source))), stream);
});

test('#374 PDF vector adapter: 0/90/180/270 degree rotation yields top-left page coords and swapped dimensions', () => {
  const cases: readonly {
    rotation: DocumentVectorRotation;
    expected: { x: number; y: number; w: number; h: number };
    topLeft: { x: number; y: number };
    width: number;
    height: number;
  }[] = [
    { rotation: 0, expected: { x: 0.1, y: 0.6, w: 0.3, h: 0.3 }, topLeft: { x: 0, y: 0 }, width: 200, height: 100 },
    { rotation: 90, expected: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 }, topLeft: { x: 1, y: 0 }, width: 100, height: 200 },
    { rotation: 180, expected: { x: 0.6, y: 0.1, w: 0.3, h: 0.3 }, topLeft: { x: 1, y: 1 }, width: 200, height: 100 },
    { rotation: 270, expected: { x: 0.6, y: 0.6, w: 0.3, h: 0.3 }, topLeft: { x: 0, y: 1 }, width: 100, height: 200 },
  ];
  const sourceBox: PdfRect = { left: 0, bottom: 0, right: 200, top: 100 };
  const objectBox: PdfRect = { left: 20, bottom: 10, right: 80, top: 40 };

  for (const item of cases) {
    const source = page({
      mediaBox: sourceBox,
      cropBox: sourceBox,
      rotation: item.rotation,
      objects: [
        {
          ...pathObject(0),
          bounds: objectBox,
          segments: [
            { type: 'move', x: 20, y: 10 },
            { type: 'line', x: 80, y: 40 },
          ],
        },
      ],
    });
    const stream = normalizePdfVectorPage(source);
    const command = stream.commands[0];
    if (command === undefined || command.kind !== 'path') assert.fail(`missing path for ${item.rotation}`);
    assert.deepEqual(command.bounds, item.expected, `bounds for rotation ${item.rotation}`);
    assert.equal(stream.pageWidthPt, item.width);
    assert.equal(stream.pageHeightPt, item.height);
    const matrix = pdfPageToNormalizedMatrix(source);
    assert.deepEqual(applyDocumentVectorAffine(matrix, { x: 0, y: 100 }), item.topLeft, `top-left for rotation ${item.rotation}`);
  }
});

test('#374 PDF vector adapter: CropBox clips visible bounds but preserves exact off-page path control points', () => {
  const edgeBox: PdfRect = { left: -30, bottom: 40, right: 50, top: 80 };
  const stream = normalizePdfVectorPage(page({
    objects: [
      pathObject(0, {
        bounds: edgeBox,
        segments: [
          { type: 'move', x: -30, y: 40 },
          { type: 'line', x: 50, y: 80 },
          { type: 'close' },
        ],
      }),
    ],
  }));
  const command = stream.commands[0];
  if (command === undefined || command.kind !== 'path') assert.fail('expected clipped path');
  // Crop starts at (10,20) and is 200x100: visible part is x in [0,0.2], y in [0.4,0.8].
  assert.deepEqual(command.bounds, { x: 0, y: 0.4, w: 0.2, h: 0.4 });
  assert.deepEqual(command.segments[0], { type: 'move', x: -0.2, y: 0.8 });
  assert.deepEqual(command.segments[1], { type: 'line', x: 0.2, y: 0.4 });
});

test('#374 PDF vector adapter: fully off-page source objects do not become phantom LivingNodes', () => {
  const outsideRects: readonly PdfRect[] = [
    { left: -110, bottom: 30, right: -60, top: 70 }, // left of CropBox
    { left: 250, bottom: 30, right: 300, top: 70 }, // right of CropBox
    { left: 30, bottom: -60, right: 90, top: -10 }, // below CropBox
    { left: 30, bottom: 140, right: 90, top: 180 }, // above CropBox
  ];
  const stream = normalizePdfVectorPage(page({
    objects: outsideRects.map((bounds, index) => pathObject(index, {
      bounds,
      segments: [
        { type: 'move', x: bounds.left, y: bounds.bottom },
        { type: 'line', x: bounds.right, y: bounds.top },
      ],
    })),
  }));
  assert.equal(stream.commands.length, 0, 'no fully off-page path may be clamped into a fake node');
  assert.equal(stream.unresolved.length, 0);
  assert.equal(buildPdfVectorLivingNodes(stream, { viewport: VIEWPORT, epoch: 1, hwnd: 2 }).length, 0);

  const imageAndUnsupported = normalizePdfVectorPage(page({
    objects: [
      { kind: 'image', objectIndex: 0, bounds: outsideRects[0]! },
      { kind: 'unsupported', objectIndex: 1, bounds: outsideRects[1]!, sourceKind: 'shading', reason: 'out of page' },
      { kind: 'unsupported', objectIndex: 2, sourceKind: 'form', reason: 'unknown bounds stay explicit' },
    ],
  }));
  assert.deepEqual(imageAndUnsupported.unresolved.map((item) => item.objectIndex), [2]);
  assert.equal(imageAndUnsupported.unresolved[0]?.bounds, undefined);
  assert.equal(imageAndUnsupported.completeness, 'unsupported');
});

test('#374 PDF vector adapter: non-zero CropBox combined with 90/270 rotation stays top-left aligned', () => {
  for (const item of [
    { rotation: 90 as const, expected: { x: 0.1, y: 0.1, w: 0.4, h: 0.3 }, width: 100, height: 200 },
    { rotation: 270 as const, expected: { x: 0.5, y: 0.6, w: 0.4, h: 0.3 }, width: 100, height: 200 },
  ]) {
    const source = page({ rotation: item.rotation, objects: [pathObject(0)] });
    const stream = normalizePdfVectorPage(source);
    const command = stream.commands[0];
    if (command === undefined || command.kind !== 'path') assert.fail(`missing rotated path ${item.rotation}`);
    assert.deepEqual(command.bounds, item.expected, `crop+rotation ${item.rotation}`);
    assert.equal(stream.pageWidthPt, item.width);
    assert.equal(stream.pageHeightPt, item.height);
    const matrix = pdfPageToNormalizedMatrix(source);
    const topLeft = item.rotation === 90 ? { x: 10, y: 120 } : { x: 10, y: 120 };
    assert.deepEqual(applyDocumentVectorAffine(matrix, topLeft), item.rotation === 90 ? { x: 1, y: 0 } : { x: 0, y: 1 });
  }
});

test('#374 PDF vector adapter: images and unsupported objects are explicit fallbacks, never silent omissions', () => {
  const withFallback = normalizePdfVectorPage(page({
    objects: [
      pathObject(0),
      { kind: 'image', objectIndex: 1, bounds: PATH_BOX },
      { kind: 'unsupported', objectIndex: 2, bounds: PATH_BOX, sourceKind: 'shading', reason: 'shading requires raster fallback' },
    ],
  }));
  assert.equal(withFallback.completeness, 'partial');
  assert.equal(withFallback.commands.length, 1);
  assert.deepEqual(withFallback.unresolved.map((item) => [item.objectIndex, item.kind]), [[1, 'image'], [2, 'unsupported']]);
  assert.deepEqual(withFallback.unresolved[0]?.bounds, { x: 0.1, y: 0.5, w: 0.3, h: 0.4 });
  assert.equal(withFallback.unresolved[1]?.sourceKind, 'shading');
  assert.equal(withFallback.unresolved[1]?.reason, 'shading requires raster fallback');

  const imageOnly = normalizePdfVectorPage(page({
    objects: [{ kind: 'image', objectIndex: 7, bounds: PATH_BOX }],
  }));
  assert.equal(imageOnly.completeness, 'unsupported');
  assert.equal(imageOnly.commands.length, 0);
  assert.equal(imageOnly.unresolved.length, 1);
  assert.equal(normalizePdfVectorPage(page()).completeness, 'complete');

  // vector_direct boundary: raster/unsupported objects must never become convertible LivingNodes.
  const ctx = { viewport: VIEWPORT, epoch: 1, hwnd: 2 };
  assert.deepEqual(buildPdfVectorLivingNodes(withFallback, ctx).map((node) => node.nodeId), [
    pdfVectorNodeId(DOC_HASH, 0, 0),
  ]);
  assert.equal(buildPdfVectorLivingNodes(imageOnly, ctx).length, 0);
});

test('#374 PDF vector adapter: malformed geometry, duplicates, and unsupported segments fail closed', () => {
  assert.throws(() => normalizePdfVectorPage(page({ pageCount: 0 })), /pageCount/);
  assert.throws(() => normalizePdfVectorPage(page({ pageCount: 1, pageIndex: 1 })), /pageIndex/);
  assert.throws(
    () => normalizePdfVectorPage(page({ mediaBox: { left: 0, bottom: 0, right: 0, top: 100 } })),
    /positive width and height/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({ rotation: 45 as unknown as DocumentVectorRotation })),
    /rotation/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [pathObject(1), pathObject(1)],
    })),
    /duplicate objectIndex/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [pathObject(0, { segments: [{ type: 'line', x: 1, y: 1 }] })],
    })),
    /begin with a move/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [pathObject(0, {
        segments: [{ type: 'move', x: Number.NaN, y: 0 }, { type: 'line', x: 1, y: 1 }],
      })],
    })),
    /segments\[0\]\.x/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [pathObject(0, { fillColor: { r: 2, g: 0, b: 0 } })],
    })),
    /fillColor\.r/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [pathObject(0, { fillColor: { r: 0, g: 0, b: 0, alpha: 2 } })],
    })),
    /fillColor\.alpha/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [pathObject(0, { strokeColor: { r: 0, g: 0, b: 0 }, strokeWidthPt: -1 })],
    })),
    /strokeWidthPt/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      mediaBox: { left: 0, bottom: 0, right: Infinity, top: 100 },
    })),
    /mediaBox\.right/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({ documentHash: 'pdf:sha256:abc' })),
    /documentHash/,
  );
});

test('#374 PDF vector adapter: extraction budgets fail closed and mid-stream abort is honored', () => {
  assert.throws(
    () => normalizePdfVectorPage(page({ objects: [pathObject(0), pathObject(1)] }), { maxObjects: 1 }),
    /maxObjects/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({ objects: [pathObject(0)] }), { maxSegments: 3 }),
    /maxSegments/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [{ kind: 'text', objectIndex: 0, bounds: PATH_BOX, text: 'abcdef' }],
    }), { maxTextChars: 3 }),
    /maxTextChars/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [{ kind: 'unsupported', objectIndex: 0, sourceKind: 'shading', reason: 'four' }],
    }), { maxTextChars: 3 }),
    /maxTextChars/,
  );
  assert.throws(
    () => normalizePdfVectorPage(page({
      objects: [
        { kind: 'text', objectIndex: 0, bounds: PATH_BOX, text: 'ab' },
        { kind: 'text', objectIndex: 1, bounds: PATH_BOX, text: 'cd' },
      ],
    }), { maxTextChars: 3 }),
    /maxTextChars/,
  );

  const controller = new AbortController();
  const objects: PdfVectorObjectSource[] = [pathObject(0), pathObject(1)];
  Object.defineProperty(objects, 1, {
    configurable: true,
    enumerable: true,
    get() {
      controller.abort();
      return pathObject(1);
    },
  });
  assert.throws(
    () => normalizePdfVectorPage(page({ objects }), { signal: controller.signal }),
    /abort/i,
  );
});

test('#374 PDF vector adapter: content hash is deterministic and sensitive to geometry/style', () => {
  const a = normalizePdfVectorPage(page({ objects: [pathObject(0)] }));
  const b = normalizePdfVectorPage(page({ objects: [JSON.parse(JSON.stringify(pathObject(0)))] }));
  assert.equal(a.contentHash, b.contentHash);
  const { contentHash: _contentHash, ...body } = a;
  assert.equal(a.contentHash, documentVectorPageContentHash(body));
  const moved = normalizePdfVectorPage(page({ objects: [pathObject(0, { bounds: { ...PATH_BOX, top: 71 } })] }));
  assert.notEqual(a.contentHash, moved.contentHash);
  const colored = normalizePdfVectorPage(page({ objects: [pathObject(0, { fillColor: { r: 0, g: 0, b: 1 } })] }));
  assert.notEqual(a.contentHash, colored.contentHash);
});

const VIEWPORT: PdfVectorViewport = {
  clientPhysicalWidthPx: 1000,
  clientPhysicalHeightPx: 500,
  dpr: 1.25,
  pageToClient: [0.5, 0, 0, 0.5, 0.25, 0.25],
};

test('#374 PDF vector adapter: render cache key includes content, page geometry, target pixels, and DPR', () => {
  const stream = normalizePdfVectorPage(page({ objects: [pathObject(0)] }));
  const key = pdfVectorRenderCacheKey(stream, VIEWPORT);
  assert.match(key, /^pdf-vector-render:sha256:[0-9a-f]{64}$/);
  assert.equal(pdfVectorRenderCacheKey(stream, VIEWPORT), key);

  const higherDpr = { ...VIEWPORT, dpr: 1.5 };
  assert.notEqual(pdfVectorRenderCacheKey(stream, higherDpr), key);
  const bigger = { ...VIEWPORT, clientPhysicalWidthPx: 1001 };
  assert.notEqual(pdfVectorRenderCacheKey(stream, bigger), key);
  const shifted = { ...VIEWPORT, pageToClient: [0.5, 0, 0, 0.5, 0.25, 0.26] as const };
  assert.notEqual(pdfVectorRenderCacheKey(stream, shifted), key);
  const moved = normalizePdfVectorPage(page({ objects: [pathObject(0, { bounds: { ...PATH_BOX, top: 71 } })] }));
  assert.notEqual(pdfVectorRenderCacheKey(moved, VIEWPORT), key);

  const plan = buildPdfVectorRenderPlan(stream, VIEWPORT);
  assert.equal(plan.cacheKey, key);
  assert.equal(plan.targetWidthPx, 1000);
  assert.equal(plan.targetHeightPx, 500);
  assert.equal(plan.dpr, 1.25);
  assert.deepEqual(plan.clip, { x: 0, y: 0, w: 1, h: 1 });
  assert.equal(plan.commands, stream.commands);
  assert.equal(plan.completeness, 'complete');
  assert.ok(Object.isFrozen(plan.commands));
  assert.throws(() => pdfVectorRenderCacheKey(stream, { ...VIEWPORT, dpr: 0 }), /dpr/);
  assert.throws(() => buildPdfVectorRenderPlan(stream, { ...VIEWPORT, clientPhysicalWidthPx: 0 }), /clientPhysicalWidthPx/);
  assert.throws(
    () => pdfVectorRenderCacheKey(stream, { ...VIEWPORT, pageToClient: [Number.NaN, 0, 0, 1, 0, 0] }),
    /pageToClient/,
  );
});

test('#374 PDF vector adapter: tampered content hash and mutable-page forgery are rejected', () => {
  const stream = normalizePdfVectorPage(page({ objects: [pathObject(0)] }));
  assert.ok(Object.isFrozen(stream));
  assert.ok(Object.isFrozen(stream.commands));
  const first = stream.commands[0];
  if (first === undefined || first.kind !== 'path') assert.fail('expected a path command');
  assert.ok(Object.isFrozen(first.segments));
  const forged: DocumentVectorPageStream = { ...stream, commands: [] };
  assert.throws(() => pdfVectorRenderCacheKey(forged, VIEWPORT), /contentHash/);
  assert.throws(() => buildPdfVectorRenderPlan(forged, VIEWPORT), /contentHash/);
  assert.throws(() => buildPdfVectorLivingNodes(forged, { viewport: VIEWPORT, epoch: 1, hwnd: 2 }), /contentHash/);

  // A shallow-frozen valid stream must still get nested commands frozen on verification.
  const shallowClone: DocumentVectorPageStream = JSON.parse(JSON.stringify(stream));
  Object.freeze(shallowClone);
  assert.equal(Object.isFrozen(shallowClone.commands), false);
  pdfVectorRenderCacheKey(shallowClone, VIEWPORT);
  assert.ok(Object.isFrozen(shallowClone.commands));
  const shallowFirst = shallowClone.commands[0];
  if (shallowFirst === undefined || shallowFirst.kind !== 'path') assert.fail('expected a path command');
  assert.ok(Object.isFrozen(shallowFirst.segments));
});

test('#374 PDF vector adapter: builds seven-field LivingNodes with client-normalized rects and physical boxes', () => {
  const text = 'Attention Is All You Need';
  const stream = normalizePdfVectorPage(page({
    objects: [
      pathObject(0),
      {
        kind: 'text', objectIndex: 1, bounds: { left: 30, bottom: 30, right: 110, top: 50 }, text,
        fillColor: { r: 0, g: 0, b: 0 },
      },
    ],
  }));
  const context: PdfVectorLivingNodeContext = {
    viewport: VIEWPORT,
    epoch: 42,
    hwnd: 4242,
    observedAtMs: 1234,
  };
  const nodes = buildPdfVectorLivingNodes(stream, context);
  assert.equal(nodes.length, 2);

  const pathNode = nodes[0];
  const textNode = nodes[1];
  assert.ok(pathNode);
  assert.ok(textNode);
  assert.equal(pathNode.nodeId, pdfVectorNodeId(DOC_HASH, 0, 0));
  assert.equal(pathNode.nodeId, `pdf:${DOC_HASH}:p0:o0`);
  assert.equal(pathNode.substrate, 'pdf');
  assert.equal(pathNode.epoch, 42);
  assert.equal(pathNode.source, 'detected_element');
  assert.equal(pathNode.kind, 'pdf.vector.path');
  assert.equal(pathNode.writable, 'readonly');
  assert.deepEqual(pathNode.normRect, { x: 0.3, y: 0.5, w: 0.15, h: 0.2 });
  assert.deepEqual(pathNode.box, { x: 300, y: 250, width: 150, height: 100 });
  assert.deepEqual(pathNode.box, normRectToPhysicalRect(pathNode.normRect, 1000, 500));
  assert.deepEqual(pathNode.anchor, {
    hwnd: 4242,
    rect: { x: 0.3, y: 0.5, width: 0.15, height: 0.2 },
    coordinateSpace: 'clientNormalized',
    documentKey: `hash:${DOC_HASH}`,
    hostKey: `hash:${DOC_HASH}`,
    documentHash: DOC_HASH,
  });
  assert.equal(pathNode.firstSeenTs, 1234);
  assert.equal(pathNode.lastSeenTs, 1234);
  validateLivingNodeWire(pathNode);

  assert.equal(textNode.nodeId, pdfVectorNodeId(DOC_HASH, 0, 1));
  assert.equal(textNode.kind, 'pdf.vector.text');
  assert.equal(textNode.text, text);
  assert.equal(textNode.label, text);
  assert.deepEqual(textNode.normRect, { x: 0.3, y: 0.6, w: 0.2, h: 0.1 });
  assert.deepEqual(textNode.pinnedSpans, [{
    quoteExact: text,
    pageIndex: 0,
    normFallback: { x: 0.3, y: 0.6, w: 0.2, h: 0.1 },
  }]);
  validateLivingNodeWire(textNode);
});

test('#374 PDF vector adapter: LivingNodes are clipped to the Client Area, skip offscreen objects, and honor context overrides', () => {
  const stream = normalizePdfVectorPage(page({ objects: [pathObject(0)] }));
  const clipped = buildPdfVectorLivingNodes(stream, {
    viewport: { ...VIEWPORT, pageToClient: [0.5, 0, 0, 0.5, 0.9, 0.2] } as PdfVectorViewport,
    epoch: 7, hwnd: 9,
  });
  assert.equal(clipped.length, 1);
  assert.deepEqual(clipped[0]?.normRect, { x: 0.95, y: 0.45, w: 0.05, h: 0.2 });

  const offscreen = buildPdfVectorLivingNodes(stream, {
    viewport: { ...VIEWPORT, pageToClient: [0.5, 0, 0, 0.5, 1.1, 0.2] },
    epoch: 7, hwnd: 9,
  });
  assert.equal(offscreen.length, 0);

  const overridden = buildPdfVectorLivingNodes(stream, {
    viewport: VIEWPORT, epoch: 1, hwnd: 2, observedAtMs: 99,
    writable: 'overlay', tier: 2, documentKey: 'pdf:custom-doc',
  });
  assert.equal(overridden[0]?.writable, 'overlay');
  assert.equal(overridden[0]?.tier, 2);
  assert.equal(overridden[0]?.anchor.documentKey, 'pdf:custom-doc');
  assert.equal(overridden[0]?.anchor.hostKey, `hash:${DOC_HASH}`);
});

test('#374 PDF vector adapter: zero-thickness stroked lines still project a LivingNode', () => {
  const lineBox: PdfRect = { left: 30, bottom: 50, right: 90, top: 50 };
  const stream = normalizePdfVectorPage(page({
    objects: [pathObject(0, {
      bounds: lineBox,
      segments: [
        { type: 'move', x: 30, y: 50 },
        { type: 'line', x: 90, y: 50 },
      ],
      strokeColor: { r: 0, g: 0, b: 0 },
      strokeWidthPt: 1,
    })],
  }));
  const command = stream.commands[0];
  if (command === undefined || command.kind !== 'path') assert.fail('expected line path');
  assert.deepEqual(command.bounds, { x: 0.1, y: 0.7, w: 0.3, h: 0 });
  const nodes = buildPdfVectorLivingNodes(stream, { viewport: VIEWPORT, epoch: 1, hwnd: 2 });
  assert.equal(nodes.length, 1);
  assert.ok((nodes[0]?.normRect.h ?? 0) > 0, 'zero-thickness hit box must gain positive height');
  assert.equal(nodes[0]?.normRect.w, 0.15);
  assert.ok((nodes[0]?.box.height ?? 0) > 0, 'physical hit box must satisfy the SpatialObjectGraph area gate');
  validateLivingNodeWire(nodes[0] ?? assert.fail('missing line node'));
});

test('#374 PDF vector adapter: sub-pixel positive-area paths still get a positive physical hit box', () => {
  const tinyBox: PdfRect = { left: 30, bottom: 30, right: 30.1, top: 70 };
  const stream = normalizePdfVectorPage(page({
    objects: [pathObject(0, {
      bounds: tinyBox,
      segments: [
        { type: 'move', x: 30, y: 30 },
        { type: 'line', x: 30.1, y: 30 },
        { type: 'line', x: 30.1, y: 70 },
        { type: 'line', x: 30, y: 70 },
        { type: 'close' },
      ],
    })],
  }));
  const nodes = buildPdfVectorLivingNodes(stream, { viewport: VIEWPORT, epoch: 1, hwnd: 2 });
  assert.equal(nodes.length, 1);
  assert.ok((nodes[0]?.normRect.w ?? 0) > 0);
  assert.ok((nodes[0]?.box.width ?? 0) > 0, 'rounded physical width would have collapsed to zero without hit-box widening');
});

test('#374 PDF vector adapter: source-neutral extractor interface, abort signal, and four-MCP boundary', async () => {
  const adapter = new PdfVectorStreamAdapter();
  assert.equal(adapter.adapterId, 'pdf-vector-source-v1');
  assert.equal(adapter.sourceKind, 'pdf');
  const source = page({ objects: [pathObject(0)] });
  assert.deepEqual(adapter.extractPage(source), pdfVectorStreamAdapter.extractPage(source));

  const pages = await extractDocumentVectorPages(adapter, [source, page({ pageIndex: 1 })]);
  assert.equal(pages.length, 2);
  assert.equal(pages[0]?.pageIndex, 0);
  assert.equal(pages[1]?.pageIndex, 1);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(async () => {
    await extractDocumentVectorPages(adapter, [source], { signal: controller.signal });
  });
  assert.throws(() => adapter.extractPage(source, { signal: controller.signal }));

  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
  ]);
  const plan = planNodeToChartTransform(pdfVectorNodeId(DOC_HASH, 0, 0), 'pdf', 'job-1');
  assert.equal(plan.mode, 'vector_direct');
  assert.equal(plan.instantConversionAllowed, true);
});
