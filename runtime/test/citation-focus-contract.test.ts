import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CITATION_FOCUS_EVENT,
  CITATION_FOCUS_MAX_DOCUMENT_ID_CHARS,
  normalizeCitationFocusBBox,
  normalizeCitationFocusEvent,
} from '../src/index.js';

const BBOX = { x: 12, y: 24, width: 300, height: 180 };
const CANONICAL = {
  event: CITATION_FOCUS_EVENT,
  documentId: 'doc-17',
  page: 3,
  bbox: BBOX,
} as const;

function hostEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'interaction',
    protocolVersion: 1,
    cardId: 'citation-card-1',
    action: 'citation_focus',
    event: 'citation_focus',
    documentId: 'doc-17',
    page: 3,
    bbox: { ...BBOX },
    tsMs: 424242,
    data: {
      event: 'citation_focus',
      documentId: 'doc-17',
      page: 3,
      bbox: { ...BBOX },
    },
    ...overrides,
  };
}

function eventWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    event: 'citation_focus',
    documentId: 'doc-17',
    page: 3,
    bbox: { ...BBOX },
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

test('normalizes the canonical host citation_focus envelope with mirrored data', () => {
  const raw = hostEnvelope({ documentId: '  doc-17  ' });
  const result = normalizeCitationFocusEvent(raw);
  assert.deepEqual(result, CANONICAL);
  assert.equal(CITATION_FOCUS_EVENT, 'citation_focus');
  assert.equal(result?.event, 'citation_focus');
  assert.notEqual(result, raw);
  assert.notEqual(result?.bbox, raw.bbox);
  assert.deepEqual(result, normalizeCitationFocusEvent(result));
});

test('accepts nested-only data, anchor, citationAnchor, and bounded JSON-string data', () => {
  const nestedData = {
    action: 'citation_focus',
    cardId: 'citation-card-1',
    data: { event: 'citation_focus', documentId: 'doc-nested', page: 4, bbox: [10, 20, 30, 40] },
  };
  assert.deepEqual(normalizeCitationFocusEvent(nestedData), {
    event: 'citation_focus', documentId: 'doc-nested', page: 4,
    bbox: { x: 10, y: 20, width: 30, height: 40 },
  });
  // Nested-only envelope: the mirrored data carries the citation_focus event marker.
  const nestedOnly = {
    data: { event: 'citation_focus', documentId: 'doc-nested-only', page: 7, bbox: [1, 2, 3, 4] },
  };
  assert.deepEqual(normalizeCitationFocusEvent(nestedOnly), {
    event: 'citation_focus', documentId: 'doc-nested-only', page: 7,
    bbox: { x: 1, y: 2, width: 3, height: 4 },
  });
  // Top-level action marker plus a locator-only data payload is also compatible.
  const nestedWithoutMarker = {
    action: 'citation_focus',
    data: { documentId: 'doc-nested-locator', page: 8, bbox: { left: 9, top: 10, width: 11, height: 12 } },
  };
  assert.deepEqual(normalizeCitationFocusEvent(nestedWithoutMarker), {
    event: 'citation_focus', documentId: 'doc-nested-locator', page: 8,
    bbox: { x: 9, y: 10, width: 11, height: 12 },
  });

  const topLevelOnly = {
    event: 'citation_focus', documentId: 'doc-top', page: 2,
    bbox: { left: 5, top: 6, width: 7, height: 8 },
  };
  assert.deepEqual(normalizeCitationFocusEvent(topLevelOnly), {
    event: 'citation_focus', documentId: 'doc-top', page: 2,
    bbox: { x: 5, y: 6, width: 7, height: 8 },
  });

  const anchorOnly = {
    action: 'citation_focus',
    anchor: { documentId: 'doc-anchor', page: 1, bbox: { x: -1, y: -2, width: 3, height: 4 } },
  };
  assert.deepEqual(normalizeCitationFocusEvent(anchorOnly), {
    event: 'citation_focus', documentId: 'doc-anchor', page: 1,
    bbox: { x: -1, y: -2, width: 3, height: 4 },
  });

  const citationAnchorOnly = {
    event: 'citation_focus',
    citationAnchor: { document_id: 'doc-snake', page: 5, bbox: { x: 1, y: 2, w: 3, h: 4 } },
  };
  assert.deepEqual(normalizeCitationFocusEvent(citationAnchorOnly), {
    event: 'citation_focus', documentId: 'doc-snake', page: 5,
    bbox: { x: 1, y: 2, width: 3, height: 4 },
  });

  const jsonData = {
    action: 'citation_focus',
    data: JSON.stringify({ event: 'citation_focus', documentId: 'doc-json', page: 6, bbox: [8, 9, 10, 11] }),
  };
  assert.deepEqual(normalizeCitationFocusEvent(jsonData), {
    event: 'citation_focus', documentId: 'doc-json', page: 6,
    bbox: { x: 8, y: 9, width: 10, height: 11 },
  });
});

test('normalizes all accepted bbox shapes and rejects non-finite/non-positive geometry', () => {
  assert.deepEqual(normalizeCitationFocusBBox({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeCitationFocusBBox({ left: 1, top: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeCitationFocusBBox([1, 2, 3, 4]), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeCitationFocusBBox({ x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeCitationFocusBBox({ x: -10, y: -20, width: 3.5, height: 4.5 }), { x: -10, y: -20, width: 3.5, height: 4.5 });
  const huge = normalizeCitationFocusBBox({ x: 0, y: 0, width: Number.MIN_VALUE, height: Number.MAX_VALUE });
  assert.deepEqual(huge, { x: 0, y: 0, width: Number.MIN_VALUE, height: Number.MAX_VALUE });
  assert.equal(Object.is(normalizeCitationFocusBBox({ x: -0, y: 0, width: 1, height: 1 })?.x, 0), true);

  const invalid: unknown[] = [
    null, undefined, 1, 'bbox', true, [], [1, 2, 3], [1, 2, 3, 4, 5],
    {}, { x: 1, y: 2, width: 3 }, { x: 1, y: 2, height: 4 },
    { x: 1, y: 2, width: 0, height: 4 }, { x: 1, y: 2, width: -3, height: 4 },
    { x: 1, y: 2, width: 3, height: 0 }, { x: 1, y: 2, width: 3, height: -4 },
    { x: Number.NaN, y: 2, width: 3, height: 4 }, { x: 1, y: Number.POSITIVE_INFINITY, width: 3, height: 4 },
    { x: 1, y: 2, width: Number.NEGATIVE_INFINITY, height: 4 }, { x: '1', y: 2, width: 3, height: 4 },
    { left: 1, top: 2, width: Number.NaN, height: 4 }, [1, 2, 3, Number.NaN], [1, 2, 0, 4],
  ];
  for (const value of invalid) assert.equal(normalizeCitationFocusBBox(value), null, JSON.stringify(value));
});

test('documentId and page enforce strict bounds and control-character rejection', () => {
  const max = 'd'.repeat(CITATION_FOCUS_MAX_DOCUMENT_ID_CHARS);
  assert.equal(normalizeCitationFocusEvent(eventWith({ documentId: max }))?.documentId, max);
  assert.equal(normalizeCitationFocusEvent(eventWith({ documentId: max + 'd' })), null);
  assert.equal(normalizeCitationFocusEvent(eventWith({ documentId: '  doc-17  ' }))?.documentId, 'doc-17');
  assert.equal(normalizeCitationFocusEvent({
    event: 'citation_focus', document_id: 'doc-snake', page: 3, bbox: { ...BBOX },
  })?.documentId, 'doc-snake');
  assert.equal(normalizeCitationFocusEvent(eventWith({ document_id: 'doc-17' }))?.documentId, 'doc-17');
  assert.equal(normalizeCitationFocusEvent(eventWith({ document_id: 'other-doc' })), null);
  for (const documentId of ['', '   ', 7, null, {}, ['doc'], 'doc\nid', 'doc\u0000id', 'doc\u001fid', 'doc\u007fid', 'doc\u0085id']) {
    assert.equal(normalizeCitationFocusEvent(eventWith({ documentId })), null, 'documentId ' + String(documentId));
  }

  assert.equal(normalizeCitationFocusEvent(eventWith({ page: 1 }))?.page, 1);
  assert.equal(normalizeCitationFocusEvent(eventWith({ page: Number.MAX_SAFE_INTEGER }))?.page, Number.MAX_SAFE_INTEGER);
  for (const page of [0, -0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '3', null]) {
    assert.equal(normalizeCitationFocusEvent(eventWith({ page })), null, 'page ' + String(page));
  }
});

test('malformed, ambiguous, conflicting, and hostile envelopes fail closed without throwing', () => {
  const valid = hostEnvelope();
  const invalid: unknown[] = [
    null, undefined, 42, 'citation_focus', true, [], [valid], {},
    { event: 'citation_focus', documentId: 'doc', page: 1 }, // missing bbox
    { action: 'quiz_submit', event: 'citation_focus', documentId: 'doc', page: 1, bbox: BBOX },
    { action: 'citation_focus', event: 'citation_submit', documentId: 'doc', page: 1, bbox: BBOX },
    eventWith({ action: 'citation_submit' }),
    eventWith({ event: 'citation_submit' }),
    hostEnvelope({ data: { event: 'citation_focus', documentId: 'other-doc', page: 3, bbox: { ...BBOX } } }),
    hostEnvelope({ data: { event: 'citation_focus', documentId: 'doc-17', page: 4, bbox: { ...BBOX } } }),
    hostEnvelope({ data: { event: 'citation_focus', documentId: 'doc-17', page: 3, bbox: { x: 12, y: 24, width: 0, height: 180 } } }),
    hostEnvelope({ data: '{not json' }),
    hostEnvelope({ data: [] }),
    hostEnvelope({ anchor: 'bad' }),
    hostEnvelope({ bbox: { x: 12, y: 24, width: Number.NaN, height: 180 } }),
    { documentId: 'doc-17', page: 3, bbox: BBOX }, // raw target without citation_focus marker
  ];
  for (const value of invalid) assert.equal(normalizeCitationFocusEvent(value), null, String(value));

  const hostile = {
    event: 'citation_focus',
    get documentId(): string { throw new Error('hostile documentId'); },
    page: 1,
    bbox: { ...BBOX },
  };
  assert.equal(normalizeCitationFocusEvent(hostile), null);
  const hostileBbox = { x: 1, y: 2, width: 3, get height(): number { throw new Error('hostile height'); } };
  assert.equal(normalizeCitationFocusBBox(hostileBbox), null);
});

test('normalizer is pure, deterministic, synchronous, non-mutating, and does not fetch', () => {
  const raw = hostEnvelope({ documentId: '  doc-17  ' });
  raw.data = { ...(raw.data as Record<string, unknown>), documentId: '  doc-17  ' };
  deepFreeze(raw);
  const snapshot = JSON.stringify(raw);
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const originalFetch = globalRecord.fetch;
  let fetchCalls = 0;
  globalRecord.fetch = () => { fetchCalls += 1; return Promise.reject(new Error('fetch is forbidden')); };
  try {
    const first = normalizeCitationFocusEvent(raw);
    const second = normalizeCitationFocusEvent(raw);
    assert.deepEqual(first, CANONICAL);
    assert.deepEqual(second, CANONICAL);
    assert.notEqual(first, raw);
    assert.notEqual(first?.bbox, raw.bbox);
    assert.equal(JSON.stringify(raw), snapshot);
    assert.equal(typeof (first as unknown as { then?: unknown } | null)?.then, 'undefined');
    assert.equal(fetchCalls, 0);
    const start = performance.now();
    for (let index = 0; index < 2000; index += 1) {
      assert.ok(normalizeCitationFocusEvent(raw));
    }
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 500, `citation_focus validation took ${elapsed}ms for 2000 calls`);
    assert.equal(fetchCalls, 0);
    assert.equal(JSON.stringify(raw), snapshot);
  } finally {
    globalRecord.fetch = originalFetch;
  }
});
