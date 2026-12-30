import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NewtypeRuntime } from '../src/bridge.js';
import { startNewtypeMcpHttpServer } from '../src/mcp-transport.js';
import {
  VISUAL_CITATION_KIND,
  VISUAL_CITATION_MAX_IMAGE_BYTES,
  VisualCitationCache,
  VisualCitationError,
  fetchVisualCitationImage,
  resolveVisualCitation,
  resolveVisualCitationPaintOp,
  searchWebImages,
  validateVisualCitationUrl,
  visualCitationCachePath,
  withVisualCitationPayload,
} from '../src/visual-citation-bridge.js';
import type { PaintOp } from '../src/types.js';

const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PNG_DATA_URL = 'data:image/png;base64,' + PNG_BYTES.toString('base64');

interface SiteState {
  imageMode: 'ok' | 'not-found' | 'html' | 'invalid' | 'huge' | 'slow';
  searchMode: 'ok' | 'http-500' | 'api-error' | 'empty' | 'bad-json';
  searchShape: 'generic' | 'wiki';
  imageHits: number;
  searchHits: number;
  searchUrls: string[];
}

interface TestSite {
  readonly base: string;
  readonly state: SiteState;
  close(): Promise<void>;
}

async function startSite(): Promise<TestSite> {
  let base = '';
  const state: SiteState = {
    imageMode: 'ok', searchMode: 'ok', searchShape: 'generic', imageHits: 0, searchHits: 0, searchUrls: [],
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/search') {
      state.searchHits += 1;
      state.searchUrls.push(url.href);
      if (state.searchMode === 'http-500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('search backend down');
        return;
      }
      if (state.searchMode === 'api-error') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'badquery', info: 'search backend error' } }));
        return;
      }
      if (state.searchMode === 'bad-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not-json');
        return;
      }
      if (state.searchMode === 'empty') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      const query = url.searchParams.get('gsrsearch') ?? '';
      let body: unknown;
      if (query.includes('missing')) {
        body = { results: [{ imageUrl: base + '/missing.png', pageUrl: base + '/source-page', title: 'Missing' }] };
      } else if (state.searchShape === 'wiki') {
        body = { query: { pages: {
          '2': { index: 2, title: 'File:Second_diagram.png', imageinfo: [{
            thumburl: base + '/image.png', url: base + '/original.png', descriptionurl: base + '/source-page',
            mime: 'image/png', thumbwidth: 640, thumbheight: 480,
          }] },
          '1': { index: 1, title: 'File:Vector.svg', imageinfo: [{ url: base + '/vector.svg', mime: 'image/svg+xml' }] },
        } } };
      } else {
        body = { results: [{
          imageUrl: base + '/image.png', pageUrl: base + '/source-page', title: 'Example diagram',
          caption: 'A cited caption', sourceLabel: 'Example source', mimeType: 'image/png', width: 640, height: 480,
        }] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    if (url.pathname === '/image.png') {
      state.imageHits += 1;
      if (state.imageMode === 'not-found') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('missing image');
        return;
      }
      if (state.imageMode === 'html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>not an image</html>');
        return;
      }
      if (state.imageMode === 'invalid') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end('not a png');
        return;
      }
      if (state.imageMode === 'huge') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(VISUAL_CITATION_MAX_IMAGE_BYTES + 1) });
        res.end(PNG_BYTES);
        return;
      }
      if (state.imageMode === 'slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(PNG_BYTES);
        }, 150);
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png; charset=binary' });
      res.end(PNG_BYTES);
      return;
    }
    if (url.pathname === '/missing.png') {
      state.imageHits += 1;
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing image');
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: '/image.png' });
      res.end();
      return;
    }
    if (url.pathname === '/loop') {
      res.writeHead(302, { location: '/loop' });
      res.end();
      return;
    }
    if (url.pathname === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(PNG_BYTES);
      }, 300);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server has no TCP address');
  base = 'http://127.0.0.1:' + address.port;
  return {
    base,
    state,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function expectVisualCitationError(
  promise: Promise<unknown>,
  code: string,
  pattern?: RegExp,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof VisualCitationError, 'expected VisualCitationError, got ' + String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: res.status === 200 ? parseSseJson(text) : null };
}

function paintRequest(id: string, visualCitation: unknown, op: unknown = null): unknown {
  return {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'newtype.paint',
      arguments: {
        op: op ?? { op: 'upsert', id, rect: { x: 20, y: 30, width: 360, height: 260 }, kind: 'diagram', content: '' },
        visualCitation,
      },
    },
  };
}

function citationOp() {
  return {
    op: 'upsert' as const,
    id: 'cite-1',
    rect: { x: 10, y: 20, width: 320, height: 220 },
    kind: 'diagram' as const,
    content: '',
  };
}

test('visual citation URL validation blocks non-http, credentials and private network targets; explicit local test opt-in allows loopback', async () => {
  await expectVisualCitationError(validateVisualCitationUrl('file:///etc/passwd'), 'UNSAFE_URL');
  await expectVisualCitationError(validateVisualCitationUrl('javascript:alert(1)'), 'UNSAFE_URL');
  await expectVisualCitationError(validateVisualCitationUrl('https://user:pass@example.com/image.png'), 'UNSAFE_URL');
  await expectVisualCitationError(validateVisualCitationUrl('http://127.0.0.1:8080/image.png'), 'UNSAFE_URL', /private/);
  await expectVisualCitationError(validateVisualCitationUrl('http://169.254.169.254/latest/meta-data'), 'UNSAFE_URL', /private/);
  await expectVisualCitationError(validateVisualCitationUrl('http://[::1]:8080/image.png'), 'UNSAFE_URL', /private/);
  const allowed = await validateVisualCitationUrl('http://127.0.0.1:8080/image.png', { allowPrivateNetwork: true });
  assert.equal(allowed.hostname, '127.0.0.1');
});

test('searchWebImages performs real HTTP search, preserves Wikimedia ordering, excludes SVG and rejects backend failures', async () => {
  const site = await startSite();
  try {
    site.state.searchShape = 'wiki';
    const results = await searchWebImages('neuron diagram', {
      endpoint: site.base + '/search', limit: 2, allowPrivateNetwork: true,
    });
    assert.equal(results.length, 1, 'SVG result must be filtered out');
    assert.equal(results[0]!.title, 'Second diagram.png');
    assert.equal(results[0]!.imageUrl, site.base + '/image.png');
    assert.equal(results[0]!.mimeType, 'image/png');
    const searched = new URL(site.state.searchUrls[0]!);
    assert.equal(searched.searchParams.get('gsrsearch'), 'filetype:bitmap neuron diagram');
    assert.equal(searched.searchParams.get('gsrlimit'), '2');
    assert.equal(searched.searchParams.get('iiurlwidth'), '1280');
    assert.equal(searched.searchParams.get('gsrnamespace'), '6');

    site.state.searchShape = 'generic';
    const generic = await searchWebImages('generic', { endpoint: site.base + '/search', allowPrivateNetwork: true });
    assert.equal(generic.length, 1);
    assert.equal(generic[0]!.sourceLabel, 'Example source');
    assert.equal(generic[0]!.caption, 'A cited caption');

    site.state.searchMode = 'api-error';
    await expectVisualCitationError(searchWebImages('x', { endpoint: site.base + '/search', allowPrivateNetwork: true }), 'SEARCH_FAILED', /badquery/);
    site.state.searchMode = 'bad-json';
    await expectVisualCitationError(searchWebImages('x', { endpoint: site.base + '/search', allowPrivateNetwork: true }), 'SEARCH_FAILED', /valid JSON/);
    site.state.searchMode = 'http-500';
    await expectVisualCitationError(searchWebImages('x', { endpoint: site.base + '/search', allowPrivateNetwork: true }), 'HTTP_STATUS', /500/);
  } finally {
    await site.close();
  }
});

test('fetchVisualCitationImage follows redirects but enforces Content-Type, magic bytes, byte cap, timeout and redirect limit', async () => {
  const site = await startSite();
  try {
    const fetched = await fetchVisualCitationImage(site.base + '/image.png', { allowPrivateNetwork: true });
    assert.equal(fetched.mimeType, 'image/png');
    assert.deepEqual(fetched.bytes, PNG_BYTES);
    assert.equal(fetched.finalUrl, site.base + '/image.png');

    const redirected = await fetchVisualCitationImage(site.base + '/redirect', { allowPrivateNetwork: true });
    assert.equal(redirected.finalUrl, site.base + '/image.png');

    site.state.imageMode = 'not-found';
    await expectVisualCitationError(fetchVisualCitationImage(site.base + '/image.png', { allowPrivateNetwork: true }), 'HTTP_STATUS', /404/);
    site.state.imageMode = 'html';
    await expectVisualCitationError(fetchVisualCitationImage(site.base + '/image.png', { allowPrivateNetwork: true }), 'CONTENT_TYPE', /text\/html/);
    site.state.imageMode = 'invalid';
    await expectVisualCitationError(fetchVisualCitationImage(site.base + '/image.png', { allowPrivateNetwork: true }), 'INVALID_IMAGE', /do not match/);
    site.state.imageMode = 'huge';
    await expectVisualCitationError(fetchVisualCitationImage(site.base + '/image.png', { allowPrivateNetwork: true }), 'RESPONSE_TOO_LARGE', /Content-Length/);
    site.state.imageMode = 'ok';
    await expectVisualCitationError(fetchVisualCitationImage(site.base + '/loop', { allowPrivateNetwork: true, maxRedirects: 1 }), 'TOO_MANY_REDIRECTS');
    await expectVisualCitationError(fetchVisualCitationImage(site.base + '/slow', { allowPrivateNetwork: true, timeoutMs: 20 }), 'TIMEOUT');
  } finally {
    await site.close();
  }
});

test('resolveVisualCitation end-to-end caches validated image bytes, reuses image across metadata changes and refetches after cache corruption/TTL', async () => {
  const site = await startSite();
  const cacheDir = await mkdtemp(join(tmpdir(), 'inframe-citation-cache-'));
  try {
    const options = {
      searchEndpoint: site.base + '/search', cacheDirectory: cacheDir, allowPrivateNetwork: true, searchLimit: 2,
    };
    const first = await resolveVisualCitation({ query: 'neuron diagram', title: 'Neuron wiring', caption: '  Neuron <b>wiring</b>  ' }, options);
    assert.equal(first.kind, VISUAL_CITATION_KIND);
    assert.equal(first.image.dataUrl, PNG_DATA_URL);
    assert.equal(first.image.byteLength, PNG_BYTES.length);
    assert.equal(first.caption.title, 'Neuron wiring');
    assert.equal(first.caption.text, 'Neuron wiring');
    assert.equal(first.source?.label, 'Example source');
    assert.equal(first.source?.url, site.base + '/source-page');
    assert.equal(first.source?.domain, '127.0.0.1');
    assert.equal(site.state.searchHits, 1);
    assert.equal(site.state.imageHits, 1);

    const second = await resolveVisualCitation({ query: 'neuron diagram', title: 'Neuron wiring', caption: '  Neuron <b>wiring</b>  ' }, options);
    assert.deepEqual(second, first);
    assert.equal(site.state.searchHits, 2, 'search refresh is allowed');
    assert.equal(site.state.imageHits, 1, 'cached image bytes must avoid a second image fetch');

    const renamed = await resolveVisualCitation({ query: 'neuron diagram', title: 'New title' }, options);
    assert.equal(renamed.caption.title, 'New title');
    assert.equal(renamed.image.dataUrl, PNG_DATA_URL);
    assert.equal(site.state.imageHits, 1, 'cache stores image bytes, not stale request metadata');
    assert.ok(await readFile(visualCitationCachePath(cacheDir, site.base + '/image.png'), 'utf8'));

    await writeFile(visualCitationCachePath(cacheDir, site.base + '/image.png'), '{corrupt');
    const afterCorruption = await resolveVisualCitation({ query: 'neuron diagram' }, options);
    assert.equal(afterCorruption.image.dataUrl, PNG_DATA_URL);
    assert.equal(site.state.imageHits, 2, 'corrupt cache entry must be discarded and not rendered');


    let now = 5000;
    const ttlCache = new VisualCitationCache({ directory: cacheDir, ttlMs: 100, now: () => now });
    const key = site.base + '/ttl.png';
    await ttlCache.set(key, { mimeType: 'image/png', dataUrl: PNG_DATA_URL, byteLength: PNG_BYTES.length });
    assert.ok(await ttlCache.get(key));
    now = 5200;
    assert.equal(await ttlCache.get(key), null, 'expired entry is evicted');
  } finally {
    await site.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('resolveVisualCitation surfaces search-empty, network and validation errors with no placeholder payload', async () => {
  const site = await startSite();
  const cacheDir = await mkdtemp(join(tmpdir(), 'inframe-citation-errors-'));
  const options = { searchEndpoint: site.base + '/search', cacheDirectory: cacheDir, allowPrivateNetwork: true };
  try {
    site.state.searchMode = 'empty';
    await expectVisualCitationError(resolveVisualCitation({ query: 'nothing' }, options), 'SEARCH_EMPTY');
    site.state.searchMode = 'http-500';
    await expectVisualCitationError(resolveVisualCitation('nothing', options), 'HTTP_STATUS', /500/);
    site.state.searchMode = 'ok';
    site.state.imageMode = 'not-found';
    await expectVisualCitationError(resolveVisualCitation({ query: 'missing image' }, options), 'HTTP_STATUS', /404/);
    site.state.imageMode = 'invalid';
    await expectVisualCitationError(resolveVisualCitation({ query: 'invalid bytes' }, options), 'INVALID_IMAGE');
    site.state.imageMode = 'ok';
    await expectVisualCitationError(resolveVisualCitation({ query: 'x' }, { ...options, maxImageBytes: 10 }), 'RESPONSE_TOO_LARGE');
    await expectVisualCitationError(resolveVisualCitation({ imageUrl: 'file:///etc/passwd' }, options), 'UNSAFE_URL');
    await expectVisualCitationError(resolveVisualCitation({} as any, options), 'INVALID_REQUEST');
  } finally {
    await site.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('withVisualCitationPayload builds the carrier figure + payload and refuses ambiguous paint ops', async () => {
  const site = await startSite();
  const cacheDir = await mkdtemp(join(tmpdir(), 'inframe-citation-op-'));
  try {
    const payload = await resolveVisualCitation({ query: 'neuron diagram', title: 'Neuron' }, {
      searchEndpoint: site.base + '/search', cacheDirectory: cacheDir, allowPrivateNetwork: true,
    });
    const base = citationOp();
    const injected = withVisualCitationPayload(base, payload);
    assert.deepEqual(injected.visualCitation, payload);
    assert.equal(injected.figure?.format, 'visual_citation');
    assert.equal(injected.figure?.content, '');
    assert.equal(injected.figure?.opticalBlend, true);
    assert.equal((base as { readonly figure?: unknown }).figure, undefined, 'original op must not be mutated');

    assert.throws(() => withVisualCitationPayload({ ...base, figure: { format: 'svg', content: '<svg/>' } } as any, payload), VisualCitationError);
    await expectVisualCitationError(resolveVisualCitationPaintOp({ op: 'remove', id: 'x' } as PaintOp, { query: 'neuron diagram' }, {
      searchEndpoint: site.base + '/search', cacheDirectory: cacheDir, allowPrivateNetwork: true,
    }), 'INVALID_REQUEST');
  } finally {
    await site.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('newtype.paint.visualCitation searches, fetches, caches and injects the payload into the daemon overlay bridge', async () => {
  const site = await startSite();
  const cacheDir = await mkdtemp(join(tmpdir(), 'inframe-citation-mcp-'));
  const runtime = new NewtypeRuntime();
  const dispatched: PaintOp[] = [];
  const handle = await startNewtypeMcpHttpServer(runtime, {
    paintSink: (op) => { dispatched.push(op); },
    visualCitation: { searchEndpoint: site.base + '/search', cacheDirectory: cacheDir, allowPrivateNetwork: true, searchLimit: 2 },
  });
  try {
    const ok = await postMcp(handle.url, paintRequest('cite-mcp', {
      query: 'neuron diagram', title: 'Neural wiring', caption: '  A real <em>cited</em> caption  ',
    }));
    assert.equal(ok.status, 200);
    assert.equal(ok.json.result.isError, undefined, JSON.stringify(ok.json.result));
    assert.equal(ok.json.result.structuredContent.ok, true);
    assert.equal(ok.json.result.structuredContent.id, 'cite-mcp');
    const stored = runtime.overlay.get('cite-mcp');
    assert.ok(stored);
    const storedCitation = stored!.visualCitation;
    assert.ok(storedCitation);
    assert.equal(storedCitation.kind, 'inline_visual_citation');
    assert.equal(storedCitation.image.dataUrl, PNG_DATA_URL);
    assert.equal(storedCitation.caption.title, 'Neural wiring');
    assert.equal(storedCitation.caption.text, 'A real cited caption');
    assert.equal(stored!.figure?.format, 'visual_citation', 'figure carrier reaches the native L1 bridge');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]!.op, 'upsert');
    if (dispatched[0]!.op === 'upsert') assert.equal(dispatched[0]!.visualCitation?.image.dataUrl, PNG_DATA_URL);
    assert.equal(site.state.imageHits, 1);

    const fail = await postMcp(handle.url, paintRequest('cite-fail', { query: 'missing image' }));
    assert.equal(fail.json.result.isError, true);
    assert.match(fail.json.result.content[0].text, /visualCitation failed \[HTTP_STATUS\].*404/s);
    assert.equal(runtime.overlay.get('cite-fail'), undefined, 'failed lookup must not mutate the overlay');
    assert.equal(dispatched.length, 1, 'failed lookup must not dispatch paint');

    const wrongOp = await postMcp(handle.url, paintRequest('cite-wrong', { query: 'neuron diagram' }, { op: 'clear_all' }));
    assert.equal(wrongOp.json.result.isError, true);
    assert.match(wrongOp.json.result.content[0].text, /visualCitation failed \[INVALID_REQUEST\]/);
    assert.equal(dispatched.length, 1);
  } finally {
    await handle.close();
    await site.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});
