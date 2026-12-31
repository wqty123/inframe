import assert from 'node:assert/strict';
import test from 'node:test';
import { NewtypeRuntime, startNewtypeMcpHttpServer } from '../src/index.js';
import type { PaintOp } from '../src/index.js';

const RECT = { x: 800, y: 400, width: 520, height: 64 };

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text);
  return JSON.parse(dataLine.slice('data: '.length));
}

function mcpRequest(id: number, method: string, params: unknown = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return parseSseJson(text);
}

async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const response = await postMcp(url, mcpRequest(id, 'tools/call', { name, arguments: args }));
  assert.ok(response.result, JSON.stringify(response));
  return response.result;
}

async function paintEnvelope(url: string, id: number, paintId: string, diagram: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return callTool(url, id, 'newtype.paint', {
    op: {
      op: 'upsert', id: paintId, kind: 'diagram', content: '', rect: RECT,
      diagram, ...overrides,
    },
  });
}

async function withPaintServer(run: (runtime: NewtypeRuntime, url: string) => Promise<void>): Promise<void> {
  const runtime = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    await run(runtime, handle.url);
  } finally {
    await handle.close();
  }
}

function upsertLayer(runtime: NewtypeRuntime, id: string): Extract<PaintOp, { op: 'upsert' }> {
  const layer = runtime.overlay.get(id);
  if (layer === undefined) assert.fail('missing overlay ' + id);
  if (layer.op !== 'upsert') assert.fail('overlay ' + id + ' is not an upsert');
  return layer;
}

test('MCP still exposes exactly four primitives and its paint format enum includes ui_catalog + catalog types', async () => {
  await withPaintServer(async (_runtime, url) => {
    const listed = await postMcp(url, mcpRequest(1, 'tools/list'));
    const tools = listed.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
    assert.deepEqual(tools.map((tool) => tool.name), ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
    assert.equal(tools.length, 4);

    const enums: string[][] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { for (const item of value) walk(item); return; }
      if (value === null || typeof value !== 'object') return;
      const record = value as Record<string, unknown>;
      if (Array.isArray(record.enum) && record.enum.every((item) => typeof item === 'string')) {
        enums.push(record.enum as string[]);
      }
      for (const child of Object.values(record)) walk(child);
    };
    walk(tools.find((tool) => tool.name === 'newtype.paint')?.inputSchema);
    const uiCatalogEnums = enums.filter((values) => values.includes('ui_catalog'));
    assert.equal(uiCatalogEnums.length, 4, 'each paint operation variant accepts the catalog envelope');
    for (const values of uiCatalogEnums) {
      for (const expected of [
        'svg', 'mermaid', 'katex', 'html_fragment', 'ui_catalog', 'ui-catalog',
        'inline_mask_text', 'metric_strip', 'step_walkthrough', 'comparison_pair', 'key_value_grid', 'anchored_note',
      ]) {
        assert.ok(values.includes(expected), 'diagram format enum missing ' + expected);
      }
    }
  });
});

test('MCP paint accepts ui_catalog envelopes and direct catalog types and preserves the payload', async () => {
  await withPaintServer(async (runtime, url) => {
    const envelope = {
      type: 'inline_mask_text',
      props: { text: 'Replacement sentence', fontSize: 20, borderRadius: 0 },
      surfaceId: 'doc-surface-7',
    };
    const envelopeContent = JSON.stringify(envelope);
    const accepted = await paintEnvelope(url, 1, 'ui-envelope', {
      format: 'ui_catalog', content: envelopeContent,
    }, { content: '' });
    assert.equal(accepted.isError, undefined, JSON.stringify(accepted));
    assert.equal(accepted.structuredContent.ok, true);
    const stored = upsertLayer(runtime, 'ui-envelope');
    assert.equal(stored.kind, 'diagram');
    assert.equal(stored.diagram?.format, 'ui_catalog');
    assert.equal(stored.diagram?.content, envelopeContent);
    assert.equal(stored.content, '');

    // host.js accepts both the canonical ui_catalog spelling and the ui-catalog alias,
    // and falls back to the top-level paint content when diagram.content is absent.
    const aliasSpec = JSON.stringify({ type: 'metric_strip', props: { metrics: [{ label: 'CPU', value: '12%' }] } });
    const aliasResult = await paintEnvelope(url, 2, 'ui-alias', { format: 'ui-catalog' }, { content: aliasSpec });
    assert.equal(aliasResult.isError, undefined, JSON.stringify(aliasResult));
    const aliasStored = upsertLayer(runtime, 'ui-alias');
    assert.equal(aliasStored.diagram?.format, 'ui-catalog');
    assert.equal(aliasStored.diagram?.content, undefined);
    assert.equal(aliasStored.content, aliasSpec);

    const directFormats: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['inline_mask_text', { text: 'Direct text', fontSize: 18 }],
      ['metric_strip', { metrics: [{ label: 'CPU', value: '12%' }] }],
      ['step_walkthrough', { steps: [{ title: 'Step one' }] }],
      ['comparison_pair', { left: { title: 'Before' }, right: { title: 'After' } }],
      ['key_value_grid', { rows: [{ key: 'A', value: '1' }] }],
      ['anchored_note', { body: 'A note' }],
    ];
    let requestId = 3;
    for (const [format, props] of directFormats) {
      const content = JSON.stringify(props);
      const result = await paintEnvelope(url, requestId++, 'direct-' + format, { format, content });
      assert.equal(result.isError, undefined, format + ': ' + JSON.stringify(result));
      const storedDirect = upsertLayer(runtime, 'direct-' + format);
      assert.equal(storedDirect.diagram?.format, format);
      assert.equal(storedDirect.diagram?.content, content);
    }
  });
});

test('MCP paint rejects malformed ui_catalog envelopes and direct catalog JSON payloads', async () => {
  await withPaintServer(async (runtime, url) => {
    const invalidDiagrams: Array<[string, Record<string, unknown>]> = [
      ['bad-json', { format: 'ui_catalog', content: '{"type":' }],
      ['not-object', { format: 'ui_catalog', content: '[]' }],
      ['missing-type', { format: 'ui_catalog', content: JSON.stringify({ props: { text: 'x' } }) }],
      ['empty-type', { format: 'ui_catalog', content: JSON.stringify({ type: '   ', props: {} }) }],
      ['bad-props', { format: 'ui_catalog', content: JSON.stringify({ type: 'inline_mask_text', props: [] }) }],
      ['bad-surface', { format: 'ui_catalog', content: JSON.stringify({ type: 'inline_mask_text', props: {}, surfaceId: '' }) }],
      ['empty-content', { format: 'ui_catalog', content: '   ' }],
      ['unknown-format', { format: 'ui_catalog_v2', content: '{}' }],
      ['direct-bad-json', { format: 'inline_mask_text', content: '{bad' }],
      ['direct-not-object', { format: 'metric_strip', content: '[]' }],
      ['direct-missing-content', { format: 'inline_mask_text' }],
    ];
    let requestId = 1;
    for (const [suffix, diagram] of invalidDiagrams) {
      const id = 'invalid-' + suffix;
      const result = await paintEnvelope(url, requestId++, id, diagram, suffix === 'direct-missing-content' ? { content: '{}' } : {});
      assert.equal(result.isError, true, suffix + ' must be rejected: ' + JSON.stringify(result));
      assert.equal(runtime.overlay.get(id), undefined, suffix + ' must not reach the runtime overlay');
    }
  });
});

test('legacy diagram formats svg/mermaid/katex/html_fragment still pass MCP paint unchanged', async () => {
  await withPaintServer(async (runtime, url) => {
    const samples: ReadonlyArray<readonly [string, string]> = [
      ['svg', '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>'],
      ['mermaid', 'flowchart LR\\nA-->B'],
      ['katex', 'x^2'],
      ['html_fragment', '<b>legacy</b>'],
    ];
    let requestId = 1;
    for (const [format, content] of samples) {
      const result = await paintEnvelope(url, requestId++, 'legacy-' + format, { format, content });
      assert.equal(result.isError, undefined, format + ': ' + JSON.stringify(result));
      const stored = upsertLayer(runtime, 'legacy-' + format);
      assert.equal(stored.diagram?.format, format);
      assert.equal(stored.diagram?.content, content);
    }
  });
});
