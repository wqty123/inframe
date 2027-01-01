import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import {
  DocumentVectorsClient,
  DocumentVectorsClientError,
  LAYER1_DOCUMENT_VECTORS_METHOD,
  Layer1RpcError,
  PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS,
  WindowsLayer1IpcClient,
  createDocumentVectorsClient,
  normalizePdfVectorPage,
  type DocumentVectorsRequest,
  type PdfRect,
  type PdfVectorPageSource,
  type PdfVectorPathObject,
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

test('#374 documentVectors client: RPC JSON feeds PdfVectorStreamAdapter with budget passthrough and unresolved preserved', async () => {
  const source = page({
    objects: [
      pathObject(0),
      { kind: 'image', objectIndex: 1, bounds: PATH_BOX },
      { kind: 'unsupported', objectIndex: 2, bounds: PATH_BOX, sourceKind: 'shading', reason: 'shading needs raster fallback' },
    ],
  });
  const calls: DocumentVectorsRequest[] = [];
  const rpc = {
    async documentVectors(params: DocumentVectorsRequest): Promise<unknown> {
      calls.push(params);
      return source;
    },
  };
  const client = createDocumentVectorsClient(rpc);
  assert.ok(client instanceof DocumentVectorsClient);
  const request: DocumentVectorsRequest = {
    path: 'C:/papers/paper.pdf', pageIndex: 0, maxObjects: 12, maxSegments: 128, maxTextChars: 2048,
  };
  const result = await client.fetchPage(request);
  assert.deepEqual(calls, [request]);
  assert.deepEqual(result.request, request);
  assert.deepEqual(result.effectiveLimits, { maxObjects: 12, maxSegments: 128, maxTextChars: 2048 });
  assert.equal(result.source, source);
  assert.equal(result.stream.pageIndex, 0);
  assert.equal(result.stream.pageCount, 3);
  assert.equal(result.stream.rotation, 0);
  assert.equal(result.stream.pageWidthPt, 200);
  assert.equal(result.stream.pageHeightPt, 100);
  assert.equal(result.stream.completeness, 'partial');
  assert.equal(result.stream.commands.length, 1);
  const command = result.stream.commands[0];
  if (command === undefined || command.kind !== 'path') assert.fail('missing normalized path command');
  assert.deepEqual(command.bounds, { x: 0.1, y: 0.5, w: 0.3, h: 0.4 });
  assert.deepEqual(result.stream.unresolved.map((item) => [item.objectIndex, item.kind]), [[1, 'image'], [2, 'unsupported']]);
  assert.deepEqual(result.stream.unresolved[0]?.bounds, { x: 0.1, y: 0.5, w: 0.3, h: 0.4 });
  assert.equal(result.stream.unresolved[1]?.sourceKind, 'shading');
  assert.equal(result.stream.unresolved[1]?.reason, 'shading needs raster fallback');

  const streamAgain = await client.fetchPageStream(request);
  assert.deepEqual(streamAgain, result.stream);
});

test('#374 documentVectors client: omitted budgets stay omitted from RPC and default caps are still enforced', async () => {
  const calls: DocumentVectorsRequest[] = [];
  const client = new DocumentVectorsClient({
    async documentVectors(params: DocumentVectorsRequest): Promise<unknown> {
      calls.push(params);
      return page({ pageIndex: 1 });
    },
  });
  const result = await client.fetchPage({ uri: 'file:///papers/paper.pdf', pageIndex: 1 });
  assert.deepEqual(calls, [{ uri: 'file:///papers/paper.pdf', pageIndex: 1 }]);
  assert.deepEqual(result.effectiveLimits, PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS);
  assert.equal(result.stream.pageIndex, 1);
});

test('#374 documentVectors client: request budgets are also enforced by the adapter (fail closed)', async () => {
  const source = page({ objects: [pathObject(0)] }); // 4 path segments
  const client = new DocumentVectorsClient({
    async documentVectors(): Promise<unknown> {
      return source;
    },
  });
  await assert.rejects(
    client.fetchPage({ path: 'C:/papers/paper.pdf', pageIndex: 0, maxSegments: 2 }),
    (error: unknown) => error instanceof DocumentVectorsClientError
      && error.code === -32050
      && /maxSegments/.test(error.message),
  );
  // Local -32602 validation must reject before any RPC is issued.
  let called = 0;
  const guarded = new DocumentVectorsClient({
    async documentVectors(): Promise<unknown> {
      called += 1;
      return source;
    },
  });
  await assert.rejects(
    guarded.fetchPage({ path: 'C:/papers/paper.pdf', pageIndex: -1 }),
    (error: unknown) => error instanceof DocumentVectorsClientError && error.code === -32602,
  );
  await assert.rejects(
    guarded.fetchPage({ path: 'C:/papers/paper.pdf', pageIndex: 0, maxObjects: PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxObjects + 1 }),
    (error: unknown) => error instanceof DocumentVectorsClientError
      && error.code === -32602
      && /default budget/.test(error.message),
  );
  await assert.rejects(
    guarded.fetchPage({ pageIndex: 0 }),
    (error: unknown) => error instanceof DocumentVectorsClientError && error.code === -32602,
  );
  await assert.rejects(
    guarded.fetchPage({ path: '   ', pageIndex: 0 }),
    (error: unknown) => error instanceof DocumentVectorsClientError && error.code === -32602,
  );
  assert.equal(called, 0);
});

test('#374 documentVectors client: CropBox and 0/90/180/270 rotation stay identical to the pure adapter, unresolved kept', async () => {
  for (const rotation of [0, 90, 180, 270] as const) {
    const source = page({
      rotation,
      objects: [pathObject(0), { kind: 'image', objectIndex: 1, bounds: PATH_BOX }],
    });
    const client = new DocumentVectorsClient({
      async documentVectors(): Promise<unknown> {
        return source;
      },
    });
    const stream = await client.fetchPageStream({ path: 'C:/papers/paper.pdf', pageIndex: 0 });
    assert.deepEqual(stream, normalizePdfVectorPage(source));
    assert.equal(stream.rotation, rotation);
    assert.equal(stream.pageWidthPt, rotation === 90 || rotation === 270 ? 100 : 200);
    assert.equal(stream.pageHeightPt, rotation === 90 || rotation === 270 ? 200 : 100);
    assert.equal(stream.unresolved.length, 1);
    assert.equal(stream.unresolved[0]?.kind, 'image');
    assert.equal(stream.unresolved[0]?.objectIndex, 1);
  }
});

test('#374 documentVectors client: structured -32602 / -32050 transport errors pass through unchanged', async () => {
  const invalid = new Layer1RpcError(-32602, 'layer1.documentVectors requires a non-negative integer pageIndex', { field: 'pageIndex' });
  const invalidClient = new DocumentVectorsClient({
    async documentVectors(): Promise<unknown> {
      throw invalid;
    },
  });
  let caught: unknown;
  try {
    await invalidClient.fetchPage({ path: 'C:/papers/paper.pdf', pageIndex: 0 });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, invalid, 'the exact structured JSON-RPC error object must propagate');
  assert.equal((caught as Layer1RpcError).code, -32602);
  assert.deepEqual((caught as Layer1RpcError).data, { field: 'pageIndex' });

  const extraction = new Layer1RpcError(-32050, 'pdfium loading failed: encrypted document', { stage: 'load' });
  const extractionClient = new DocumentVectorsClient({
    async documentVectors(): Promise<unknown> {
      throw extraction;
    },
  });
  await assert.rejects(
    extractionClient.fetchPageStream({ uri: 'file:///secret.pdf', pageIndex: 0 }),
    (error: unknown) => error === extraction
      && (error as Layer1RpcError).code === -32050
      && (error as Layer1RpcError).message === 'pdfium loading failed: encrypted document'
      && JSON.stringify((error as Layer1RpcError).data) === JSON.stringify({ stage: 'load' }),
  );
});

test('#374 documentVectors client: malformed responses, page mismatch and bad geometry reject without fabricating data', async () => {
  const nonObject = new DocumentVectorsClient({
    async documentVectors(): Promise<unknown> { return null; },
  });
  await assert.rejects(
    nonObject.fetchPage({ path: 'C:/papers/paper.pdf', pageIndex: 0 }),
    (error: unknown) => error instanceof DocumentVectorsClientError && error.code === -32050,
  );

  const wrongPage = new DocumentVectorsClient({
    async documentVectors(): Promise<unknown> { return page({ pageIndex: 1 }); },
  });
  await assert.rejects(
    wrongPage.fetchPage({ path: 'C:/papers/paper.pdf', pageIndex: 0 }),
    (error: unknown) => error instanceof DocumentVectorsClientError
      && error.code === -32050
      && /returned pageIndex 1/.test(error.message),
  );

  const badRotation = new DocumentVectorsClient({
    async documentVectors(): Promise<unknown> {
      return page({ rotation: 45 as unknown as PdfVectorPageSource['rotation'] });
    },
  });
  await assert.rejects(
    badRotation.fetchPage({ path: 'C:/papers/paper.pdf', pageIndex: 0 }),
    (error: unknown) => error instanceof DocumentVectorsClientError
      && error.code === -32050
      && /rotation/.test(error.message),
  );
});

// ---- actual method on WindowsLayer1IpcClient over a fake newline-delimited JSON-RPC duplex ----

interface WireRequest {
  readonly id: number;
  readonly method: string;
  readonly params: unknown;
}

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

test('#374 documentVectors client: WindowsLayer1IpcClient exposes layer1.documentVectors and preserves JSON-RPC error codes', async () => {
  const [clientSide, serverSide] = duplexPair();
  const requests: WireRequest[] = [];
  let reply: { result?: unknown; error?: { code: number; message: string; data?: unknown } } | null = null;
  let buffer = '';
  serverSide.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line) as WireRequest;
      requests.push(request);
      const current = reply ?? { result: page({ objects: [pathObject(0)] }) };
      const message = current.error !== undefined
        ? { jsonrpc: '2.0', id: request.id, error: current.error }
        : { jsonrpc: '2.0', id: request.id, result: current.result };
      serverSide.write(JSON.stringify(message) + '\n');
    }
  });
  const client = new WindowsLayer1IpcClient({ connectTransport: () => clientSide, timeoutMs: 1_000 });
  try {
    const source = await client.documentVectors({ path: 'C:/papers/paper.pdf', pageIndex: 0, maxObjects: 8 });
    assert.equal(source.pageIndex, 0);
    assert.equal(source.cropBox?.right, CROP_BOX.right);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, LAYER1_DOCUMENT_VECTORS_METHOD);
    assert.deepEqual(requests[0]?.params, { path: 'C:/papers/paper.pdf', pageIndex: 0, maxObjects: 8 });

    reply = { error: { code: -32602, message: 'layer1.documentVectors requires a non-negative integer pageIndex', data: { field: 'pageIndex' } } };
    await assert.rejects(
      client.documentVectors({ path: 'C:/papers/paper.pdf', pageIndex: 0 }),
      (error: unknown) => error instanceof Layer1RpcError
        && error.code === -32602
        && error.message.includes('pageIndex')
        && JSON.stringify(error.data) === JSON.stringify({ field: 'pageIndex' }),
    );
    reply = { error: { code: -32050, message: 'pdfium extraction failed: page out of range' } };
    await assert.rejects(
      client.documentVectors({ path: 'C:/papers/paper.pdf', pageIndex: 0 }),
      (error: unknown) => error instanceof Layer1RpcError && error.code === -32050
        && error.message === 'pdfium extraction failed: page out of range',
    );
  } finally {
    client.close();
    clientSide.destroy();
    serverSide.destroy();
  }
});
