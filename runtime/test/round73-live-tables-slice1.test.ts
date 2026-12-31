import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NewtypeRuntime,
  SemanticPipeBuffer,
  TABLE_EDIT_MAX_VALUE_CHARS,
  UNIVERSAL_MCP_TOOL_NAMES,
  escapeTableEditTextForHtml,
  normalizeTableEditValue,
  parseTableEditEvent,
  type NewtypeTableEditEvent,
  type Rect,
  type SemanticPipePayload,
  type UiEvent,
} from '../src/index.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 420, height: 140 };

function tablePayload(pipeId = 'pdf-table-1', sourceHwnd = 101): SemanticPipePayload {
  return {
    pipeId,
    sourceHwnd,
    sourceBounds: BOUNDS,
    schemaKind: 'table',
    data: {
      columns: ['Item', 'Qty'],
      rows: [['Apple', '2'], ['Banana', '3']],
    },
    provenance: { source: 'pdf', page: 1 },
    qpcTick: 7,
  };
}

function editEvent(payload: Record<string, unknown>, mode: 'data' | 'flattened' = 'data'): UiEvent {
  const tsMs = Date.now();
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
  } as UiEvent;
}

async function startTableRuntime(editable = true): Promise<NewtypeRuntime> {
  const rt = new NewtypeRuntime();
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
      editable,
    },
  });
  return rt;
}

test('round73 semantic pipe is production-wired and projects a structured table through newtype.paint', async () => {
  const rt = new NewtypeRuntime();
  await rt.start();
  try {
    assert.equal(rt.semanticPipe instanceof SemanticPipeBuffer, true);
    assert.equal(Object.hasOwn(rt, 'semanticPipe'), true);
    const stored = rt.semanticPipe.write(tablePayload());
    assert.equal(stored.pipeId, 'pdf-table-1');

    const patch = rt.paintSemanticPipe('pdf-table-1');
    assert.ok(patch);
    assert.equal(patch.id, 'semantic-pipe:pdf-table-1');
    assert.deepEqual(patch.table, {
      columns: ['Item', 'Qty'],
      rows: [['Apple', '2'], ['Banana', '3']],
    });
    assert.equal(patch.semantics?.role, 'annotation');
    const overlay = rt.overlay.get(patch.id);
    assert.ok(overlay?.table);
    assert.deepEqual(overlay.table.columns, ['Item', 'Qty']);
    assert.deepEqual(overlay.table.rows, [['Apple', '2'], ['Banana', '3']]);
    assert.equal(overlay.semantics?.parameters?.pipeId, 'pdf-table-1');
    assert.equal(overlay.semantics?.parameters?.schemaKind, 'table');
    const structured = JSON.parse(String(overlay.semantics?.parameters?.structuredJson)) as SemanticPipePayload;
    assert.equal(structured.pipeId, 'pdf-table-1');
    assert.equal(structured.schemaKind, 'table');
    assert.deepEqual(structured.data, {
      columns: ['Item', 'Qty'],
      rows: [['Apple', '2'], ['Banana', '3']],
    });
    assert.equal(rt.paintSemanticPipe('missing-pipe'), undefined);

    // Window close evicts only that hwnd's production-owned pipe payloads.
    rt.semanticPipe.write(tablePayload('pdf-table-2', 202));
    rt.semanticPipe.write(tablePayload('pdf-table-3', 303));
    rt.ingestExternalWindowActivity([{ hwnd: 202, reason: 'window_closed', tsMs: Date.now() }]);
    assert.equal(rt.semanticPipe.has('pdf-table-2'), false);
    assert.equal(rt.semanticPipe.has('pdf-table-1'), true);
    assert.equal(rt.semanticPipe.has('pdf-table-3'), true);

    // stop() clears per-session semantic pipe state.
    await rt.stop();
    assert.equal(rt.semanticPipe.size, 0);
    assert.deepEqual(rt.semanticPipe.snapshot().dropBindings, []);
    assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
      'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
    ]);
  } finally {
    if (rt.getState() !== 'STOPPED') await rt.stop();
  }
});

test('round73 table_edit callback is revision-safe, idempotent, bounds-checked and XSS-safe', async () => {
  const rt = await startTableRuntime();
  const callbacks: NewtypeTableEditEvent[] = [];
  const unsubscribe = rt.onTableEdit((event) => callbacks.push(event));
  try {
    assert.equal(rt.tableEditRevision('tbl'), 0);
    const first = {
      overlayId: 'tbl',
      rev: 0,
      editId: 'edit-1',
      cell: { row: 1, col: 1, value: '42' },
      previousValue: '88',
      source: 'contenteditable',
    };
    rt.ingestUiEvents([editEvent(first)]);
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0]!.overlayId, 'tbl');
    assert.equal(callbacks[0]!.rev, 0);
    assert.equal(callbacks[0]!.nextRev, 1);
    assert.equal(callbacks[0]!.editId, 'edit-1');
    assert.deepEqual(callbacks[0]!.cell, { row: 1, col: 1, value: '42' });
    assert.equal(callbacks[0]!.previousValue, '88');
    assert.equal(callbacks[0]!.escapedValue, '42');
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['Ada', '95'], ['Bob', '42']]);
    assert.equal(rt.tableEditRevision('tbl'), 1);
    assert.equal(rt.overlay.get('tbl')?.semantics?.parameters?.tableRev, 1);

    // Exact retry is a quiet duplicate; stale rev and reused editId are conflicts.
    rt.ingestUiEvents([editEvent(first)]);
    assert.equal(callbacks.length, 1);
    rt.ingestUiEvents([editEvent({ ...first, editId: 'stale-rev', rev: 0 })]);
    assert.equal(callbacks.length, 1);
    rt.ingestUiEvents([editEvent({ ...first, rev: 1, cell: { row: 0, col: 0, value: 'X' } })]);
    assert.equal(callbacks.length, 1);
    assert.equal(rt.overlay.get('tbl')?.table?.rows[0]?.[0], 'Ada');

    // Invalid coordinates/types, out-of-bounds cells, missing/oversized values and mismatched ids.
    const invalidPayloads: Array<Record<string, unknown>> = [
      { overlayId: 'tbl', rev: 1, editId: 'bad-row-neg', cell: { row: -1, col: 0, value: 'X' } },
      { overlayId: 'tbl', rev: 1, editId: 'bad-row-frac', cell: { row: 1.5, col: 0, value: 'X' } },
      { overlayId: 'tbl', rev: 1, editId: 'bad-col-neg', cell: { row: 0, col: -1, value: 'X' } },
      { overlayId: 'tbl', rev: 1, editId: 'bad-col-str', cell: { row: 0, col: '1', value: 'X' } },
      { overlayId: 'tbl', rev: 1, editId: 'out-row', cell: { row: 2, col: 0, value: 'X' } },
      { overlayId: 'tbl', rev: 1, editId: 'out-col', cell: { row: 0, col: 2, value: 'X' } },
      { overlayId: 'tbl', rev: 1, editId: 'bad-value', cell: { row: 0, col: 0, value: { html: 'x' } } },
      { overlayId: 'tbl', rev: 1, editId: 'too-long', cell: { row: 0, col: 0, value: 'x'.repeat(TABLE_EDIT_MAX_VALUE_CHARS + 1) } },
      { overlayId: 'tbl', rev: -1, editId: 'bad-rev', cell: { row: 0, col: 0, value: 'X' } },
      { overlayId: 'tbl', rev: 1, cell: { row: 0, col: 0, value: 'X' } },
      { overlayId: 'unknown', rev: 0, editId: 'unknown', cell: { row: 0, col: 0, value: 'X' } },
    ];
    for (const payload of invalidPayloads) rt.ingestUiEvents([editEvent(payload)]);
    assert.equal(callbacks.length, 1);
    assert.equal(rt.tableEditRevision('tbl'), 1);
    assert.deepEqual(rt.overlay.get('tbl')?.table?.rows, [['Ada', '95'], ['Bob', '42']]);

    // Conflicting flattened/data mirrors are rejected instead of one silently winning.
    rt.ingestUiEvents([{
      cardId: 'tbl',
      action: 'table_edit',
      event: 'table_edit',
      overlayId: 'tbl',
      rev: 1,
      editId: 'mirror-conflict',
      cell: { row: 0, col: 0, value: 'TOP' },
      data: { overlayId: 'tbl', rev: 1, editId: 'mirror-conflict', cell: { row: 0, col: 0, value: 'DATA' } },
      tsMs: Date.now(),
    } as unknown as UiEvent]);
    assert.equal(callbacks.length, 1);
    assert.equal(rt.overlay.get('tbl')?.table?.rows[0]?.[0], 'Ada');

    // Flattened top-level wire shape: XSS-looking text stays plain text, escaped only in projection.
    const xss = '<img src=x onerror=alert(1)>';
    rt.ingestUiEvents([editEvent({
      overlayId: 'tbl',
      rev: 1,
      editId: 'edit-2',
      cell: { row: 0, col: 0, value: xss },
    }, 'flattened')]);
    assert.equal(callbacks.length, 2);
    assert.equal(callbacks[1]!.cell.value, xss);
    assert.equal(callbacks[1]!.escapedValue, '&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(callbacks[1]!.nextRev, 2);
    assert.equal(rt.overlay.get('tbl')?.table?.rows[0]?.[0], xss);
    assert.equal(rt.tableEditRevision('tbl'), 2);
    assert.equal(escapeTableEditTextForHtml('<script>alert("x")</script>&\''), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;');
    assert.equal(normalizeTableEditValue('a\r\nb\u0000\tc'), 'a\nb\tc');

    // A newer table paint advances revision, so the previously rendered rev is stale.
    rt.paint({
      op: 'upsert', id: 'tbl', rect: BOUNDS, kind: 'text', content: 'table',
      table: { columns: ['Name', 'Score'], rows: [['Ada', '95'], ['Bob', '88']], editable: true },
    });
    assert.equal(rt.tableEditRevision('tbl'), 3);
    rt.ingestUiEvents([editEvent({ overlayId: 'tbl', rev: 2, editId: 'stale-after-repaint', cell: { row: 0, col: 0, value: 'Z' } })]);
    assert.equal(callbacks.length, 2);
    rt.ingestUiEvents([editEvent({ overlayId: 'tbl', rev: 3, editId: 'edit-3', cell: { row: 1, col: 0, value: 'Bobby' } })]);
    assert.equal(callbacks.length, 3);
    assert.equal(callbacks[2]!.nextRev, 4);

    // A non-editable table rejects edits.
    rt.paint({
      op: 'upsert', id: 'locked', rect: BOUNDS, kind: 'text', content: 'locked',
      table: { columns: ['A'], rows: [['1']], editable: false },
    });
    rt.ingestUiEvents([editEvent({ overlayId: 'locked', rev: 0, editId: 'locked-1', cell: { row: 0, col: 0, value: '2' } })]);
    assert.equal(callbacks.length, 3);
    assert.equal(rt.overlay.get('locked')?.table?.rows[0]?.[0], '1');

    // Unsubscribe stops callbacks but accepted edits still update the table.
    unsubscribe();
    rt.ingestUiEvents([editEvent({ overlayId: 'tbl', rev: 4, editId: 'edit-4', cell: { row: 0, col: 0, value: 'after-off' } })]);
    assert.equal(callbacks.length, 3);
    assert.equal(rt.overlay.get('tbl')?.table?.rows[0]?.[0], 'after-off');
    assert.equal(rt.tableEditRevision('tbl'), 5);
  } finally {
    unsubscribe();
    await rt.stop();
  }
});

test('round73 parseTableEditEvent validates payload fields and normalizes text', () => {
  const valid = parseTableEditEvent({
    overlayId: 'tbl', rev: 0, editId: 'e1', cell: { row: 0, col: 0, value: 'x' },
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.event.source, 'contenteditable');
    assert.deepEqual(valid.event.cell, { row: 0, col: 0, value: 'x' });
  }
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ overlayId: 'tbl', rev: 0, editId: 'e', cell: { row: -1, col: 0, value: 'x' } }, 'invalid_row'],
    [{ overlayId: 'tbl', rev: 0, editId: 'e', cell: { row: 0, col: -1, value: 'x' } }, 'invalid_col'],
    [{ overlayId: 'tbl', rev: 0, editId: '', cell: { row: 0, col: 0, value: 'x' } }, 'missing_edit_id'],
    [{ overlayId: 'tbl', rev: 1.5, editId: 'e', cell: { row: 0, col: 0, value: 'x' } }, 'invalid_rev'],
    [{ overlayId: 'tbl', cardId: 'other', rev: 0, editId: 'e', cell: { row: 0, col: 0, value: 'x' } }, 'overlay_id_mismatch'],
    [{ overlayId: 'tbl', rev: 0, editId: 'e', cell: { row: 0, col: 0, value: 7 } }, 'invalid_value'],
  ];
  for (const [payload, code] of cases) {
    const parsed = parseTableEditEvent(payload);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.equal(parsed.code, code);
  }
  const normalized = parseTableEditEvent({
    overlayId: 'tbl', rev: 0, editId: 'e2', cell: { row: 0, col: 0, value: 'a\r\nb\u0000\tc' },
  });
  assert.equal(normalized.ok, true);
  if (normalized.ok) assert.equal(normalized.event.cell.value, 'a\nb\tc');
});
