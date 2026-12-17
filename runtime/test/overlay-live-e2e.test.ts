/**
 * Live issue #35 desktop E2E: real daemon overlay + two real top-level
 * windows + live `anchor/snapshot` Z-order/foreground + on-screen pixels.
 *
 * Run with `INFRAME_NATIVE_E2E=1 npm test` after building
 * `native/win-layer1` (`cargo build --bins`).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NativeLayer1Client,
  NativeOverlaySyncer,
  ReferenceFusion,
  contrastRatio,
  derivePaperTheme,
  placeInMargin,
  surfaceSnapshotFromNative,
} from '../src/index.js';
import type { PaperAdaptiveHint, PaintOp, SceneCandidate } from '../src/index.js';

const enabled = process.env['INFRAME_NATIVE_E2E'] === '1';
type Upsert = Extract<PaintOp, { op: 'upsert' }>;

interface FixtureReady {
  event: 'ready';
  host: number;
  other: number;
  foreground: number;
  hostRect: { x: number; y: number; width: number; height: number };
  otherRect: { x: number; y: number; width: number; height: number };
}

class Fixture {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly lines: AsyncIterableIterator<string>;

  constructor(path: string) {
    this.proc = spawn(path, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.lines = createInterface({ input: this.proc.stdout })[Symbol.asyncIterator]() as AsyncIterableIterator<string>;
  }

  async next(): Promise<Record<string, unknown>> {
    const { value, done } = await this.lines.next();
    if (done) throw new Error('anchor fixture closed stdout');
    return JSON.parse(value) as Record<string, unknown>;
  }

  async ready(): Promise<FixtureReady> {
    const first = await this.next();
    assert.equal(first['event'], 'ready');
    return first as unknown as FixtureReady;
  }

  async cmd(line: string): Promise<Record<string, unknown>> {
    this.proc.stdin.write(`${line}\n`);
    const ack = await this.next();
    assert.equal(ack['ok'], true, `fixture rejected "${line}": ${JSON.stringify(ack)}`);
    return ack;
  }

  kill(): void {
    try {
      this.proc.stdin.write('quit\n');
    } catch {
      /* already gone */
    }
    this.proc.kill();
  }
}

interface RGB {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const near = (a: RGB, b: readonly [number, number, number], tol = 7): boolean =>
  Math.abs(a.r - b[0]) <= tol && Math.abs(a.g - b[1]) <= tol && Math.abs(a.b - b[2]) <= tol;

describe('issue #35 live desktop anchoring + paper rendering', { skip: !enabled }, () => {
  it('hides an anchored annotation in one sync batch on foreground switch, clips occlusion and follows moves', async (t) => {
    const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const daemon = join(root, 'native/win-layer1/target/debug/win-layer1.exe');
    const fixturePath = join(root, 'native/win-layer1/target/debug/inframe-anchor-fixture.exe');
    assert.ok(existsSync(daemon), `missing daemon binary: ${daemon}`);
    assert.ok(existsSync(fixturePath), `missing anchor fixture: ${fixturePath}`);

    const fixture = new Fixture(fixturePath);
    const client = new NativeLayer1Client({ binaryPath: daemon, defaultTimeoutMs: 20_000 });
    let syncer: NativeOverlaySyncer | undefined;
    try {
      const ready = await fixture.ready();
      const host = ready.host;
      const other = ready.other;
      assert.equal(ready.foreground, host, 'fixture host must start foreground');

      client.start();
      const init = await client.init({
        capabilities: { overlay: true, capture: true, uia: false, hotkey: false, ocr: false, input: false, actions: false, ai: false },
        // Keep the overlay capturable so we can prove on-screen pixels change.
        overlay: { excludeFromCapture: false, visible: true },
      });
      const overlay = init.overlay;
      assert.ok(overlay, 'overlay initialized');
      assert.equal(overlay.chromeFree, true, 'DWM chrome-free attributes must be applied');
      assert.equal(overlay.baseStyle & 0x00c00000, 0, 'base style must not contain a caption/frame');
      assert.equal(overlay.exStyle & 0x00080000, 0x00080000, 'layered');
      assert.equal(overlay.exStyle & 0x00000020, 0x00000020, 'transparent click-through');
      assert.equal(overlay.exStyle & 0x08000000, 0x08000000, 'no-activate');

      // Live snapshot must include the full Z-order list, with the daemon's own
      // topmost overlay filtered out so it never occludes the host surface.
      const liveSnap = await client.anchorSnapshot(host, 'on_foreground');
      assert.equal(liveSnap.foregroundHwnd, host);
      assert.ok(liveSnap.windows.some((w) => w.hwnd === host), 'host in live Z-order snapshot');
      assert.ok(liveSnap.windows.some((w) => w.hwnd === other), 'other window in live Z-order snapshot');
      assert.equal(liveSnap.windows.some((w) => w.hwnd === overlay.hwnd), false, 'daemon overlay must be excluded from its own snapshot');
      assert.ok(liveSnap.windows.find((w) => w.hwnd === host)!.zOrder < liveSnap.windows.find((w) => w.hwnd === other)!.zOrder, 'foreground host is above other');

      const pageBg = [250, 246, 238] as const;
      const style: PaperAdaptiveHint = {
        adaptive: true,
        background: [pageBg[0], pageBg[1], pageBg[2]],
        margins: { left: 180, right: 40, top: 80, bottom: 60 },
      };
      const anchor = { hwnd: host, space: 'client_px' as const, rect: { x: 30, y: 40, width: 200, height: 70 } };
      const note: Upsert = {
        op: 'upsert',
        id: 'note',
        rect: anchor.rect,
        kind: 'callout',
        content: '这里没看懂',
        anchor,
        style,
      };
      // Derived plate: 6% blend of page background toward the WCAG-AA dark ink.
      const plate = [236, 233, 226] as const;
      const screenRect = { x: ready.hostRect.x + 30, y: ready.hostRect.y + 40, width: 200, height: 70 };
      const samplePoint = { x: screenRect.x + 14, y: screenRect.y + screenRect.height - 12 };

      const capture = async (x: number, y: number): Promise<RGB> => {
        const shot = await client.snapshot({ mode: 'primary', includePixels: true, timeoutMs: 8000 });
        assert.ok(shot.pixelsBase64, 'capture returned pixels');
        assert.equal(shot.frame.pixelFormat, 'bgra8');
        const raw = Buffer.from(shot.pixelsBase64, 'base64');
        assert.equal(raw.length, shot.frame.width * shot.frame.height * 4);
        const off = (y * shot.frame.width + x) * 4;
        return { b: raw[off]!, g: raw[off + 1]!, r: raw[off + 2]! };
      };
      const waitForPixel = async (
        point: { x: number; y: number },
        target: readonly [number, number, number],
        label: string,
      ): Promise<RGB> => {
        let last: RGB = { r: -1, g: -1, b: -1 };
        for (let i = 0; i < 5; i++) {
          last = await capture(point.x, point.y);
          if (near(last, target)) return last;
          await new Promise((r) => setTimeout(r, 70));
        }
        assert.fail(`${label}: pixel (${point.x},${point.y}) = rgb(${last.r},${last.g},${last.b}) never matched rgb(${target.join(',')})`);
      };

      syncer = new NativeOverlaySyncer(client);
      const firstSync = await syncer.sync([note], surfaceSnapshotFromNative(await client.anchorSnapshot(host, 'on_foreground')));
      assert.deepEqual(firstSync.batch.map((o) => o.op === 'upsert' ? o.id : o.op), ['note']);
      assert.deepEqual(firstSync.visible[0]!.rect, screenRect);
      assert.equal((await client.overlayBounds()).activeOps, 1);
      // On-screen proof: paper-matched plate with no legacy dark/blue card edge.
      const shown = await waitForPixel(samplePoint, plate, 'paper callout visible');
      const leftEdge = await capture(screenRect.x + 2, screenRect.y + screenRect.height / 2);
      assert.ok(near(leftEdge, plate), `left edge ${JSON.stringify(leftEdge)} must be borderless plate, not a frame`);
      assert.ok(!near(leftEdge, [90, 170, 255], 40), 'legacy blue border leaked into paper callout');
      t.diagnostic(`INFRAME_OVERLAY_LIVE_SHOW pixel=rgb(${shown.r},${shown.g},${shown.b}) plate=rgb(${plate.join(',')})`);

      // ---- Alt+Tab-like foreground switch: hide within one sync batch ----
      const ackOther = await fixture.cmd('focus other');
      assert.equal(ackOther['foreground'], other);
      const switchedAt = performance.now();
      const offSnap = await client.anchorSnapshot(host, 'on_foreground');
      assert.equal(offSnap.foregroundHwnd, other, 'OS foreground switched to other window');
      assert.equal(offSnap.target.anchoredVisible, false);
      const hideBatch = await syncer.sync([note], surfaceSnapshotFromNative(offSnap));
      const hideMs = performance.now() - switchedAt;
      assert.deepEqual(hideBatch.hiddenIds, ['note']);
      assert.deepEqual(hideBatch.batch, [{ op: 'remove', id: 'note' }], 'hide must be a single remove batch');
      assert.equal((await client.overlayBounds()).activeOps, 0);
      // Pixel reverts to the host page background now that the callout is gone.
      const hidden = await waitForPixel(samplePoint, pageBg, 'callout hidden after foreground switch');
      assert.ok(hideMs < 100, `hide round-trip took ${hideMs.toFixed(1)}ms (single sync cycle budget)`);
      t.diagnostic(`INFRAME_OVERLAY_ALT_TAB_HIDE hide_ms=${hideMs.toFixed(2)} pixel=rgb(${hidden.r},${hidden.g},${hidden.b}) active_ops=0`);

      // ---- switch back: restore at the identical surface rect ----
      await fixture.cmd('focus host');
      const backSnap = await client.anchorSnapshot(host, 'on_foreground');
      assert.equal(backSnap.foregroundHwnd, host);
      const back = await syncer.sync([note], surfaceSnapshotFromNative(backSnap));
      assert.deepEqual(back.hiddenIds, []);
      assert.deepEqual(back.visible[0]!.rect, screenRect);
      assert.equal(back.batch.length, 1);
      assert.equal(back.batch[0]!.op, 'upsert');
      assert.equal((await client.overlayBounds()).activeOps, 1);
      await waitForPixel(samplePoint, plate, 'callout restored on return');

      // ---- partial occlusion: real other window above host clips the callout ----
      await fixture.cmd('move other 200 100 60 200');
      await fixture.cmd('raise other');
      const occlusionSnap = await client.anchorSnapshot(host, 'follow_surface');
      assert.equal(occlusionSnap.foregroundHwnd, host, 'host stays foreground while a topmost window overlaps');
      assert.ok(occlusionSnap.windows.find((w) => w.hwnd === other)!.zOrder < occlusionSnap.windows.find((w) => w.hwnd === host)!.zOrder, 'other is above host');
      const clipped = await syncer.sync([note], surfaceSnapshotFromNative(occlusionSnap, 'follow_surface'));
      assert.deepEqual(clipped.visible.map((o) => o.id), ['note#0', 'note#1']);
      assert.deepEqual(clipped.visible.map((o) => [o.rect.x, o.rect.width]), [[110, 90], [260, 50]]);
      assert.equal(clipped.visible.reduce((sum, o) => sum + o.rect.width * o.rect.height, 0), 200 * 70 - 60 * 70);
      assert.equal((await client.overlayBounds()).activeOps, 2);
      // Unoccluded left piece remains paper plate; covered middle pixel is the occluder's blue.
      const leftPiece = await capture(samplePoint.x, samplePoint.y);
      assert.ok(near(leftPiece, plate), `unoccluded piece must still show paper plate, got ${JSON.stringify(leftPiece)}`);
      const coveredPoint = { x: 200 + 30, y: samplePoint.y };
      const coveredPixel = await waitForPixel(coveredPoint, [205, 220, 240], 'occluder covers middle of callout');
      t.diagnostic(`INFRAME_OVERLAY_OCCLUSION pieces=2 left_piece=rgb(${leftPiece.r},${leftPiece.g},${leftPiece.b}) covered=rgb(${coveredPixel.r},${coveredPixel.g},${coveredPixel.b})`);

      // ---- occluder moves away: stale piece ids removed and full callout restored in one batch ----
      await fixture.cmd('lower other');
      await fixture.cmd('move other 520 80 260 200');
      const openSnap = await client.anchorSnapshot(host, 'follow_surface');
      const reopened = await syncer.sync([note], surfaceSnapshotFromNative(openSnap, 'follow_surface'));
      const batchIds = reopened.batch.map((o) => (o.op === 'upsert' ? o.id : o.op === 'remove' ? `remove:${o.id}` : o.op));
      assert.deepEqual(batchIds.sort(), ['note', 'remove:note#0', 'remove:note#1']);
      assert.equal((await client.overlayBounds()).activeOps, 1);

      // ---- window drag: annotation follows the host client rect ----
      await fixture.cmd('move host 120 140 360 240');
      const movedSnap = await client.anchorSnapshot(host, 'follow_surface');
      const moved = await syncer.sync([note], surfaceSnapshotFromNative(movedSnap, 'follow_surface'));
      assert.deepEqual(moved.visible[0]!.rect, { x: 150, y: 180, width: 200, height: 70 });
      assert.equal((await client.overlayBounds()).activeOps, 1);
      const movedPixel = await waitForPixel(samplePoint, plate, 'annotation follows moved host');
      t.diagnostic(`INFRAME_OVERLAY_MOVE_FOLLOW rect=150,180,200,70 pixel=rgb(${movedPixel.r},${movedPixel.g},${movedPixel.b})`);

      // ---- minimize: annotation hidden; restore brings it back ----
      await fixture.cmd('minimize host');
      await new Promise((r) => setTimeout(r, 150));
      const minSnap = await client.anchorSnapshot(host, 'follow_surface');
      assert.equal(minSnap.target.minimized, true);
      const minimized = await syncer.sync([note], surfaceSnapshotFromNative(minSnap, 'follow_surface'));
      assert.deepEqual(minimized.hiddenIds, ['note']);
      assert.equal((await client.overlayBounds()).activeOps, 0);
      await fixture.cmd('restore host');
      await fixture.cmd('focus host');
      const restoredSnap = await client.anchorSnapshot(host, 'follow_surface');
      const restored = await syncer.sync([note], surfaceSnapshotFromNative(restoredSnap, 'follow_surface'));
      assert.equal(restored.hiddenIds.length, 0);
      assert.equal((await client.overlayBounds()).activeOps, 1);

      const finalInfo = await client.overlayBounds();
      assert.equal(finalInfo.chromeFree, true);
      await syncer.clear();
      assert.equal((await client.overlayBounds()).activeOps, 0);
    } finally {
      try {
        await syncer?.clear();
      } catch {
        /* best effort */
      }
      try {
        await client.shutdown();
      } catch {
        /* best effort */
      }
      fixture.kill();
    }
  });

  it('resolves 这里没看懂 at the t_word-200ms gaze fixation and paints a page-matched explanation in the margin', async (t) => {
    const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const daemon = join(root, 'native/win-layer1/target/debug/win-layer1.exe');
    const fixturePath = join(root, 'native/win-layer1/target/debug/inframe-anchor-fixture.exe');
    assert.ok(existsSync(daemon), `missing daemon binary: ${daemon}`);
    assert.ok(existsSync(fixturePath), `missing anchor fixture: ${fixturePath}`);

    const fixture = new Fixture(fixturePath);
    const client = new NativeLayer1Client({ binaryPath: daemon, defaultTimeoutMs: 20_000 });
    try {
      await fixture.ready();
      const moved = await fixture.cmd('move host 80 80 560 320');
      const hostRect = moved['rect'] as { x: number; y: number; width: number; height: number };
      assert.deepEqual(hostRect, { x: 80, y: 80, width: 560, height: 320 });

      client.start();
      await client.init({
        capabilities: { overlay: true, capture: true, uia: false, hotkey: false, ocr: false, input: false, actions: false, ai: false },
        overlay: { excludeFromCapture: false, visible: true },
      });

      // Page candidates in screen space, as reported by observe (UIA/SAM).
      const candidates: readonly SceneCandidate[] = [
        { id: 'p1', kind: 'paragraph', label: '段落 A', box: { x: hostRect.x + 220, y: hostRect.y + 120, width: 150, height: 60 } },
        { id: 'f1', kind: 'formula', label: '公式 E=mc²', box: { x: hostRect.x + 400, y: hostRect.y + 120, width: 150, height: 60 } },
      ];
      const paragraph = candidates[0]!;
      const formula = candidates[1]!;
      const center = (r: { x: number; y: number; width: number; height: number }) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      const pCenter = center(paragraph.box);
      const fCenter = center(formula.box);

      // Deterministic ASR word timings (a real sherpa-onnx word stream is covered
      // by asr-sherpa-live-e2e.test.ts) plus real gaze samples: the fixation at
      // t_word - 200ms (= 1000ms) targets the formula, while earlier and later
      // fixations must not leak into the word window (`这里` spans 1000–1200ms,
      // so the gaze pinned at 1000ms is the word's leading edge).
      const word = { word: '这里', startMs: 1000, endMs: 1200 };
      const fusion = new ReferenceFusion()
        .pushGaze({ ts: 850, x: pCenter.x, y: pCenter.y, confidence: 0.9, sigmaPx: 14 })
        .pushGaze({ ts: 1000, x: fCenter.x, y: fCenter.y, confidence: 0.95, sigmaPx: 12 })
        .pushGaze({ ts: 1300, x: hostRect.x + 120, y: hostRect.y + 260, confidence: 0.9, sigmaPx: 10 });
      assert.equal(fusion.gazeAtWord(word)!.ts, 1000, 'gaze must be pinned to t_word - 200ms');
      const resolved = fusion.resolve('这里没看懂', word, candidates);
      assert.equal(resolved.target!.id, 'f1');
      assert.equal(resolved.method, 'gaze');

      // Paper theme from the sampled page background/margins (observe output).
      const pageBg = [250, 246, 238] as const;
      const margins = { left: 200, right: 80, top: 80, bottom: 60 };
      const contentSize = { width: 170, height: 64 };
      const theme = derivePaperTheme(
        { background: [pageBg[0], pageBg[1], pageBg[2]], margins },
        contentSize,
      );
      assert.equal(theme.placement, 'left_margin');
      assert.ok(theme.contrastRatio >= 4.5, `paper contrast ${theme.contrastRatio} below WCAG AA`);
      const parseRgb = (css: string): readonly [number, number, number] => {
        const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(css);
        assert.ok(m, `unparsable css color ${css}`);
        return [Number(m[1]), Number(m[2]), Number(m[3])];
      };
      const themeBg = parseRgb(theme.background);
      const themeFg = parseRgb(theme.foreground);
      assert.ok(contrastRatio(themeBg, themeFg) >= 4.5);
      assert.deepEqual(themeBg, [236, 233, 226]);
      assert.deepEqual(themeFg, [17, 24, 39]);

      const placed = placeInMargin(formula.box, contentSize, margins);
      assert.deepEqual(placed, { x: hostRect.x + 400 - 200 + 8, y: hostRect.y + 120, width: 170, height: 64 });
      assert.ok(placed.x >= hostRect.x && placed.x + placed.width <= hostRect.x + hostRect.width, 'explanation stays inside the host page');
      assert.ok(placed.y >= hostRect.y && placed.y + placed.height <= hostRect.y + hostRect.height, 'explanation stays inside the host page');

      await client.applyOverlay([
        {
          op: 'upsert',
          id: 'voice-note',
          rect: placed,
          kind: 'callout',
          content: '这里没看懂',
          style: { adaptive: true, background: [pageBg[0], pageBg[1], pageBg[2]], margins },
        },
      ]);
      assert.equal((await client.overlayBounds()).activeOps, 1);

      const capture = async (x: number, y: number): Promise<RGB> => {
        const shot = await client.snapshot({ mode: 'primary', includePixels: true, timeoutMs: 8000 });
        assert.ok(shot.pixelsBase64, 'capture returned pixels');
        const raw = Buffer.from(shot.pixelsBase64, 'base64');
        const off = (y * shot.frame.width + x) * 4;
        return { b: raw[off]!, g: raw[off + 1]!, r: raw[off + 2]! };
      };
      const samplePoint = { x: placed.x + 14, y: placed.y + placed.height - 12 };
      let explanationPixel: RGB = { r: -1, g: -1, b: -1 };
      for (let i = 0; i < 5; i++) {
        explanationPixel = await capture(samplePoint.x, samplePoint.y);
        if (near(explanationPixel, themeBg)) break;
        await new Promise((r) => setTimeout(r, 70));
      }
      assert.ok(
        near(explanationPixel, themeBg),
        `explanation pixel (${samplePoint.x},${samplePoint.y}) = ${JSON.stringify(explanationPixel)} must equal derived theme background rgb(${themeBg.join(',')})`,
      );
      assert.ok(!near(explanationPixel, [22, 32, 52], 40), 'must not be a legacy dark floating card');
      const pagePixel = await capture(hostRect.x + 20, hostRect.y + 20);
      assert.ok(near(pagePixel, pageBg), `page background pixel ${JSON.stringify(pagePixel)} must stay the paper color`);

      t.diagnostic(
        `INFRAME_ISSUE35_VOICE_PARAGRAPH_E2E target=f1 method=gaze word_end_ms=${word.endMs} gaze_ts=1000 theme_bg=rgb(${themeBg.join(',')}) contrast=${theme.contrastRatio} placed=${placed.x},${placed.y},${placed.width},${placed.height} pixel=rgb(${explanationPixel.r},${explanationPixel.g},${explanationPixel.b}) page=rgb(${pagePixel.r},${pagePixel.g},${pagePixel.b})`,
      );
      await client.applyOverlay([{ op: 'clear_all' }]);
      assert.equal((await client.overlayBounds()).activeOps, 0);
    } finally {
      try {
        await client.shutdown();
      } catch {
        /* best effort */
      }
      fixture.kill();
    }
  });
});
