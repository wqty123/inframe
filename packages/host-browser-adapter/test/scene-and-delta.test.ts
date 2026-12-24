import test from 'node:test';
import assert from 'node:assert/strict';
import type { ISceneGraphProvider, SceneQueryContext, VisualEntityCandidate } from '@inframe/core-types';
import {
  BrowserDomSceneProvider,
  BrowserDomTextSurface,
  DomActionError,
  DomDeltaError,
  DomSnapshotState,
  applyDomSnapshotDelta,
  createDomTextReplaceAction,
  domBlockKind,
  type DomBlockNode,
  type DomSnapshot,
} from '../src/index.js';
import { TransactionCoordinator, type LedgerEntry, type LedgerStore } from '@inframe/ledger-store';

function makeSnapshot(overrides: Partial<DomSnapshot> = {}): DomSnapshot {
  return {
    surfaceId: 'tab_1',
    url: 'https://arxiv.org/html/2501.00001',
    title: 'Attention Paper',
    generation: 3,
    viewport: { width: 1440, height: 900 },
    blocks: [
      { ref: 'b1', selector: '#sec1-p1', tagName: 'p', text: 'Original English paragraph.', rect: { x: 120, y: 180, width: 520, height: 60 } },
      { ref: 'b2', selector: '#eq1', tagName: 'div', text: 'W(r,t) = alpha * dwell', rect: { x: 120, y: 260, width: 320, height: 40 }, isCode: true },
      { ref: 'b3', selector: '#submit', tagName: 'button', text: 'Submit', rect: { x: 700, y: 500, width: 90, height: 32 } },
      { ref: 'b4', selector: '#pw', tagName: 'input', text: 'hunter2', rect: { x: 120, y: 600, width: 200, height: 28 }, isPassword: true },
      { ref: 'b5', selector: '#note', tagName: 'textarea', text: 'draft note', rect: { x: 120, y: 640, width: 300, height: 60 }, isEditable: true },
      { ref: 'b6', selector: '#off', tagName: 'p', text: 'off-screen paragraph', rect: { x: 120, y: 1200, width: 200, height: 40 } },
    ],
    ...overrides,
  };
}

const QUERY: SceneQueryContext = {
  appId: 'dsh-browser',
  windowHandle: 'tab_1',
  viewport: { x: 0, y: 0, width: 1440, height: 900 },
  focusPoint: { x: 150, y: 200 },
};

// ------------------------------------------------------------------ snapshot deltas

test('applyDomSnapshotDelta adds, updates and removes blocks without mutating the previous snapshot', () => {
  const prev = makeSnapshot();
  const next = applyDomSnapshotDelta(prev, {
    generation: 4,
    title: 'Attention Paper (v2)',
    viewport: { width: 1280, height: 800 },
    added: [{ ref: 'b7', selector: '#cap', tagName: 'p', text: 'Figure 1 caption', rect: { x: 10, y: 20, width: 100, height: 30 } }],
    updated: [{ ref: 'b1', patch: { text: 'Updated paragraph.', rect: { x: 130, y: 190, width: 500, height: 70 } } }],
    removed: ['b2', 'does-not-exist'],
  });

  assert.equal(next.generation, 4);
  assert.equal(next.title, 'Attention Paper (v2)');
  assert.deepEqual(next.viewport, { width: 1280, height: 800 });
  assert.equal(next.url, prev.url);
  assert.deepEqual(next.blocks.map((b) => b.ref), ['b1', 'b3', 'b4', 'b5', 'b6', 'b7']);
  const b1 = next.blocks.find((b) => b.ref === 'b1')!;
  assert.equal(b1.text, 'Updated paragraph.');
  assert.deepEqual(b1.rect, { x: 130, y: 190, width: 500, height: 70 });
  assert.equal(b1.selector, '#sec1-p1');

  // previous snapshot untouched, and the returned blocks are copies
  assert.equal(prev.generation, 3);
  assert.equal(prev.blocks.find((b) => b.ref === 'b1')!.text, 'Original English paragraph.');
  b1.rect.x = 999;
  assert.equal(next.blocks.find((b) => b.ref === 'b8' || b.ref === 'b1')!.rect.x, 999);
  assert.equal(prev.blocks.find((b) => b.ref === 'b1')!.rect.x, 120);
});

test('applyDomSnapshotDelta treats added refs as upserts and replaceAll as a full replacement', () => {
  const prev = makeSnapshot();
  const upsert = applyDomSnapshotDelta(prev, {
    generation: 4,
    added: [{ ref: 'b1', selector: '#sec1-p1', tagName: 'p', text: 'Replaced via add', rect: { x: 1, y: 2, width: 3, height: 4 } }],
  });
  assert.equal(upsert.blocks.length, prev.blocks.length);
  assert.equal(upsert.blocks.find((b) => b.ref === 'b1')!.text, 'Replaced via add');

  const nav = applyDomSnapshotDelta(prev, {
    generation: 5,
    replaceAll: true,
    url: 'https://arxiv.org/html/2501.00002',
    title: 'Next Paper',
    added: [{ ref: 'n1', selector: 'h1', tagName: 'h1', text: 'Next Paper', rect: { x: 0, y: 0, width: 400, height: 48 } }],
  });
  assert.deepEqual(nav.blocks.map((b) => b.ref), ['n1']);
  assert.equal(nav.url, 'https://arxiv.org/html/2501.00002');
  assert.equal(nav.title, 'Next Paper');
  assert.equal(nav.viewport.width, 1440, 'omitted viewport keeps the previous one');
});

test('applyDomSnapshotDelta rejects stale, non-monotonic or malformed deltas', () => {
  const prev = makeSnapshot({ generation: 5 });
  for (const gen of [5, 4, 0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => applyDomSnapshotDelta(prev, { generation: gen }),
      (err: unknown) => err instanceof DomDeltaError && err.code === 'DOM_DELTA_STALE_GENERATION',
      `generation ${String(gen)} must be rejected`,
    );
  }
  assert.throws(
    () => applyDomSnapshotDelta(prev, { generation: 6, added: 'nope' as unknown as DomBlockNode[] }),
    (err: unknown) => err instanceof DomDeltaError && err.code === 'DOM_DELTA_INVALID',
  );
});

test('DomSnapshotState applies monotonic deltas and clones its initial snapshot', () => {
  const initial = makeSnapshot();
  const state = new DomSnapshotState(initial);
  initial.blocks[0].text = 'mutated externally';
  assert.equal(state.snapshot.blocks[0].text, 'Original English paragraph.');

  state.apply({ generation: 4, removed: ['b6'] });
  state.apply({ generation: 5, updated: [{ ref: 'b3', patch: { text: 'Send' } }] });
  assert.equal(state.generation, 5);
  assert.equal(state.snapshot.blocks.some((b) => b.ref === 'b6'), false);
  assert.equal(state.snapshot.blocks.find((b) => b.ref === 'b3')!.text, 'Send');
  assert.throws(() => state.apply({ generation: 5 }), DomDeltaError);
});

test('BrowserDomTextSurface.applyDelta keeps rollback bookkeeping aligned with the document', async () => {
  const surface = new BrowserDomTextSurface(makeSnapshot());
  const l3 = await surface.write('b1', '中文段落', { depth: 3, fitBox: true });
  assert.equal(l3.ok, true);

  // same URL: original for b1 survives an incremental delta, b2's original is dropped once removed
  await surface.write('b2', '公式', { depth: 3, fitBox: true });
  surface.applyDelta({ generation: 4, removed: ['b2'], updated: [{ ref: 'b1', patch: { rect: { x: 130, y: 190, width: 500, height: 60 } } }] });
  assert.equal(surface.generation, 4);
  assert.equal((await surface.read('b1')).text, '中文段落');
  assert.equal((await surface.read('b1')).text === 'Original English paragraph.', false);
  assert.equal(surface.rollbackAll(), 1, 'only b1 is still rollback-able');
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');

  // URL change (navigation): captured originals are dropped, rollbackAll does nothing
  await surface.write('b1', '再次翻译', { depth: 3, fitBox: true });
  surface.applyDelta({
    generation: 5,
    replaceAll: true,
    url: 'https://example.com/other',
    added: [{ ref: 'b1', selector: '#x', tagName: 'p', text: 'Brand new page', rect: { x: 0, y: 0, width: 200, height: 40 } }],
  });
  assert.equal(surface.url, 'https://example.com/other');
  assert.equal(surface.rollbackAll(), 0);
  assert.equal((await surface.read('b1')).text, 'Brand new page');
});

test('BrowserDomTextSurface exposes generation, url and block lookups', () => {
  const surface = new BrowserDomTextSurface(makeSnapshot());
  assert.equal(surface.generation, 3);
  assert.equal(surface.url, 'https://arxiv.org/html/2501.00001');
  assert.equal(surface.getBlock('b3')?.selector, '#submit');
  assert.equal(surface.getBlock('missing'), null);
});

// ------------------------------------------------------------------ scene graph provider

test('domBlockKind maps control and media tags to coarse entity kinds', () => {
  assert.equal(domBlockKind({ tagName: 'button' }), 'ui_control');
  assert.equal(domBlockKind({ tagName: 'INPUT' }), 'ui_control');
  assert.equal(domBlockKind({ tagName: 'a' }), 'ui_control');
  assert.equal(domBlockKind({ tagName: 'img' }), 'image_region');
  assert.equal(domBlockKind({ tagName: 'SVG' }), 'image_region');
  assert.equal(domBlockKind({ tagName: 'p' }), 'text_block');
  assert.equal(domBlockKind({ tagName: 'div' }), 'text_block');
  assert.equal(domBlockKind({ tagName: 'span' }), 'text_block');
});

test('BrowserDomSceneProvider.supports checks snapshot, app id, window handle and viewport', () => {
  let snapshot: DomSnapshot | null = makeSnapshot();
  const provider = new BrowserDomSceneProvider({ getSnapshot: () => snapshot, appIds: ['dsh-browser'], now: () => 4242 });
  assert.equal(provider.source, 'dom_a11y');
  assert.equal(provider.priority, 80);
  assert.equal(provider.supports(QUERY), true);
  assert.equal(provider.supports({ ...QUERY, appId: 'photoshop' }), false);
  assert.equal(provider.supports({ ...QUERY, windowHandle: 'tab_2' }), false);
  assert.equal(provider.supports({ ...QUERY, windowHandle: undefined }), true);
  assert.equal(provider.supports({ ...QUERY, viewport: { x: 0, y: 0, width: 0, height: 900 } }), false);

  snapshot = null;
  assert.equal(provider.supports(QUERY), false);
});

test('BrowserDomSceneProvider.extractCandidates maps DOM blocks to scene candidates with filters', async () => {
  const provider: ISceneGraphProvider = new BrowserDomSceneProvider({
    getSnapshot: () => makeSnapshot(),
    now: () => 4_242,
    maxLabelLength: 12,
  });

  const snapshot = await provider.extractCandidates(QUERY);
  assert.equal(snapshot.source, 'dom_a11y');
  assert.equal(snapshot.capturedAtMonotonicMs, 4_242);
  assert.deepEqual(
    snapshot.candidates.map((c) => c.id),
    ['b1', 'b2', 'b3', 'b4', 'b5'],
    'off-screen block b6 is dropped',
  );

  const p = snapshot.candidates[0];
  assert.equal(p.kind, 'text_block');
  assert.equal(p.nativeRef, '#sec1-p1');
  assert.deepEqual(p.box, { x: 120, y: 180, width: 520, height: 60 });
  assert.deepEqual(p.attributes, ['p']);
  assert.equal(p.prior, 1, 'focus point is inside b1');

  const code = snapshot.candidates[1];
  assert.equal(code.kind, 'text_block');
  assert.deepEqual(code.attributes, ['div', 'code']);
  assert.equal(code.label, 'W(r,t) = al…');
  assert.equal(code.prior, 0.8);

  const button = snapshot.candidates[2];
  assert.equal(button.kind, 'ui_control');
  assert.deepEqual(button.attributes, ['button']);

  const password = snapshot.candidates[3];
  assert.equal(password.kind, 'ui_control');
  assert.deepEqual(password.attributes, ['input', 'password']);

  const editable = snapshot.candidates[4];
  assert.equal(editable.kind, 'ui_control');
  assert.deepEqual(editable.attributes, ['textarea', 'editable']);
  assert.equal(editable.label, 'draft note');

  // requestedKinds filter
  const onlyControls = await provider.extractCandidates({ ...QUERY, requestedKinds: ['ui_control'] });
  assert.deepEqual(onlyControls.candidates.map((c) => c.id), ['b3', 'b4', 'b5']);

  // viewport filter
  const bottom = await provider.extractCandidates({ ...QUERY, viewport: { x: 0, y: 1100, width: 1440, height: 300 } });
  assert.deepEqual(bottom.candidates.map((c) => c.id), ['b6']);
});

test('BrowserDomSceneProvider throws explicit errors for missing snapshots and unsupported contexts', async () => {
  let snapshot: DomSnapshot | null = null;
  const provider = new BrowserDomSceneProvider({ getSnapshot: () => snapshot });
  await assert.rejects(() => provider.extractCandidates(QUERY), /DOM_SNAPSHOT_UNAVAILABLE/);
  snapshot = makeSnapshot();
  await assert.rejects(
    () => provider.extractCandidates({ ...QUERY, viewport: { x: 0, y: 0, width: 0, height: 0 } }),
    /DOM_SCENE_UNSUPPORTED/,
  );
  // no appIds configured: any app is served
  const anyApp = new BrowserDomSceneProvider({ getSnapshot: () => snapshot });
  const result = await anyApp.extractCandidates({ ...QUERY, appId: 'chrome', windowHandle: undefined });
  assert.equal(result.candidates.length, 5);
  const typed: readonly VisualEntityCandidate[] = result.candidates;
  assert.equal(typed[0].id, 'b1');
});

// ------------------------------------------------------------------ reversible DOM write action

function makeSurface(): BrowserDomTextSurface {
  return new BrowserDomTextSurface(makeSnapshot());
}

test('createDomTextReplaceAction prepares, commits and rolls back a DOM text replacement', async () => {
  const surface = makeSurface();
  const action = createDomTextReplaceAction(surface, 'b1', '中文段落', {
    sessionId: 'sess_1',
    actionId: 'act_dom_1',
    anchorFingerprint: 'fp_b1',
  });
  assert.equal(action.metadata.actionId, 'act_dom_1');
  assert.equal(action.metadata.kind, 'dom_text_replace');
  assert.equal(action.metadata.sessionId, 'sess_1');
  assert.equal(action.metadata.anchorFingerprint, 'fp_b1');

  await action.prepare();
  const payload = await action.commit();
  assert.deepEqual(payload, {
    ref: 'b1',
    selector: '#sec1-p1',
    generation: 3,
    depthUsed: 3,
    changed: true,
  });
  assert.equal(action.metadata.description, 'Replace DOM text of #sec1-p1');
  assert.equal((await surface.read('b1')).text, '中文段落');

  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
  // rolling back twice is a no-op
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});

test('createDomTextReplaceAction generates a unique default action id and reports no-op replacements', async () => {
  const surface = makeSurface();
  const a1 = createDomTextReplaceAction(surface, 'b1', 'x', { sessionId: 's' });
  const a2 = createDomTextReplaceAction(surface, 'b1', 'y', { sessionId: 's' });
  assert.match(a1.metadata.actionId, /^dom_text_replace:tab_1:b1:/);
  assert.notEqual(a1.metadata.actionId, a2.metadata.actionId);

  const noop = createDomTextReplaceAction(surface, 'b1', 'Original English paragraph.', { sessionId: 's' });
  await noop.prepare();
  assert.equal((await noop.commit()).changed, false);
});

test('createDomTextReplaceAction enforces prepare-before-use and previews idempotently', async () => {
  const surface = makeSurface();
  const action = createDomTextReplaceAction(surface, 'b1', '中文', { sessionId: 's' });
  await assert.rejects(
    () => action.commit(),
    (err: unknown) => err instanceof DomActionError && err.code === 'DOM_ACTION_NOT_PREPARED',
  );
  await assert.rejects(
    () => (action.preview ? action.preview() : Promise.resolve()),
    (err: unknown) => err instanceof DomActionError && err.code === 'DOM_ACTION_NOT_PREPARED',
  );

  await action.prepare();
  await action.preview?.();
  assert.equal((await surface.read('b1')).text, '中文');
  const payload = await action.commit();
  assert.equal(payload.changed, true);
  assert.equal((await surface.read('b1')).text, '中文');
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});

test('createDomTextReplaceAction always fails closed on protected and password targets', async () => {
  const surface = makeSurface();
  const pw = createDomTextReplaceAction(surface, 'b4', 'x', { sessionId: 's' });
  await assert.rejects(
    () => pw.prepare(),
    (err: unknown) => err instanceof DomActionError && err.code === 'POLICY_EXCLUDE_PROTECTED' && /password field/.test(err.message),
  );
  const editable = createDomTextReplaceAction(surface, 'b5', 'x', { sessionId: 's' });
  await assert.rejects(
    () => editable.prepare(),
    (err: unknown) => err instanceof DomActionError && err.code === 'POLICY_EXCLUDE_PROTECTED' && /editable input/.test(err.message),
  );

  // Passing the removed `allowProtected` bypass must not re-enable protected targets at runtime either.
  const disguisedPw = createDomTextReplaceAction(surface, 'b4', 'masked', { sessionId: 's', allowProtected: true } as unknown as Parameters<
    typeof createDomTextReplaceAction
  >[3]);
  await assert.rejects(
    () => disguisedPw.prepare(),
    (err: unknown) => err instanceof DomActionError && err.code === 'POLICY_EXCLUDE_PROTECTED',
  );
  await assert.rejects(
    () => createDomTextReplaceAction(surface, 'b5', 'final note', { sessionId: 's', allowProtected: true } as unknown as Parameters<
      typeof createDomTextReplaceAction
    >[3]).prepare(),
    (err: unknown) => err instanceof DomActionError && err.code === 'POLICY_EXCLUDE_PROTECTED',
  );
  assert.equal((await surface.read('b4')).text, 'hunter2');
  assert.equal((await surface.read('b5')).text, 'draft note');

  // Structural hints are enforced even when the producer omitted isPassword/isEditable flags.
  const unlabeled = new BrowserDomTextSurface({
    ...makeSnapshot(),
    blocks: [
      { ref: 'p1', selector: 'input[type="password"]', tagName: 'input', text: 'secret', rect: { x: 0, y: 0, width: 100, height: 20 } },
      { ref: 'e1', selector: '#draft', tagName: 'textarea', text: 'draft', rect: { x: 0, y: 30, width: 100, height: 20 } },
      { ref: 'e2', selector: '#editable-box[contenteditable="true"]', tagName: 'div', text: 'rich text', rect: { x: 0, y: 60, width: 100, height: 20 } },
    ],
  });
  await assert.rejects(
    () => createDomTextReplaceAction(unlabeled, 'p1', 'x', { sessionId: 's' }).prepare(),
    (err: unknown) => err instanceof DomActionError && err.code === 'POLICY_EXCLUDE_PROTECTED' && /password field/.test(err.message),
  );
  for (const ref of ['e1', 'e2']) {
    await assert.rejects(
      () => createDomTextReplaceAction(unlabeled, ref, 'x', { sessionId: 's' }).prepare(),
      (err: unknown) => err instanceof DomActionError && err.code === 'POLICY_EXCLUDE_PROTECTED' && /editable input/.test(err.message),
    );
  }
  assert.equal((await unlabeled.read('p1')).text, 'secret');
});

test('createDomTextReplaceAction: preview followed by rollback restores the original text', async () => {
  const surface = makeSurface();
  const action = createDomTextReplaceAction(surface, 'b1', '预览译文', { sessionId: 's' });
  await action.prepare();
  await action.preview?.();
  assert.equal((await surface.read('b1')).text, '预览译文');

  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
  // state was cleared, so a second rollback is a harmless no-op
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});

test('createDomTextReplaceAction: failed commit after preview is cleaned up by action rollback', async () => {
  const surface = makeSurface();
  const action = createDomTextReplaceAction(surface, 'b1', '预览后过期', { sessionId: 's' });
  await action.prepare();
  await action.preview?.();
  assert.equal((await surface.read('b1')).text, '预览后过期');
  // generation moves on without re-rendering the block; commit refuses with STALE_GENERATION
  surface.applyDelta({ generation: 4 });
  await assert.rejects(
    () => action.commit(),
    (err: unknown) => err instanceof DomActionError && err.code === 'DOM_ACTION_STALE_GENERATION',
  );
  assert.equal((await surface.read('b1')).text, '预览后过期');
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
  // state cleared: further rollbacks do not touch the DOM
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});

test('createDomTextReplaceAction: TransactionCoordinator preview + stale commit restores original DOM', async () => {
  class GenerationBumpOnPreviewSurface extends BrowserDomTextSurface {
    bumpForText: string | undefined;
    override async write(ref: Parameters<BrowserDomTextSurface['write']>[0], text: string, opts: Parameters<BrowserDomTextSurface['write']>[2]) {
      const result = await super.write(ref, text, opts);
      if (this.bumpForText !== undefined && text === this.bumpForText) {
        this.bumpForText = undefined;
        this.applyDelta({ generation: this.generation + 1 });
      }
      return result;
    }
  }
  const surface = new GenerationBumpOnPreviewSurface(makeSnapshot());
  const entries: LedgerEntry[] = [];
  const appended: LedgerEntry[] = [];
  const ledger: LedgerStore = {
    appendEvent(entry) {
      const saved = { ...entry, id: appended.length + 1 };
      appended.push(saved);
      entries.push(saved);
      return saved;
    },
    upsertSpatialRecall() {},
    lookupSpatialRecall() {
      return null;
    },
    getCachedTransform() {
      return null;
    },
    putCachedTransform() {},
    clearAll() {
      appended.length = 0;
    },
  };
  const coordinator = new TransactionCoordinator(ledger);
  surface.bumpForText = '协调器预览';
  const action = createDomTextReplaceAction(surface, 'b1', '协调器预览', { sessionId: 's1', actionId: 'dom_preview_stale' });
  await assert.rejects(
    () => coordinator.execute(action, true),
    (err: unknown) => err instanceof DomActionError && err.code === 'DOM_ACTION_STALE_GENERATION',
  );
  // preview wrote into the DOM, commit failed, coordinator's cleanup rollback restored the original
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
  assert.equal(appended.length, 0);
  // action state is cleared: another rollback is a no-op
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});

test('createDomTextReplaceAction: commit without preview writes and rolls back normally', async () => {
  const surface = makeSurface();
  const action = createDomTextReplaceAction(surface, 'b1', '仅提交', { sessionId: 's' });
  await action.prepare();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
  const payload = await action.commit();
  assert.equal(payload.changed, true);
  assert.equal((await surface.read('b1')).text, '仅提交');
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});

test('createDomTextReplaceAction: preview write failure that throws still rolls back safely', async () => {
  class ThrowingPreviewSurface extends BrowserDomTextSurface {
    override async write(ref: Parameters<BrowserDomTextSurface['write']>[0], text: string, opts: Parameters<BrowserDomTextSurface['write']>[2]) {
      const result = await super.write(ref, text, opts);
      if (text !== 'Original English paragraph.') throw new Error('surface write threw after applying');
      return result;
    }
  }
  const surface = new ThrowingPreviewSurface(makeSnapshot());
  const action = createDomTextReplaceAction(surface, 'b1', '半途失败', { sessionId: 's' });
  await action.prepare();
  await assert.rejects(async () => {
    await action.preview?.();
  }, /surface write threw after applying/);
  assert.equal((await surface.read('b1')).text, '半途失败');
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
});

test('createDomTextReplaceAction rejects unknown refs and depths beyond the surface maximum at prepare', async () => {
  const surface = makeSurface();
  const missing = createDomTextReplaceAction(surface, 'nope', 'x', { sessionId: 's' });
  await assert.rejects(
    () => missing.prepare(),
    (err: unknown) => err instanceof DomActionError && err.code === 'TEXT_SURFACE_UNSUPPORTED',
  );
  const tooDeep = createDomTextReplaceAction(surface, 'b1', 'x', { sessionId: 's', depth: 4 });
  await assert.rejects(
    () => tooDeep.prepare(),
    (err: unknown) => err instanceof DomActionError && err.code === 'DEPTH_UNSUPPORTED',
  );
  // explicit depth 1 is honoured in the commit payload
  const shallow = createDomTextReplaceAction(surface, 'b1', '浅层替换', { sessionId: 's', depth: 1 });
  await shallow.prepare();
  const payload = await shallow.commit();
  assert.equal(payload.depthUsed, 1);
});

test('createDomTextReplaceAction refuses to commit into a newer document generation', async () => {
  const surface = makeSurface();
  const action = createDomTextReplaceAction(surface, 'b1', '旧译文', { sessionId: 's' });
  await action.prepare();
  surface.applyDelta({ generation: 4, updated: [{ ref: 'b1', patch: { text: 'Rerendered original' } }] });
  await assert.rejects(
    () => action.commit(),
    (err: unknown) => err instanceof DomActionError && err.code === 'DOM_ACTION_STALE_GENERATION',
  );
  assert.equal((await surface.read('b1')).text, 'Rerendered original');
});

test('rollback after a generation change is a no-op instead of clobbering the new document', async () => {
  const surface = makeSurface();
  const action = createDomTextReplaceAction(surface, 'b1', '旧译文', { sessionId: 's' });
  await action.prepare();
  await action.commit();
  surface.applyDelta({ generation: 4, updated: [{ ref: 'b1', patch: { text: 'New content' } }] });
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'New content');
  // and a later rollback on the same generation is harmless too
  await action.rollback();
  assert.equal((await surface.read('b1')).text, 'New content');
});

test('DOM replace actions integrate with TransactionCoordinator and roll back LIFO', async () => {
  const surface = makeSurface();
  const entries: LedgerEntry[] = [];
  const ledger: LedgerStore = {
    appendEvent(entry) {
      const saved = { ...entry, id: entries.length + 1 };
      entries.push(saved);
      return saved;
    },
    upsertSpatialRecall() {},
    lookupSpatialRecall() {
      return null;
    },
    getCachedTransform() {
      return null;
    },
    putCachedTransform() {},
    clearAll() {
      entries.length = 0;
    },
  };
  const coordinator = new TransactionCoordinator(ledger);
  const first = createDomTextReplaceAction(surface, 'b1', '第一段译文', { sessionId: 's1', actionId: 'dom_1', anchorFingerprint: 'fp_b1' });
  const second = createDomTextReplaceAction(surface, 'b3', '提交', { sessionId: 's1', actionId: 'dom_2', anchorFingerprint: 'fp_b3' });

  const record1 = await coordinator.execute(first);
  const record2 = await coordinator.execute(second);
  assert.equal(record1.state, 'committed');
  assert.equal(record2.state, 'committed');
  assert.equal((await surface.read('b1')).text, '第一段译文');
  assert.equal((await surface.read('b3')).text, '提交');
  assert.equal(entries.filter((e) => e.kind === 'action_exec').length, 2);
  assert.equal(entries[0].payload.kind, 'dom_text_replace');
  assert.equal(entries[0].anchorFingerprint, 'fp_b1');

  const report = await coordinator.rollbackAll();
  assert.deepEqual(report.succeededIds, ['dom_2', 'dom_1']);
  assert.equal(report.failed.length, 0);
  assert.equal((await surface.read('b3')).text, 'Submit');
  assert.equal((await surface.read('b1')).text, 'Original English paragraph.');
  assert.equal(entries.filter((e) => e.kind === 'action_exec' && e.payload.state === 'rolled_back').length, 2);
});

test('TransactionCoordinator leaves text untouched when a DOM action is refused at prepare', async () => {
  const surface = makeSurface();
  let appended = 0;
  const ledger = {
    appendEvent(entry: Omit<LedgerEntry, 'id'>) {
      appended += 1;
      return { ...entry, id: appended };
    },
    upsertSpatialRecall() {},
    lookupSpatialRecall: () => null,
    getCachedTransform: () => null,
    putCachedTransform() {},
    clearAll() {},
  } as LedgerStore;
  const coordinator = new TransactionCoordinator(ledger);
  const pw = createDomTextReplaceAction(surface, 'b4', 'x', { sessionId: 's' });
  await assert.rejects(() => coordinator.execute(pw), /POLICY_EXCLUDE_PROTECTED/);
  assert.equal((await surface.read('b4')).text, 'hunter2');
  assert.equal(appended, 0, 'refused actions must not reach the ledger');
});
