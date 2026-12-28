import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InframeRuntime,
  TABLE_EDIT_MAX_ID_CHARS,
  TABLE_EDIT_MAX_SOURCE_CHARS,
  TABLE_EDIT_MAX_VALUE_CHARS,
  UNIVERSAL_MCP_TOOL_NAMES,
  parseTableEditEvent,
  type InframeTableEditEvent,
  type Rect,
  type UiEvent,
} from '../src/index.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 420, height: 140 };

function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    overlayId: 'tbl',
    rev: 0,
    editId: 'e1',
    cell: { row: 0, col: 0, value: 'x' },
    ...overrides,
  };
}

function editEvent(payload: Record<string, unknown>, mode: 'data' | 'flattened' = 'data'): UiEvent {
  const tsMs = typeof payload.tsMs === 'number' ? payload.tsMs : Date.now();
  const cardId = typeof payload.overlayId === 'string' ? payload.overlayId : 'tbl';
  if (mode === 'flattened') {
    return { cardId, action: 'table_edit', event: 'table_edit', ...payload, tsMs } as unknown as UiEvent;
  }
  return {
    cardId,
    action: 'table_edit',
    event: 'table_edit',
    data: { ...payload, tsMs },
    tsMs,
  } as unknown as UiEvent;
}

async function startTableRuntime(): Promise<InframeRuntime> {
  const rt = new InframeRuntime();
  await rt.start();
  rt.paint({
    op: 'upsert',
    id: 'tbl',
    rect: BOUNDS,
    kind: 'text',
    content: 'table',
    table: {
      columns: ['Name', 'Score'],
      rows: [['Ada', '95'], ['Bob', '88']],
      editable: true,
    },
  });
  return rt;
}

test('round84 parseTableEditEvent enforces complete bounded and well-formed Unicode fields', () => {
  const full = parseTableEditEvent(basePayload({
    overlayId: 'tbl',
    rev: 7,
    editId: 'edit-7',
    cell: { row: 1, col: 0, value: 'plain' },
    previousValue: 'old',
    source: 'contenteditable',
    tsMs: 1_760_000_000_000,
  }));
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.equal(full.event.overlayId, 'tbl');
    assert.equal(full.event.rev, 7);
    assert.equal(full.event.editId, 'edit-7');
    assert.deepEqual(full.event.cell, { row: 1, col: 0, value: 'plain' });
    assert.equal(full.event.previousValue, 'old');
    assert.equal(full.event.source, 'contenteditable');
    assert.equal(full.event.tsMs, 1_760_000_000_000);
  }

  // Empty string is a legal clear edit, even at the exact 4096-scalar limit.
  const empty = parseTableEditEvent(basePayload({ cell: { row: 0, col: 0, value: '' } }));
  assert.equal(empty.ok, true);
  if (empty.ok) assert.equal(empty.event.cell.value, '');
  const exact = parseTableEditEvent(basePayload({ cell: { row: 0, col: 0, value: 'x'.repeat(TABLE_EDIT_MAX_VALUE_CHARS) } }));
  assert.equal(exact.ok, true);
  const exactEmoji = parseTableEditEvent(basePayload({ cell: { row: 0, col: 0, value: '😀'.repeat(TABLE_EDIT_MAX_VALUE_CHARS) } }));
  assert.equal(exactEmoji.ok, true);
  if (exactEmoji.ok) assert.equal(Array.from(exactEmoji.event.cell.value).length, TABLE_EDIT_MAX_VALUE_CHARS);

  // C0/C1 controls are normalized for values; CRLF becomes LF and tab/newline stay.
  const normalized = parseTableEditEvent(basePayload({
    cell: { row: 0, col: 0, value: 'a\r\nb\u0000\u0085\tc' },
  }));
  assert.equal(normalized.ok, true);
  if (normalized.ok) assert.equal(normalized.event.cell.value, 'a\nb\tc');

  // IDs/source are control-free valid Unicode and bounded by scalar count.
  const maxId = '😀'.repeat(TABLE_EDIT_MAX_ID_CHARS);
  assert.equal(parseTableEditEvent(basePayload({ overlayId: maxId, editId: maxId })).ok, true);
  const maxSource = 's'.repeat(TABLE_EDIT_MAX_SOURCE_CHARS);
  assert.equal(parseTableEditEvent(basePayload({ source: maxSource })).ok, true);

  const invalidCases: Array<[Record<string, unknown>, string]> = [
    [basePayload({ overlayId: '' }), 'invalid_overlay_id'],
    [basePayload({ overlayId: 'x'.repeat(TABLE_EDIT_MAX_ID_CHARS + 1) }), 'invalid_overlay_id'],
    [basePayload({ overlayId: '😀'.repeat(TABLE_EDIT_MAX_ID_CHARS + 1) }), 'invalid_overlay_id'],
    [basePayload({ overlayId: 'a\u0085b' }), 'invalid_overlay_id'],
    [basePayload({ overlayId: 'a\u007Fb' }), 'invalid_overlay_id'],
    [basePayload({ overlayId: 'a\uD800b' }), 'invalid_overlay_id'],
    [basePayload({ overlayId: 'tbl', cardId: 'other' }), 'overlay_id_mismatch'],
    [basePayload({ overlayId: 'tbl', card_id: 'other' }), 'overlay_id_mismatch'],
    [basePayload({ editId: 'x'.repeat(TABLE_EDIT_MAX_ID_CHARS + 1) }), 'invalid_edit_id'],
    [basePayload({ editId: 'a\u0085b' }), 'invalid_edit_id'],
    [basePayload({ editId: 'a\uDC00b' }), 'invalid_edit_id'],
    [basePayload({ rev: -1 }), 'invalid_rev'],
    [basePayload({ rev: 1.5 }), 'invalid_rev'],
    [basePayload({ rev: Number.NaN }), 'invalid_rev'],
    [basePayload({ rev: Number.POSITIVE_INFINITY }), 'invalid_rev'],
    [basePayload({ rev: Number.MAX_SAFE_INTEGER + 1 }), 'invalid_rev'],
    [basePayload({ cell: { row: -1, col: 0, value: 'x' } }), 'invalid_row'],
    [basePayload({ cell: { row: Number.NaN, col: 0, value: 'x' } }), 'invalid_row'],
    [basePayload({ cell: { row: Number.POSITIVE_INFINITY, col: 0, value: 'x' } }), 'invalid_row'],
    [basePayload({ cell: { row: 1.5, col: 0, value: 'x' } }), 'invalid_row'],
    [basePayload({ cell: { row: 0, col: -1, value: 'x' } }), 'invalid_col'],
    [basePayload({ cell: { row: 0, col: Number.NaN, value: 'x' } }), 'invalid_col'],
    [basePayload({ cell: { row: 0, col: Number.MAX_SAFE_INTEGER + 1, value: 'x' } }), 'invalid_col'],
    [basePayload({ cell: { row: 0, col: 0, value: 7 } }), 'invalid_value'],
    [basePayload({ cell: { row: 0, col: 0, value: 'x'.repeat(TABLE_EDIT_MAX_VALUE_CHARS + 1) } }), 'value_too_long'],
    [basePayload({ cell: { row: 0, col: 0, value: '😀'.repeat(TABLE_EDIT_MAX_VALUE_CHARS + 1) } }), 'value_too_long'],
    [basePayload({ cell: { row: 0, col: 0, value: 'a\uD800b' } }), 'invalid_value'],
    [basePayload({ previousValue: 7 }), 'invalid_event'],
    [basePayload({ previousValue: 'a\uDC00b' }), 'invalid_event'],
    [basePayload({ source: '' }), 'invalid_event'],
    [basePayload({ source: 's'.repeat(TABLE_EDIT_MAX_SOURCE_CHARS + 1) }), 'invalid_event'],
    [basePayload({ source: 'bad\u0085source' }), 'invalid_event'],
    [basePayload({ source: 'bad\uD800source' }), 'invalid_event'],
    [basePayload({ tsMs: -1 }), 'invalid_event'],
    [basePayload({ tsMs: 1.5 }), 'invalid_event'],
    [basePayload({ tsMs: Number.NaN }), 'invalid_event'],
    [basePayload({ tsMs: Number.POSITIVE_INFINITY }), 'invalid_event'],
  ];
  for (const [payload, code] of invalidCases) {
    const parsed = parseTableEditEvent(payload);
    assert.equal(parsed.ok, false, `must reject ${JSON.stringify(payload)}`);
    if (!parsed.ok) assert.equal(parsed.code, code, `code for ${JSON.stringify(payload)}`);
  }
  assert.equal(parseTableEditEvent(null).ok, false);
  assert.equal(parseTableEditEvent([]).ok, false);
  assert.equal(parseTableEditEvent('x').ok, false);

  // previousValue is bounded/truncated by scalar count; absurd inputs fail closed.
  const oversizedPrevious = parseTableEditEvent(basePayload({
    previousValue: 'x'.repeat(TABLE_EDIT_MAX_VALUE_CHARS + 10),
  }));
  assert.equal(oversizedPrevious.ok, true);
  if (oversizedPrevious.ok) assert.equal(oversizedPrevious.event.previousValue?.length, TABLE_EDIT_MAX_VALUE_CHARS);
  assert.equal(parseTableEditEvent(basePayload({
    previousValue: 'x'.repeat(TABLE_EDIT_MAX_VALUE_CHARS * 4 + 1),
  })).ok, false);

  // Hostile getters/proxies must fail closed instead of throwing into the event loop.
  const hostile = {
    get overlayId(): string {
      throw new Error('hostile getter');
    },
    rev: 0,
    editId: 'e',
    cell: { row: 0, col: 0, value: 'x' },
  };
  const hostileResult = parseTableEditEvent(hostile);
  assert.equal(hostileResult.ok, false);
  if (!hostileResult.ok) assert.equal(hostileResult.code, 'invalid_event');
});

test('round84 runtime consumes table_edit with dedupe, stale-rev protection, mirror and empty-clear', async () => {
  const rt = await startTableRuntime();
  const callbacks: InframeTableEditEvent[] = [];
  const unsubscribe = rt.onTableEdit((event) => callbacks.push(event));
  try {
    assert.equal(rt.tableEditRevision('tbl'), 0);
    assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
      'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
    ]);

    const first = {
      overlayId: 'tbl',
      rev: 0,
      editId: 'e1',
      cell: { row: 1, col: 1, value: '42' },
      previousValue: '88',
      source: 'contenteditable',
    };
    rt.ingestUiEvents([editEvent(first, 'flattened')]);
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0]!.nextRev, 1);
    assert.deepEqual(callbacks[0]!.cell, { row: 1, col: 1, value: '42' });
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['Ada', '95'], ['Bob', '42']]);
    assert.equal(rt.tableEditRevision('tbl'), 1);

    // Exact duplicate is a quiet no-op; a reused editId with different data is
    // an idempotency conflict and is also ignored without mutating the table.
    rt.ingestUiEvents([editEvent(first, 'flattened')]);
    rt.ingestUiEvents([editEvent({ ...first, cell: { row: 0, col: 0, value: 'CONFLICT' } }, 'flattened')]);
    assert.equal(callbacks.length, 1);
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['Ada', '95'], ['Bob', '42']]);

    // Out-of-order revs (lower and higher) are ignored and never roll back state.
    rt.ingestUiEvents([editEvent({
      overlayId: 'tbl', rev: 0, editId: 'stale-low', cell: { row: 0, col: 0, value: 'STALE' },
    }, 'flattened')]);
    rt.ingestUiEvents([editEvent({
      overlayId: 'tbl', rev: 2, editId: 'future-high', cell: { row: 0, col: 0, value: 'FUTURE' },
    }, 'flattened')]);
    assert.equal(callbacks.length, 1);
    assert.equal(rt.tableEditRevision('tbl'), 1);
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['Ada', '95'], ['Bob', '42']]);

    // Empty string is accepted as an explicit clear edit and still advances rev.
    rt.ingestUiEvents([editEvent({
      overlayId: 'tbl', rev: 1, editId: 'clear-1',
      cell: { row: 0, col: 0, value: '' }, source: 'paste',
    }, 'flattened')]);
    assert.equal(callbacks.length, 2);
    assert.equal(callbacks[1]!.cell.value, '');
    assert.equal(callbacks[1]!.nextRev, 2);
    assert.equal(callbacks[1]!.source, 'paste');
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['', '95'], ['Bob', '42']]);
    assert.equal(rt.tableEditRevision('tbl'), 2);

    // Exact data mirror is accepted; mirror conflicts/extra keys/non-object data are rejected.
    const mirrorEvent = {
      cardId: 'tbl',
      action: 'table_edit',
      event: 'table_edit',
      overlayId: 'tbl',
      rev: 2,
      editId: 'mirror-1',
      cell: { row: 1, col: 0, value: 'Bobby' },
      previousValue: 'Bob',
      source: 'contenteditable',
      tsMs: 1_760_000_000_000,
      data: {
        overlayId: 'tbl',
        cardId: 'tbl',
        rev: 2,
        editId: 'mirror-1',
        cell: { row: 1, col: 0, value: 'Bobby' },
        previousValue: 'Bob',
        source: 'contenteditable',
        tsMs: 1_760_000_000_000,
      },
    };
    rt.ingestUiEvents([mirrorEvent as unknown as UiEvent]);
    assert.equal(callbacks.length, 3);
    assert.equal(callbacks[2]!.nextRev, 3);
    assert.equal(callbacks[2]!.previousValue, 'Bob');
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['', '95'], ['Bobby', '42']]);

    const malformedMirrors: UiEvent[] = [
      { ...mirrorEvent, rev: 3, editId: 'm-prev', previousValue: 'TOP', data: { ...mirrorEvent.data, overlayId: 'tbl', rev: 3, editId: 'm-prev', previousValue: 'DIFF' } } as unknown as UiEvent,
      { ...mirrorEvent, rev: 3, editId: 'm-source', source: 'top-source', data: { ...mirrorEvent.data, overlayId: 'tbl', rev: 3, editId: 'm-source', source: 'data-source' } } as unknown as UiEvent,
      { ...mirrorEvent, rev: 3, editId: 'm-ts', tsMs: 100, data: { ...mirrorEvent.data, overlayId: 'tbl', rev: 3, editId: 'm-ts', tsMs: 200 } } as unknown as UiEvent,
      { ...mirrorEvent, rev: 3, editId: 'm-card', cardId: 'tbl', data: { ...mirrorEvent.data, overlayId: 'tbl', rev: 3, editId: 'm-card', cardId: 'other' } } as unknown as UiEvent,
      { ...mirrorEvent, rev: 3, editId: 'm-extra', data: { ...mirrorEvent.data, overlayId: 'tbl', rev: 3, editId: 'm-extra', unexpected: true } } as unknown as UiEvent,
      { ...mirrorEvent, rev: 3, editId: 'm-array', data: [] } as unknown as UiEvent,
      { ...mirrorEvent, rev: 3, editId: 'm-null', data: null } as unknown as UiEvent,
      { cardId: 'tbl', action: 'table_edit', event: 'table_edit', rev: 3, editId: 'm-no-overlay', cell: { row: 0, col: 0, value: 'X' }, tsMs: Date.now() } as unknown as UiEvent,
      { cardId: 'tbl', action: 'table_edit', event: 'table_edit', overlayId: 'tbl', rev: 3, editId: 'm-bad-unicode', cell: { row: 0, col: 0, value: 'a\uD800b' }, tsMs: Date.now() } as unknown as UiEvent,
      { cardId: 'tbl', action: 'table_edit', event: 'table_edit', overlayId: 'tbl', rev: 3, editId: 'm-too-long', cell: { row: 0, col: 0, value: 'x'.repeat(TABLE_EDIT_MAX_VALUE_CHARS + 1) }, tsMs: Date.now() } as unknown as UiEvent,
    ];
    for (const bad of malformedMirrors) rt.ingestUiEvents([bad]);
    assert.equal(callbacks.length, 3);
    assert.equal(rt.tableEditRevision('tbl'), 3);
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['', '95'], ['Bobby', '42']]);

    // A throw-prone table_edit event must not abort subsequent events in the same batch.
    const throwingEvent = {
      cardId: 'tbl',
      action: 'table_edit',
      event: 'table_edit',
      rev: 3,
      editId: 'throwing',
      cell: { row: 0, col: 0, value: 'X' },
      get data(): unknown {
        throw new Error('hostile data getter');
      },
    } as unknown as UiEvent;
    const goodAfterThrow = editEvent({
      overlayId: 'tbl', rev: 3, editId: 'after-throw', cell: { row: 0, col: 1, value: '99' },
    }, 'flattened');
    rt.ingestUiEvents([throwingEvent, goodAfterThrow]);
    assert.equal(callbacks.length, 4);
    assert.equal(callbacks[3]!.editId, 'after-throw');
    assert.equal(callbacks[3]!.nextRev, 4);
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['', '99'], ['Bobby', '42']]);
    assert.equal(rt.tableEditRevision('tbl'), 4);

    // Unsubscribing stops callbacks while accepted edits still update the table.
    unsubscribe();
    rt.ingestUiEvents([editEvent({
      overlayId: 'tbl', rev: 4, editId: 'after-unsubscribe', cell: { row: 1, col: 1, value: '' },
    }, 'flattened')]);
    assert.equal(callbacks.length, 4);
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['', '99'], ['Bobby', '']]);
  } finally {
    unsubscribe();
    await rt.stop();
  }
});
