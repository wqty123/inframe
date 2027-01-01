import test from 'node:test';
import assert from 'node:assert/strict';
import {
  E_STALE_NODE,
  LIVING_NODE_MAX_EPOCH,
  StaleNodeError,
  UNIVERSAL_MCP_TOOL_NAMES,
  assertValidLivingNodeEpoch,
  createLivingNode,
  isStaleNodeErrorPayload,
  isValidLivingNodeEpoch,
  livingNodeToWire,
  logicalToPhysicalPx,
  normRectToPhysicalRect,
  physicalRectToNormRect,
  validateLivingNodeWire,
  validateNodeTargetRef,
  validateNormRect,
  validatePinnedSpan,
  type LivingNodeWire,
  type SpatialObject,
} from '../src/index.js';

const CANONICAL_SAMPLE_WIRE: LivingNodeWire = {
  nodeId: 'uia:4242:btn-save',
  epoch: 42,
  substrate: 'uia',
  normRect: { x: 0.125, y: 0.25, w: 0.5, h: 0.125, baseline: 0.02, fontPx: 14 },
  anchor: {
    hwnd: 4242,
    rect: { x: 0.125, y: 0.25, width: 0.5, height: 0.125 },
    coordinateSpace: 'clientNormalized',
    scrollXRatio: 0,
    scrollYRatio: 0.25,
    documentKey: 'doc:readme.md',
  },
  writable: 'overlay',
  pinnedSpans: [
    {
      quoteExact: 'Screen Awakening',
      prefix: 'implement ',
      suffix: ' contract',
      startOffset: 10,
      endOffset: 26,
      pageIndex: 0,
      normFallback: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
    },
  ],
  tier: 1,
  opacity: 'sandboxed',
};

test('#374 P-1a: LivingNode extends SpatialObject and round-trips exact Rust wire JSON', () => {
  const spatial: SpatialObject = {
    objectId: 'uia:4242:btn-save',
    source: 'uia',
    kind: 'button',
    label: 'Save',
    box: { x: 320, y: 400, width: 1280, height: 200 },
    hwnd: 4242,
    firstSeenTs: 1000,
    lastSeenTs: 1050,
    relations: {},
  };

  const node = createLivingNode(spatial, CANONICAL_SAMPLE_WIRE);
  assert.equal(node.nodeId, spatial.objectId);
  assert.equal(node.epoch, 42);
  assert.equal(node.substrate, 'uia');
  assert.equal(node.writable, 'overlay');
  assert.equal(node.tier, 1);
  assert.equal(node.opacity, 'sandboxed');
  assert.equal(node.pinnedSpans?.[0]?.quoteExact, 'Screen Awakening');

  const wire = livingNodeToWire(node);
  const roundTripped = validateLivingNodeWire(JSON.parse(JSON.stringify(wire)));
  assert.deepEqual(roundTripped, CANONICAL_SAMPLE_WIRE);

  assert.throws(
    () => createLivingNode({ ...spatial, objectId: 'uia:4242:other' }, CANONICAL_SAMPLE_WIRE),
    /must match spatial\.objectId/,
  );

  // Empty pinnedSpans array normalizes cleanly to omitted optional property (matches Rust skip_serializing_if).
  const minimal = validateLivingNodeWire({
    nodeId: 'ocr:1:line-0',
    epoch: 0,
    substrate: 'ocr',
    normRect: { x: 0, y: 0, w: 1, h: 1 },
    anchor: { hwnd: 1, rect: { x: 0, y: 0, width: 2560, height: 1600 } },
    writable: 'readonly',
    pinnedSpans: [],
    tier: 0,
  });
  assert.equal('pinnedSpans' in minimal, false);
  assert.equal('opacity' in minimal, false);
});

test('#374 P-1a: Client Area [0,1] <-> physical px rounds cleanly at 2560x1600 @ 125% DPI', () => {
  // 2048x1280 logical @ 125% = 2560x1600 physical.
  assert.equal(logicalToPhysicalPx(2048, 1.25), 2560);
  assert.equal(logicalToPhysicalPx(1280, 1.25), 1600);
  assert.equal(logicalToPhysicalPx(1, 1.25), 1);
  assert.equal(logicalToPhysicalPx(2, 1.25), 3);
  assert.equal(logicalToPhysicalPx(10, 1.25), 13);

  const full = normRectToPhysicalRect({ x: 0, y: 0, w: 1, h: 1 }, 2560, 1600);
  assert.deepEqual(full, { x: 0, y: 0, width: 2560, height: 1600 });

  // Adjacent thirds share exact integer boundaries (no 1px seam or overlap).
  const t1 = normRectToPhysicalRect({ x: 0, y: 0, w: 1 / 3, h: 0.5 }, 2560, 1600);
  const t2 = normRectToPhysicalRect({ x: 1 / 3, y: 0, w: 1 / 3, h: 0.5 }, 2560, 1600);
  const t3 = normRectToPhysicalRect({ x: 2 / 3, y: 0, w: 1 / 3, h: 0.5 }, 2560, 1600);
  assert.equal(t1.x + t1.width, t2.x);
  assert.equal(t2.x + t2.width, t3.x);
  assert.equal(t3.x + t3.width, 2560);

  // Physical -> norm -> physical round-trip at 2560x1600.
  const phys = { x: 320, y: 200, width: 640, height: 400 };
  const norm = physicalRectToNormRect(phys, 2560, 1600);
  assert.deepEqual(norm, { x: 0.125, y: 0.125, w: 0.25, h: 0.25 });
  assert.deepEqual(normRectToPhysicalRect(norm, 2560, 1600), phys);

  // Subpixel hairline snapping: 1 logical px at 125% = 1.25px physical -> 1px rounded.
  const hairline = normRectToPhysicalRect({ x: 0.001, y: 0.001, w: 1.25 / 2560, h: 1.25 / 1600 }, 2560, 1600);
  assert.equal(Number.isInteger(hairline.x), true);
  assert.equal(Number.isInteger(hairline.y), true);
  assert.equal(Number.isInteger(hairline.width), true);
  assert.equal(Number.isInteger(hairline.height), true);
});

test('#374 P-1a: NaN, Infinity, out-of-bounds NormRect, and invalid 48-bit epoch are rejected', () => {
  // 48-bit epoch fits strictly within JS safe integer range.
  assert.equal(LIVING_NODE_MAX_EPOCH, 281_474_976_710_655);
  assert.equal(Number.isSafeInteger(LIVING_NODE_MAX_EPOCH), true);
  assert.equal(LIVING_NODE_MAX_EPOCH < Number.MAX_SAFE_INTEGER, true);

  assert.equal(isValidLivingNodeEpoch(0), true);
  assert.equal(isValidLivingNodeEpoch(LIVING_NODE_MAX_EPOCH), true);
  assert.equal(assertValidLivingNodeEpoch(LIVING_NODE_MAX_EPOCH), LIVING_NODE_MAX_EPOCH);

  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, LIVING_NODE_MAX_EPOCH + 1, Number.MAX_SAFE_INTEGER, '42']) {
    assert.equal(isValidLivingNodeEpoch(bad), false, `expected invalid epoch: ${String(bad)}`);
    assert.throws(() => assertValidLivingNodeEpoch(bad));
    assert.throws(() => validateNodeTargetRef({ nodeId: 'n1', expectedEpoch: bad }));
  }

  for (const badFloat of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.01, 1.01]) {
    assert.throws(() => validateNormRect({ x: badFloat, y: 0, w: 0.1, h: 0.1 }));
    assert.throws(() => validateNormRect({ x: 0, y: badFloat, w: 0.1, h: 0.1 }));
    assert.throws(() => validateNormRect({ x: 0, y: 0, w: badFloat, h: 0.1 }));
    assert.throws(() => validateNormRect({ x: 0, y: 0, w: 0.1, h: badFloat }));
  }
  assert.throws(() => validateNormRect({ x: 0.6, y: 0, w: 0.5, h: 0.1 }));
  assert.throws(() => validateNormRect({ x: 0, y: 0.7, w: 0.1, h: 0.4 }));
  assert.throws(() => validateNormRect({ x: 0, y: 0, w: 0.1, h: 0.1, baseline: Number.NaN }));
  assert.throws(() => validateNormRect({ x: 0, y: 0, w: 0.1, h: 0.1, baseline: -1 }));
  assert.throws(() => validateNormRect({ x: 0, y: 0, w: 0.1, h: 0.1, fontPx: 0 }));
  assert.throws(() => validateNormRect({ x: 0, y: 0, w: 0.1, h: 0.1, fontPx: Number.POSITIVE_INFINITY }));

  assert.throws(() => logicalToPhysicalPx(Number.NaN, 1.25));
  assert.throws(() => logicalToPhysicalPx(100, Number.POSITIVE_INFINITY));
  assert.throws(() => logicalToPhysicalPx(100, 0));
  assert.throws(() => normRectToPhysicalRect({ x: 0, y: 0, w: 0.5, h: 0.5 }, 0, 1600));
  assert.throws(() => normRectToPhysicalRect({ x: 0, y: 0, w: 0.5, h: 0.5 }, 2560, Number.NaN));
  assert.throws(() => physicalRectToNormRect({ x: 0, y: 0, width: 2561, height: 100 }, 2560, 1600));
  assert.throws(() => physicalRectToNormRect({ x: -1, y: 0, width: 100, height: 100 }, 2560, 1600));

  assert.throws(() => validatePinnedSpan({ quoteExact: '' }));
  assert.throws(() => validatePinnedSpan({ quoteExact: 'ok', startOffset: 20, endOffset: 10 }));
  assert.throws(() => validatePinnedSpan({ quoteExact: 'ok', normFallback: { x: 0, y: 0, w: Number.NaN, h: 0.1 } }));
  assert.throws(() => validateLivingNodeWire({ ...CANONICAL_SAMPLE_WIRE, substrate: 'unknown' }));
  assert.throws(() => validateLivingNodeWire({ ...CANONICAL_SAMPLE_WIRE, writable: 'sudo' }));
  assert.throws(() => validateLivingNodeWire({ ...CANONICAL_SAMPLE_WIRE, tier: 3 }));
  assert.throws(() => validateLivingNodeWire({ ...CANONICAL_SAMPLE_WIRE, opacity: 'anticheat' }));
});

test('#374 P-1a: E_STALE_NODE payload guard, NodeTargetRef, and MCP 4-primitive invariant', () => {
  const err = new StaleNodeError({
    nodeId: 'uia:4242:btn-save',
    expectedEpoch: 3,
    currentEpoch: 5,
    latestRev: 12,
  });
  const payload = err.toPayload();
  assert.equal(payload.code, E_STALE_NODE);
  assert.equal(isStaleNodeErrorPayload(payload), true);
  assert.equal(isStaleNodeErrorPayload({ ...payload, code: 'OTHER' }), false);
  assert.equal(isStaleNodeErrorPayload({ ...payload, currentEpoch: LIVING_NODE_MAX_EPOCH + 1 }), false);
  assert.equal(isStaleNodeErrorPayload({ ...payload, latestRev: -1 }), false);

  assert.deepEqual(validateNodeTargetRef({ nodeId: 'uia:4242:btn-save', expectedEpoch: 42 }), {
    nodeId: 'uia:4242:btn-save',
    expectedEpoch: 42,
  });

  // Strict MCP primitive invariant: observe / paint / act / recall only.
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'newtype.observe',
    'newtype.paint',
    'newtype.act',
    'newtype.recall',
  ]);
  assert.equal(UNIVERSAL_MCP_TOOL_NAMES.length, 4);
});
