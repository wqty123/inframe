import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_NEWTYPE_SETTINGS,
  NEWTYPE_SETTINGS_ENV_KEYS,
  NEWTYPE_SETTINGS_VERSION,
  NewtypeSettingsStore,
} from '../src/settings.js';
import {
  VISUAL_CITATION_MAX_DATA_URL_CHARS,
  VISUAL_CITATION_MAX_IMAGE_BYTES,
  normalizeVisualCitationPayload,
} from '../src/visual-citation-bridge.js';

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const GIF_DATA_URL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const PNG_BYTES = Buffer.from(PNG_DATA_URL.slice(PNG_DATA_URL.indexOf(',') + 1), 'base64');
const GIF_BYTES = Buffer.from(GIF_DATA_URL.slice(GIF_DATA_URL.indexOf(',') + 1), 'base64');

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'newtype-settings-env-first-write-'));
}

function base64Of(dataUrl: string): string {
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

// ---------------------------------------------------------------------------
// settings.ts: first write with envPriority='default' must materialize the
// env-derived effective defaults, not the hard-coded DEFAULT_NEWTYPE_SETTINGS.
// ---------------------------------------------------------------------------

test('first write with envPriority=default preserves unrelated env defaults and keeps restartRequired honest', async () => {
  const dir = makeTempDir();
  const filePath = join(dir, 'settings.json');
  try {
    const env: NodeJS.ProcessEnv = {
      [NEWTYPE_SETTINGS_ENV_KEYS.gazeEnabled]: '0',
      [NEWTYPE_SETTINGS_ENV_KEYS.reflexInkEnabled]: '0',
      [NEWTYPE_SETTINGS_ENV_KEYS.permissionMode]: 'read_only',
      [NEWTYPE_SETTINGS_ENV_KEYS.ambientMouse]: 'false',
    };
    const store = new NewtypeSettingsStore({ filePath, env, envPriority: 'default' });
    const before = store.snapshot();
    assert.equal(before.loadStatus, 'missing');
    assert.equal(before.settings.gazeEnabled, false, 'missing file + envPriority=default uses NEWTYPE_GAZE=0');
    assert.equal(before.settings.reflexInkEnabled, false);
    assert.equal(before.settings.permissionMode, 'read_only');
    assert.equal(before.settings.ambientMouse, false);
    assert.equal(before.settings.ambientTyping, true);
    assert.equal(before.sources.gazeEnabled, 'env');
    assert.equal(before.persisted.gazeEnabled, DEFAULT_NEWTYPE_SETTINGS.gazeEnabled,
      'before the first write the missing-file snapshot still reports built-in persisted values');
    assert.equal(before.restartRequired, false);

    const updated = await store.update({ ambientTyping: false });
    assert.equal(updated.loadStatus, 'loaded');
    // The bug: the first write spread DEFAULT_NEWTYPE_SETTINGS and reset these
    // untouched env defaults back to true.
    assert.equal(updated.settings.gazeEnabled, false, 'NEWTYPE_GAZE=0 survives first write');
    assert.equal(updated.settings.reflexInkEnabled, false, 'NEWTYPE_REFLEX_INK=0 survives first write');
    assert.equal(updated.settings.permissionMode, 'read_only', 'NEWTYPE_PERMISSION_MODE survives first write');
    assert.equal(updated.settings.ambientMouse, false, 'NEWTYPE_AMBIENT_MOUSE survives first write');
    assert.equal(updated.settings.ambientTyping, false, 'patched key applies');
    assert.equal(updated.settings.ambientClick, true, 'unset env keeps built-in default');
    assert.deepEqual({ ...updated.persisted }, {
      gazeEnabled: false,
      gazeSidecarEnabled: true,
      reflexInkEnabled: false,
      ambientTyping: false,
      ambientMouse: false,
      ambientClick: true,
      overlayCaptureVisible: false,
      permissionMode: 'read_only',
      webMv3BridgeUrl: '',
      spatialInkEditFocusProxy: false,
    });
    assert.deepEqual(updated.restartRequiredFields, ['ambientTyping'],
      'untouched env-derived defaults must not become restartRequired');
    assert.equal(updated.restartRequired, true);
    assert.equal(updated.sources.gazeEnabled, 'file', 'after first write the file is the default-priority source');
    assert.deepEqual(updated.envOverrides, []);

    const onDisk = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(onDisk.version, NEWTYPE_SETTINGS_VERSION);
    assert.equal(onDisk.gazeEnabled, false, 'the first persisted file keeps the env default');
    assert.equal(onDisk.reflexInkEnabled, false);
    assert.equal(onDisk.permissionMode, 'read_only');
    assert.equal(onDisk.ambientTyping, false);

    store.acknowledgeApplied();
    assert.equal(store.snapshot().restartRequired, false);
    assert.deepEqual(store.snapshot().restartRequiredFields, []);

    const second = await store.update({ ambientMouse: true });
    assert.equal(second.settings.gazeEnabled, false, 'later writes keep the materialized baseline');
    assert.equal(second.settings.ambientMouse, true);
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).gazeEnabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('first write after invalid_fallback materializes env defaults; explicit env-key patches still require restart', async () => {
  const dir = makeTempDir();
  const filePath = join(dir, 'settings.json');
  try {
    writeFileSync(filePath, '{ not valid json', 'utf8');
    const env: NodeJS.ProcessEnv = {
      [NEWTYPE_SETTINGS_ENV_KEYS.gazeEnabled]: '0',
      [NEWTYPE_SETTINGS_ENV_KEYS.ambientClick]: 'no',
    };
    const store = new NewtypeSettingsStore({ filePath, env, envPriority: 'default' });
    const before = store.snapshot();
    assert.equal(before.loadStatus, 'invalid_fallback');
    assert.ok(before.loadError);
    assert.equal(before.settings.gazeEnabled, false);
    assert.equal(before.settings.ambientClick, false);
    assert.equal(before.sources.gazeEnabled, 'env');

    const updated = await store.update({ ambientTyping: false });
    assert.equal(updated.loadStatus, 'loaded');
    assert.equal(updated.loadError, null);
    assert.equal(updated.settings.gazeEnabled, false);
    assert.equal(updated.settings.ambientClick, false);
    assert.ok(updated.restartRequiredFields.includes('ambientTyping'));
    assert.equal(updated.restartRequiredFields.includes('gazeEnabled'), false,
      'untouched env default must not be flagged restartRequired after invalid_fallback first write');
    assert.equal(updated.restartRequiredFields.includes('ambientClick'), false);

    // Explicitly patching an env-derived key is a real change: it must be
    // persisted and flagged restartRequired once.
    const explicit = await store.update({ gazeEnabled: true });
    assert.equal(explicit.settings.gazeEnabled, true);
    assert.ok(explicit.restartRequiredFields.includes('gazeEnabled'));
    assert.equal(explicit.settings.ambientClick, false, 'other env defaults remain preserved');
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).gazeEnabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('envPriority=override first write keeps env as a startup override instead of persisting it', async () => {
  const dir = makeTempDir();
  const filePath = join(dir, 'settings.json');
  try {
    const env: NodeJS.ProcessEnv = {
      [NEWTYPE_SETTINGS_ENV_KEYS.gazeEnabled]: '0',
      [NEWTYPE_SETTINGS_ENV_KEYS.ambientClick]: '0',
    };
    const store = new NewtypeSettingsStore({ filePath, env, envPriority: 'override' });
    assert.equal(store.snapshot().settings.gazeEnabled, false);
    assert.equal(store.snapshot().sources.gazeEnabled, 'env');
    const updated = await store.update({ ambientTyping: false });
    assert.equal(updated.settings.gazeEnabled, false, 'override env still wins after write');
    assert.equal(updated.sources.gazeEnabled, 'env');
    assert.equal(updated.persisted.gazeEnabled, true, 'override env is not materialized into the persisted baseline');
    assert.equal(updated.persisted.ambientClick, true);
    assert.deepEqual(updated.restartRequiredFields, ['ambientTyping']);
    assert.deepEqual(updated.envOverrides, ['gazeEnabled', 'ambientClick']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// visual-citation-bridge.ts: indexOf comma split + O(1) padded-tail validation;
// no full-payload capture, alphabet regex scan, or unconditional re-encode.
// ---------------------------------------------------------------------------

test('canonical base64 passes unchanged and rejects non-zero tail padding bits', () => {
  const png = normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL } });
  assert.equal(png.image.dataUrl, PNG_DATA_URL);
  assert.equal(png.image.byteLength, PNG_BYTES.length);

  const gif = normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL } });
  assert.equal(gif.image.dataUrl, GIF_DATA_URL);
  assert.equal(gif.image.byteLength, GIF_BYTES.length);

  const pngBase64 = base64Of(PNG_DATA_URL);
  assert.ok(pngBase64.endsWith('I='), 'fixture should have one pad char');
  // I(8) -> J(9) sets the unused low bit: not canonical (the old re-encode
  // would have silently normalized it; the O(1) tail check rejects it now).
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL.slice(0, -2) + 'J=' } }),
    /must be canonical base64/,
  );

  const gifBase64 = base64Of(GIF_DATA_URL);
  assert.ok(gifBase64.endsWith('w=='), 'fixture should have two pad chars');
  // w(48) -> x(49) sets an unused low bit of the one-byte final quantum.
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: GIF_DATA_URL.slice(0, -3) + 'x==' } }),
    /must be canonical base64/,
  );

  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' + pngBase64.slice(0, -1) } }),
    /must be canonical base64/,
    'length not a multiple of four',
  );
});

test('base64 parser rejects interior padding, URL-safe aliases, whitespace and invalid characters', () => {
  const jpeg = normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/jpeg;base64,/9j/' } });
  assert.equal(jpeg.image.byteLength, 3);
  assert.equal(jpeg.image.dataUrl, 'data:image/jpeg;base64,/9j/');

  const pngBase64 = base64Of(PNG_DATA_URL);
  const plusIndex = pngBase64.indexOf('+');
  assert.ok(plusIndex > 0, 'fixture has a + character for the URL-safe alias check');
  assert.throws(
    () => normalizeVisualCitationPayload({
      image: { dataUrl: 'data:image/png;base64,' + pngBase64.slice(0, plusIndex) + '-' + pngBase64.slice(plusIndex + 1) },
    }),
    /must be canonical base64/,
    "URL-safe '-' must not be accepted as '+'",
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/jpeg;base64,_9j_' } }),
    /must be canonical base64/,
    "URL-safe '_' must not be accepted as '/'",
  );

  const interiorPad = pngBase64.slice(0, 4) + '=' + pngBase64.slice(5);
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' + interiorPad } }),
    /must be canonical base64/,
    "'=' is only valid at the tail",
  );

  const withSpace = pngBase64.slice(0, 4) + ' ' + pngBase64.slice(5);
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' + withSpace } }),
    /must be canonical base64/,
    'whitespace inside the payload is not canonical',
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' + pngBase64.slice(0, 4) + '@' + pngBase64.slice(5) } }),
    /must be canonical base64/,
    'invalid base64 alphabet characters are rejected',
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,@@@@' } }),
    /must be canonical base64/,
  );

  // Header parsing is unchanged after switching from whole-string capture to
  // indexOf(','): the small header still must be one base64 data URL parameter.
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;charset=utf-8;base64,' + pngBase64 } }),
    /exactly one ;base64/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64' } }),
    /must be a base64 data URL/,
  );
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' } }),
    /must not be empty/,
  );
});

test('base64 fast path avoids whole-payload capture and re-encoding source patterns', () => {
  const source = readFileSync(new URL('../../src/visual-citation-bridge.ts', import.meta.url), 'utf8');
  assert.ok(source.includes("const comma = dataUrl.indexOf(',')"), 'payload split must use indexOf(comma)');
  assert.equal(source.includes('([\\s\\S]*)'), false, 'no whole-data-URL capture group');
  assert.equal(source.includes(".toString('base64')"), false, 'no unconditional base64 re-encoding');
  assert.ok(source.includes('base64CharValue'), 'O(1) tail character value lookup exists');
  assert.ok(source.includes('padding === 2 ? 0x0f : 0x03'), 'O(1) tail padding-bit mask exists');
  assert.ok(source.includes("dataUrl: 'data:' + mimeType + ';base64,' + base64"), 'validated payload is reused directly');
});

test('PNG normalization performs zero base64 re-encodes', () => {
  const originalToString = Buffer.prototype.toString;
  let base64Encodes = 0;
  Buffer.prototype.toString = function (this: Buffer, ...args: unknown[]): string {
    if (args[0] === 'base64') base64Encodes += 1;
    return (originalToString as (...a: unknown[]) => string).apply(this, args);
  } as typeof Buffer.prototype.toString;
  try {
    const normalized = normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL } });
    assert.equal(normalized.image.dataUrl, PNG_DATA_URL);
    assert.equal(normalized.image.byteLength, PNG_BYTES.length);
  } finally {
    Buffer.prototype.toString = originalToString;
  }
  assert.equal(base64Encodes, 0, 'normalization must not call decoded.toString(base64)');
});

test('4 MiB cap boundary still validates through the fast path and rejects one byte over', () => {
  const bytes = Buffer.alloc(VISUAL_CITATION_MAX_IMAGE_BYTES);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  const dataUrl = 'data:image/png;base64,' + bytes.toString('base64');
  assert.ok(dataUrl.length <= VISUAL_CITATION_MAX_DATA_URL_CHARS);
  const normalized = normalizeVisualCitationPayload({ image: { dataUrl } });
  assert.equal(normalized.image.byteLength, VISUAL_CITATION_MAX_IMAGE_BYTES);
  assert.equal(normalized.image.dataUrl, dataUrl);

  const tooLarge = Buffer.alloc(VISUAL_CITATION_MAX_IMAGE_BYTES + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(tooLarge, 0);
  assert.throws(
    () => normalizeVisualCitationPayload({ image: { dataUrl: 'data:image/png;base64,' + tooLarge.toString('base64') } }),
    /exceeds the 4194304-byte cap/,
  );
});
