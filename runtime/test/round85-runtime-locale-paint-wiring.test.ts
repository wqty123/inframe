import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {
  InframeRuntime,
  TransformInterlayerSession,
  UNIVERSAL_MCP_TOOL_NAMES,
  WindowsLayer1IpcClient,
  type PaintOp,
  type Rect,
  type SpatialPaintSemantics,
} from '../src/index.js';
import {
  Layer1RuntimeConnector,
  normalizePaintLocaleMetadata,
  normalizePaintLocaleTag,
} from '../src/layer1-client.js';
import type { Layer1Rpc } from '../src/native-layer1.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 300, height: 120 };
type SemanticPaintOp = PaintOp & { semantics?: SpatialPaintSemantics };

function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null;
  let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) {
      getPeer()?.push(chunk);
      callback();
    },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first;
  secondPeer = second;
  return [first, second];
}

test('round85 paint locale tag/metadata normalization is canonical and fail-open', () => {
  const cases: Array<[unknown, string | undefined]> = [
    ['en', 'en-US'],
    ['en-US', 'en-US'],
    ['en_gb', 'en-US'],
    ['ja', 'ja-JP'],
    ['ja-jp', 'ja-JP'],
    ['JA_JP', 'ja-JP'],
    ['zh', 'zh-CN'],
    ['zh-cn', 'zh-CN'],
    ['zh_Hans_CN', 'zh-CN'],
    ['zh-SG', 'zh-CN'],
    ['zh-TW', 'zh-TW'],
    ['zh-Hant-TW', 'zh-TW'],
    ['zh-HK', 'zh-TW'],
    ['zh-MO', 'zh-TW'],
    ['zh-Hant', 'zh-TW'],
    ['de-DE', undefined],
    ['fr-FR', undefined],
    ['', undefined],
    ['   ', undefined],
    ['not a locale', undefined],
    ['x'.repeat(100), undefined],
    [undefined, undefined],
    [null, undefined],
    [42, undefined],
    [{ toString: () => 'ja-JP' }, undefined],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizePaintLocaleTag(input), expected, `tag ${String(input)}`);
  }

  const semantics = {
    role: 'hint' as const,
    parameters: { targetLocale: 'ja', remapLocale: 'ja_jp', complexity: 0.5, phase: 'streaming' },
  };
  const variants: PaintOp[] = [
    { op: 'upsert', id: 'p', rect: BOUNDS, kind: 'text', content: 'x', semantics },
    { op: 'begin', streamId: 's1', rect: BOUNDS, kind: 'text', content: 'x', semantics },
    { op: 'delta', streamId: 's2', semantics },
    { op: 'ready', streamId: 's3', content: 'x', semantics },
  ];
  for (const op of variants) {
    const normalized = normalizePaintLocaleMetadata(op) as SemanticPaintOp;
    assert.notEqual(normalized, op, `${op.op} locale metadata is normalized`);
    assert.equal(normalized.semantics?.role, 'hint');
    assert.equal(normalized.semantics?.parameters?.targetLocale, 'ja-JP');
    assert.equal(normalized.semantics?.parameters?.remapLocale, 'ja-JP');
    assert.equal(normalized.semantics?.parameters?.complexity, 0.5);
    assert.equal(normalized.semantics?.parameters?.phase, 'streaming');
    // Original transform op metadata is never mutated.
    assert.equal((op as { semantics?: typeof semantics }).semantics?.parameters?.targetLocale, 'ja');
    assert.equal((op as { semantics?: typeof semantics }).semantics?.parameters?.remapLocale, 'ja_jp');
  }

  // Default/no-translation paints keep exact object identity and omit locale keys.
  const plain: PaintOp = { op: 'upsert', id: 'plain', rect: BOUNDS, kind: 'text', content: 'x' };
  assert.equal(normalizePaintLocaleMetadata(plain), plain);
  const noLocale: PaintOp = {
    op: 'upsert', id: 'no-locale', rect: BOUNDS, kind: 'text', content: 'x',
    semantics: { role: 'hint', parameters: { complexity: 0.2, phase: 'ready' } },
  };
  assert.equal(normalizePaintLocaleMetadata(noLocale), noLocale);
  assert.equal(JSON.stringify(normalizePaintLocaleMetadata(noLocale)).includes('targetLocale'), false);
  assert.equal(JSON.stringify(normalizePaintLocaleMetadata(noLocale)).includes('remapLocale'), false);

  // Invalid/empty/non-string values are removed fail-open; other params survive.
  const invalid: PaintOp = {
    op: 'upsert', id: 'invalid', rect: BOUNDS, kind: 'text', content: 'x',
    semantics: {
      role: 'hint',
      parameters: { targetLocale: '', remapLocale: 'not a locale', complexity: 0.5 },
    },
  };
  const cleaned = normalizePaintLocaleMetadata(invalid) as SemanticPaintOp;
  assert.equal(cleaned.semantics?.role, 'hint');
  assert.equal(cleaned.semantics?.parameters?.complexity, 0.5);
  assert.equal('targetLocale' in (cleaned.semantics?.parameters ?? {}), false);
  assert.equal('remapLocale' in (cleaned.semantics?.parameters ?? {}), false);
  assert.equal(JSON.stringify(cleaned).includes('targetLocale'), false);
  assert.equal(JSON.stringify(cleaned).includes('remapLocale'), false);

  // Invalid targetLocale falls through to a valid remapLocale; only locale keys
  // means semantics.parameters itself is omitted.
  const fallback: PaintOp = {
    op: 'upsert', id: 'fallback', rect: BOUNDS, kind: 'text', content: 'x',
    semantics: { role: 'hint', parameters: { targetLocale: 'xx-YY', remapLocale: 'ja' } },
  };
  const fallbackNormalized = normalizePaintLocaleMetadata(fallback) as SemanticPaintOp;
  assert.equal(fallbackNormalized.semantics?.parameters?.targetLocale, undefined);
  assert.equal(fallbackNormalized.semantics?.parameters?.remapLocale, 'ja-JP');
  const onlyInvalid: PaintOp = {
    op: 'upsert', id: 'only-invalid', rect: BOUNDS, kind: 'text', content: 'x',
    semantics: { role: 'hint', parameters: { targetLocale: '', remapLocale: 'bad locale' } },
  };
  const onlyInvalidNormalized = normalizePaintLocaleMetadata(onlyInvalid) as SemanticPaintOp;
  assert.equal(onlyInvalidNormalized.semantics?.role, 'hint');
  assert.equal('parameters' in (onlyInvalidNormalized.semantics ?? {}), false);

  // Hostile getter/proxy input must not throw out of the paint path.
  const hostile = {
    op: 'upsert', id: 'hostile', rect: BOUNDS, kind: 'text', content: 'x',
    get semantics(): never {
      throw new Error('hostile semantics getter');
    },
  } as unknown as PaintOp;
  assert.equal(normalizePaintLocaleMetadata(hostile), hostile);
});

test('round85 transform sessions deliver canonical EN/JA/ZH targetLocale/remapLocale on paint RPC', async () => {
  const painted: PaintOp[] = [];
  const rpc = {
    paint: async (op: PaintOp) => {
      painted.push(op);
    },
  } as unknown as Layer1Rpc;
  const runtime = new InframeRuntime();
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, rpc);
  try {
    assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
      'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
    ]);

    const sessions = [
      { remap: 'ja-jp', target: 'ja-JP' },
      { remap: 'zh-cn', target: 'zh-CN' },
      { remap: 'zh-Hant-TW', target: 'zh-TW' },
      { remap: 'en', target: 'en-US' },
    ] as const;
    for (const { remap, target } of sessions) {
      const session = new TransformInterlayerSession({
        target: { elementId: `round85-${target}`, bounds: BOUNDS, sourceHwnd: 85 },
        remapLocale: remap,
      });
      const begin = session.enter()[0]!;
      if (begin.op !== 'begin') throw new Error('expected begin');
      // Transform session keeps its existing EN/JA/ZH key contract; RPC metadata is canonical.
      assert.equal(begin.semantics?.parameters?.targetLocale, target === 'en-US' ? 'en' : target === 'ja-JP' ? 'ja' : target);
      await connector.paint(begin);
      const sentBegin = painted.at(-1)! as SemanticPaintOp;
      assert.equal(sentBegin.op, 'begin');
      assert.equal(sentBegin.semantics?.parameters?.targetLocale, target);
      assert.equal(sentBegin.semantics?.parameters?.remapLocale, target);
      assert.equal(sentBegin.semantics?.parameters?.phase, 'skeleton');

      const deltas = session.pushChunk('こんにちは');
      for (const delta of deltas) {
        await connector.paint(delta);
        const sentDelta = painted.at(-1)! as SemanticPaintOp;
        assert.equal(sentDelta.op, 'delta');
        assert.equal(sentDelta.semantics?.parameters?.targetLocale, target);
        assert.equal(sentDelta.semantics?.parameters?.remapLocale, target);
      }
      const ready = session.ready()[0]!;
      await connector.paint(ready);
      const sentReady = painted.at(-1)! as SemanticPaintOp;
      assert.equal(sentReady.op, 'ready');
      assert.equal(sentReady.semantics?.parameters?.targetLocale, target);
      assert.equal(sentReady.semantics?.parameters?.remapLocale, target);
    }

    // No translation/default session: no locale keys reach the RPC payload.
    const defaultSession = new TransformInterlayerSession({
      target: { elementId: 'round85-default', bounds: BOUNDS, sourceHwnd: 85 },
    });
    const defaultBegin = defaultSession.enter()[0]!;
    await connector.paint(defaultBegin);
    const sentDefault = painted.at(-1)! as SemanticPaintOp;
    assert.equal(sentDefault.op, 'begin');
    assert.equal('targetLocale' in (sentDefault.semantics?.parameters ?? {}), false);
    assert.equal('remapLocale' in (sentDefault.semantics?.parameters ?? {}), false);
    assert.equal(JSON.stringify(sentDefault).includes('targetLocale'), false);
    assert.equal(JSON.stringify(sentDefault).includes('remapLocale'), false);

    // Invalid/empty locale metadata fails open without throwing into the connector.
    const malformed: PaintOp = {
      op: 'upsert', id: 'round85-malformed', rect: BOUNDS, kind: 'text', content: 'x',
      semantics: {
        role: 'hint',
        parameters: { targetLocale: '', remapLocale: 'not a locale', complexity: 0.5 },
      },
    };
    await connector.paint(malformed);
    const sentMalformed = painted.at(-1)! as SemanticPaintOp;
    assert.equal(sentMalformed.semantics?.parameters?.complexity, 0.5);
    assert.equal('targetLocale' in (sentMalformed.semantics?.parameters ?? {}), false);
    assert.equal('remapLocale' in (sentMalformed.semantics?.parameters ?? {}), false);

    // A valid remapLocale survives an invalid targetLocale fail-open.
    const remapOnly: PaintOp = {
      op: 'upsert', id: 'round85-remap-only', rect: BOUNDS, kind: 'text', content: 'x',
      semantics: { role: 'hint', parameters: { targetLocale: 'xx-YY', remapLocale: 'zh-Hant-TW' } },
    };
    await connector.paint(remapOnly);
    const sentRemapOnly = painted.at(-1)! as SemanticPaintOp;
    assert.equal(sentRemapOnly.semantics?.parameters?.targetLocale, undefined);
    assert.equal(sentRemapOnly.semantics?.parameters?.remapLocale, 'zh-TW');
  } finally {
    await runtime.stop();
  }
});
test('round85 WindowsLayer1IpcClient.paint wire payload carries canonical locale and omits default', async () => {
  const [clientSide, serverSide] = duplexPair();
  const requests: Array<{ id: number; method: string; params: SemanticPaintOp }> = [];
  let buffer = '';
  serverSide.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const request = JSON.parse(buffer.slice(0, newline)) as { id: number; method: string; params: SemanticPaintOp };
      buffer = buffer.slice(newline + 1);
      requests.push(request);
      serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }) + '\n');
    }
  });
  const client = new WindowsLayer1IpcClient({ connectTransport: () => clientSide, timeoutMs: 1_000 });
  try {
    await client.paint({
      op: 'upsert', id: 'wire-ja', rect: BOUNDS, kind: 'text', content: 'x',
      semantics: { role: 'hint', parameters: { targetLocale: 'ja', remapLocale: 'ja_jp', complexity: 0.5 } },
    });
    await client.paint({
      op: 'upsert', id: 'wire-plain', rect: BOUNDS, kind: 'text', content: 'x',
    });
    await client.paint({
      op: 'begin', streamId: 'wire-zh', rect: BOUNDS, kind: 'text', content: 'x',
      semantics: { role: 'hint', parameters: { targetLocale: 'zh-Hant-TW', remapLocale: '' } },
    });
    assert.equal(requests.length, 3);
    assert.equal(requests[0]!.method, 'layer1.paint');
    const jaParams = requests[0]!.params.semantics?.parameters;
    assert.equal(jaParams?.targetLocale, 'ja-JP');
    assert.equal(jaParams?.remapLocale, 'ja-JP');
    assert.equal(jaParams?.complexity, 0.5);
    assert.equal(requests[1]!.params.semantics, undefined);
    assert.equal(JSON.stringify(requests[1]!.params).includes('targetLocale'), false);
    assert.equal(JSON.stringify(requests[1]!.params).includes('remapLocale'), false);
    const zhParams = requests[2]!.params.semantics?.parameters;
    assert.equal(zhParams?.targetLocale, 'zh-TW');
    assert.equal('remapLocale' in (zhParams ?? {}), false);
  } finally {
    client.close();
  }
});
