import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  VISUAL_CITATION_ALLOWED_MIME_TYPES,
  VISUAL_CITATION_FALLBACK_ALT,
  VISUAL_CITATION_KIND,
  VISUAL_CITATION_MAX_ALT_CHARS,
  VISUAL_CITATION_MAX_CAPTION_CHARS,
  VISUAL_CITATION_MAX_DATA_URL_CHARS,
  VISUAL_CITATION_MAX_IMAGE_BYTES,
  VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS,
  VISUAL_CITATION_MAX_TITLE_CHARS,
  VISUAL_CITATION_VERSION,
  normalizeVisualCitationPayload,
  visualCitationCacheDirectoryForHome,
} from '../src/visual-citation-bridge.js';
import type { VisualCitationBridgeDraft } from '../src/visual-citation-bridge.js';

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const GIF_DATA_URL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const WEBP_DATA_URL = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
const JPEG_DATA_URL = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]).toString('base64');

function dataUrlBase64(dataUrl: string): string {
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

function pngBytes(): Buffer {
  return Buffer.from(dataUrlBase64(PNG_DATA_URL), 'base64');
}

function validDraft(): VisualCitationBridgeDraft {
  return {
    image: {
      dataUrl: PNG_DATA_URL,
      mimeType: 'image/png',
      alt: '  <b>Growth chart</b>  ',
    },
    title: '  Quarterly <em>growth</em>  ',
    caption: '  Revenue rose <script>alert(1)</script> 12% <!-- hidden --> ',
    source: {
      label: '  <strong>Example Report</strong> ',
      url: '  HTTPS://Example.COM:443/report?q=1#top  ',
      domain: 'EXAMPLE.com.',
    },
    opticalBlend: false,
  };
}

test('normalizes a valid raster visual citation into a deterministic payload', () => {
  const result = normalizeVisualCitationPayload(validDraft());
  assert.deepEqual(result, {
    kind: VISUAL_CITATION_KIND,
    version: VISUAL_CITATION_VERSION,
    image: {
      mimeType: 'image/png',
      dataUrl: PNG_DATA_URL,
      byteLength: pngBytes().length,
      alt: 'Growth chart',
    },
    caption: { title: 'Quarterly growth', text: 'Revenue rose 12%' },
    source: {
      label: 'Example Report',
      domain: 'example.com',
      url: 'https://example.com/report?q=1#top',
    },
    opticalBlend: false,
  });
  assert.deepEqual(normalizeVisualCitationPayload(validDraft()), result);
  assert.equal(result.image.byteLength, 68);
  assert.equal(result.image.dataUrl, PNG_DATA_URL);
  assert.equal(VISUAL_CITATION_KIND, 'inline_visual_citation');
  assert.equal(VISUAL_CITATION_VERSION, 1);
  assert.deepEqual([...VISUAL_CITATION_ALLOWED_MIME_TYPES], [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);
});

test('defaults optical blend and optional caption fields; accepts MIME alias and domain-only attribution', () => {
  const minimal = normalizeVisualCitationPayload({
    image: { dataUrl: GIF_DATA_URL },
    source: { domain: ' News.Example.ORG ' },
  });
  assert.deepEqual(minimal, {
    kind: VISUAL_CITATION_KIND,
    version: VISUAL_CITATION_VERSION,
    image: {
      mimeType: 'image/gif',
      dataUrl: GIF_DATA_URL,
      byteLength: 34,
      alt: VISUAL_CITATION_FALLBACK_ALT,
    },
    caption: { title: null, text: '' },
    source: { label: null, domain: 'news.example.org', url: null },
    opticalBlend: true,
  });

  const jpegAlias = normalizeVisualCitationPayload({
    image: { dataUrl: 'data:image/JPG;base64,' + dataUrlBase64(JPEG_DATA_URL), mimeType: 'IMAGE/JPG' },
    title: '  Chart title  ',
  });
  assert.equal(jpegAlias.image.mimeType, 'image/jpeg');
  assert.match(jpegAlias.image.dataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(jpegAlias.image.byteLength, 8);
  assert.equal(jpegAlias.image.alt, 'Chart title');
  assert.equal(jpegAlias.caption.title, 'Chart title');
  assert.equal(jpegAlias.caption.text, '');
  assert.equal(jpegAlias.source, null);
  assert.equal(jpegAlias.opticalBlend, true);

  const webp = normalizeVisualCitationPayload({ image: { dataUrl: WEBP_DATA_URL } });
  assert.equal(webp.image.mimeType, 'image/webp');
  assert.equal(webp.image.byteLength, 42);
  assert.equal(webp.image.alt, VISUAL_CITATION_FALLBACK_ALT);
});

test('rejects scriptable MIME types and raw or non-image scheme image references', () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  const unsafeDataUrls = [
    'data:image/svg+xml;base64,' + svg,
    'data:image/svg+xml,' + encodeURIComponent('<svg/>'),
    'data:image/bmp;base64,' + Buffer.from([0x42, 0x4d]).toString('base64'),
    'data:image/tiff;base64,AAAA',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:application/octet-stream;base64,AAAA',
    'https://example.com/image.png',
    'http://example.com/image.png',
    'javascript:alert(1)',
    'data:text/html,<svg onload=alert(1)>',
    'blob:https://example.com/id',
    'file:///tmp/image.png',
    './image.png',
    '/image.png',
  ];
  for (const dataUrl of unsafeDataUrls) {
    assert.throws(
      () => normalizeVisualCitationPayload({ image: { dataUrl } }),
      (error: unknown) => error instanceof TypeError || error instanceof RangeError,
      dataUrl,
    );
  }
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL, mimeType: 'image/svg+xml' } }),
    /mimeType is not an allowed raster/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL, mimeType: 'image/gif' } }),
    /does not match its data URL/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;charset=utf-8;base64,' + dataUrlBase64(PNG_DATA_URL) } }),
    /exactly one ;base64/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png,' + dataUrlBase64(PNG_DATA_URL) } }),
    /exactly one ;base64/,
  );
});

test('enforces decoded byte caps and rejects malformed base64 and MIME/signature mismatch', () => {
  const bytes = pngBytes();
  assert.equal(VISUAL_CITATION_MAX_IMAGE_BYTES, 4 * 1024 * 1024);
  assert.equal(
    VISUAL_CITATION_MAX_DATA_URL_CHARS,
    Math.ceil(VISUAL_CITATION_MAX_IMAGE_BYTES / 3) * 4 + 96,
  );
  const exact = normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL } }, { maxImageBytes: bytes.length });
  assert.equal(exact.image.byteLength, bytes.length);
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL } }, { maxImageBytes: bytes.length - 1 }),
    /exceeds the 67-byte cap/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL } }, { maxImageBytes: 0 }),
    /positive integer/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL } }, { maxImageBytes: 1.5 }),
    /positive integer/,
  );

  const tooLong = 'data:image/png;base64,' + 'A'.repeat(VISUAL_CITATION_MAX_DATA_URL_CHARS);
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: tooLong } }),
    /character cap/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' } }),
    /must not be empty/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,abc' } }),
    /canonical base64/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,@@@@' } }),
    /canonical base64/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' + dataUrlBase64(GIF_DATA_URL) } }),
    /do not match declared MIME image\/png/,
  );
});

test('sanitizes caption, title, alt and source-label text and enforces text length caps', () => {
  const result = normalizeVisualCitationPayload({
    image: {
      dataUrl: GIF_DATA_URL,
      alt: '  <b>Alt</b>\u202E  ',
    },
    title: '  <em>Hello</em>\u0000   World  ',
    caption: ' A\n B   <style>x{}</style>C <img src=x onerror=alert(1)> ',
    source: { label: '  <i>Source</i>\u200B  ', domain: 'example.com' },
  });
  assert.equal(result.caption.title, 'Hello World');
  assert.equal(result.caption.text, 'A B C');
  assert.equal(result.image.alt, 'Alt');
  assert.equal(result.source?.label, 'Source');

  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, title: 'x'.repeat(VISUAL_CITATION_MAX_TITLE_CHARS + 1) }),
    /visualCitation\.title/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, caption: 'x'.repeat(VISUAL_CITATION_MAX_CAPTION_CHARS + 1) }),
    /visualCitation\.caption/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL, alt: 'x'.repeat(VISUAL_CITATION_MAX_ALT_CHARS + 1) } }),
    /visualCitation\.image\.alt/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({
      image: { dataUrl: GIF_DATA_URL },
      source: { label: 'x'.repeat(VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS + 1), domain: 'example.com' },
    }),
    /visualCitation\.source\.label/,
  );
});

test('source attribution accepts only http(s) display metadata with matching domain', () => {
  assert.equal(normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL } }).source, null);
  assert.deepEqual(
    normalizeVisualCitationPayload({
      image: { dataUrl: GIF_DATA_URL },
      source: { url: 'http://Example.COM:80/path?x=1' },
    }).source,
    { label: null, domain: 'example.com', url: 'http://example.com/path?x=1' },
  );
  assert.deepEqual(
    normalizeVisualCitationPayload({
      image: { dataUrl: GIF_DATA_URL },
      source: { title: 'Alias title', url: 'https://example.com/a' },
    }).source,
    { label: 'Alias title', domain: 'example.com', url: 'https://example.com/a' },
  );

  for (const url of [
    'javascript:alert(1)',
    'data:text/html,<svg onload=alert(1)>',
    'file:///tmp/source.html',
    'mailto:someone@example.com',
    'ftp://example.com/file',
    '//example.com/no-scheme',
  ]) {
    assert.throws(
      () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: { url } }),
      (error: unknown) => error instanceof TypeError || error instanceof RangeError,
      url,
    );
  }
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: { url: 'https://user:pass@example.com/a' } }),
    /credentials/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: { url: 'https://example.com/a', domain: 'evil.example' } }),
    /does not match the source URL hostname/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: { domain: 'https://example.com' } }),
    /bare hostname/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: { label: 'label only' } }),
    /must include a url or domain/,
  );
  for (const domain of ['exa_mple.com', '-bad.com', 'example..com', '..']) {
    assert.throws(
      () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: { domain } }),
      /valid bare hostname/,
      domain,
    );
  }
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: { url: 'https://exa_mple.com/a' } }),
    /invalid hostname/,
  );
});

test('rejects malformed structural input and bad option values', () => {
  assert.throws(() => normalizeVisualCitationPayload(null), /visualCitation must be an object/);
  assert.throws(() => normalizeVisualCitationPayload('payload'), /visualCitation must be an object/);
  assert.throws(() => normalizeVisualCitationPayload({}), /visualCitation\.image must be an object/);
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 42 } }),
    /dataUrl must be a string/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, caption: 42 }),
    /visualCitation\.caption must be a string/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, opticalBlend: 'yes' }),
    /opticalBlend must be a boolean/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL }, source: 'nope' }),
    /visualCitation\.source must be an object/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL } }, { maxImageBytes: Number.NaN }),
    /positive integer/,
  );
});

test('visual citation cache defaults to ~/.newtype and reads an existing legacy ~/.inframe cache', () => {
  const home = mkdtempSync(join(tmpdir(), 'newtype-citation-home-'));
  try {
    const next = join(home, '.newtype', 'visual-citation-cache');
    const legacy = join(home, '.inframe', 'visual-citation-cache');
    assert.equal(visualCitationCacheDirectoryForHome(home), next);
    mkdirSync(legacy, { recursive: true });
    assert.equal(visualCitationCacheDirectoryForHome(home), legacy);
    mkdirSync(next, { recursive: true });
    assert.equal(visualCitationCacheDirectoryForHome(home), next);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
