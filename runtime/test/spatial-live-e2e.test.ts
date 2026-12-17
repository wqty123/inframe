/**
 * Live issue #35 acceptance #5: three consecutive stateful spatial edit rounds
 * (layout → rename → recolor) against a real daemon overlay and real host window.
 *
 * Every round resolves its targets through the stable spatial object graph
 * (never re-observing the screen), emits only the changed overlay ops in a
 * single `overlay/apply` batch, and is proven on screen with sampled pixels.
 *
 * Run with `INFRAME_NATIVE_E2E=1 npm test` after building
 * `native/win-layer1` (`cargo build --bins`).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NativeLayer1Client,
  NativeOverlaySyncer,
  SpatialObjectGraph,
  derivePaperTheme,
  surfaceSnapshotFromNative,
  type PaintOp,
  type PaperAdaptiveHint,
  type Rect,
  type SceneCandidate,
  type SpatialObject,
  type WindowAnchor,
} from '../src/index.js';

const enabled = process.env['INFRAME_NATIVE_E2E'] === '1';
type Upsert = Extract<PaintOp, { op: 'upsert' }>;

interface RGB {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const near = (a: RGB, b: readonly [number, number, number], tol = 7): boolean =>
  Math.abs(a.r - b[0]) <= tol && Math.abs(a.g - b[1]) <= tol && Math.abs(a.b - b[2]) <= tol;

const parseRgb = (css: string): readonly [number, number, number] => {
  const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(css);
  assert.ok(m, `unparsable css color ${css}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
};

function toHexRgb(hex: string): readonly [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `unsupported hex color ${hex}`);
  const n = Number.parseInt(m[1]!, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

const screenRect = (origin: Rect, r: Rect): Rect => ({
  x: origin.x + r.x,
  y: origin.y + r.y,
  width: r.width,
  height: r.height,
});

class HostFixture {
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

  async ready(): Promise<{ host: number; hostRect: Rect }> {
    const first = await this.next();
    assert.equal(first['event'], 'ready');
    return { host: first['host'] as number, hostRect: first['hostRect'] as Rect };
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

const MARGINS = { left: 16, right: 16, top: 16, bottom: 16 } as const;

describe('issue #35 live three-round spatial editing', { skip: !enabled }, () => {
  it('keeps stable object ids across layout → rename → recolor and applies only local diffs to the daemon', async (t) => {
    const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const daemon = join(root, 'native/win-layer1/target/debug/win-layer1.exe');
    const fixturePath = join(root, 'native/win-layer1/target/debug/inframe-anchor-fixture.exe');
    assert.ok(existsSync(daemon), `missing daemon binary: ${daemon}`);
    assert.ok(existsSync(fixturePath), `missing anchor fixture: ${fixturePath}`);

    const fixture = new HostFixture(fixturePath);
    const client = new NativeLayer1Client({ binaryPath: daemon, defaultTimeoutMs: 20_000 });
    let syncer: NativeOverlaySyncer | undefined;
    let daemonPid: number | undefined;
    try {
      const ready = await fixture.ready();
      const host = ready.host;
      const moved = await fixture.cmd('move host 80 80 640 420');
      const hostRect = moved['rect'] as Rect;
      assert.deepEqual(hostRect, { x: 80, y: 80, width: 640, height: 420 });
      await fixture.cmd('focus host');

      client.start();
      daemonPid = client.pid;
      await client.init({
        capabilities: { overlay: true, capture: true, uia: false, hotkey: false, ocr: false, input: false, actions: false, ai: false },
        overlay: { excludeFromCapture: false, visible: true },
      });

      const pageBg = [250, 246, 238] as const;

      const capture = async (x: number, y: number): Promise<RGB> => {
        const shot = await client.snapshot({ mode: 'primary', includePixels: true, timeoutMs: 8000 });
        assert.ok(shot.pixelsBase64, 'capture returned pixels');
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
        for (let i = 0; i < 6; i++) {
          last = await capture(point.x, point.y);
          if (near(last, target)) return last;
          await new Promise((r) => setTimeout(r, 70));
        }
        assert.fail(`${label}: pixel (${point.x},${point.y}) = rgb(${last.r},${last.g},${last.b}) never matched rgb(${target.join(',')})`);
      };

      // One-time observation of three chart objects on the host document.
      const candidates: readonly SceneCandidate[] = [
        { id: 'obs-chart-a', kind: 'chart', label: 'chart A', text: 'chart A', box: { x: 40, y: 48, width: 84, height: 60 } },
        { id: 'obs-chart-b', kind: 'chart', label: 'chart B', text: 'chart B', box: { x: 172, y: 48, width: 84, height: 60 } },
        { id: 'obs-chart-c', kind: 'chart', label: 'chart C', text: 'chart C', box: { x: 304, y: 48, width: 84, height: 60 } },
      ];
      const graph = new SpatialObjectGraph();
      const firstIngest = graph.ingest(candidates);
      assert.equal(firstIngest.added.length, 3);
      const stableIds = graph.snapshot().map((o) => o.id);
      assert.deepEqual(stableIds, ['obj-1', 'obj-2', 'obj-3']);
      const initialBoxes = new Map(graph.snapshot().map((o) => [o.id, { ...o.box }]));

      const anchorFor = (box: Rect): WindowAnchor => ({ hwnd: host, space: 'client_px', rect: box });
      const opsFor = (objects: readonly SpatialObject[]): Upsert[] =>
        objects.map((obj) => {
          const fill = obj.style.fill ? toHexRgb(obj.style.fill) : undefined;
          const style: PaperAdaptiveHint = {
            adaptive: true,
            background: [pageBg[0], pageBg[1], pageBg[2]],
            margins: MARGINS,
            ...(fill ? { fill } : {}),
          };
          return {
            op: 'upsert',
            id: `spatial:${obj.id}`,
            rect: screenRect(hostRect, obj.box),
            kind: 'callout',
            content: `${obj.text}`,
            anchor: anchorFor({ ...obj.box }),
            style,
          };
        });

      const noFillTheme = derivePaperTheme(
        { background: [pageBg[0], pageBg[1], pageBg[2]], margins: MARGINS },
        { width: 84, height: 60 },
      );
      const paperPlate = parseRgb(noFillTheme.background);
      const whitePlate = parseRgb(
        derivePaperTheme(
          { background: [pageBg[0], pageBg[1], pageBg[2]], margins: MARGINS, fill: [255, 255, 255] },
          { width: 84, height: 60 },
        ).background,
      );
      assert.deepEqual(whitePlate, [255, 255, 255]);

      const sync = async (round: string) => {
        const snapshot = surfaceSnapshotFromNative(await client.anchorSnapshot(host, 'follow_surface'), 'follow_surface');
        assert.equal(snapshot.foregroundHwnd, host, `${round}: host must remain foreground`);
        return syncer!.sync(opsFor(graph.snapshot()), snapshot);
      };

      syncer = new NativeOverlaySyncer(client);
      // Baseline: the initial chart row is rendered anchored to the host.
      const baseline = await sync('baseline');
      assert.equal(baseline.batch.length, 3);
      assert.equal((await client.overlayBounds()).activeOps, 3);
      const a0 = screenRect(hostRect, initialBoxes.get('obj-1')!);
      const baselinePixel = await waitForPixel({ x: a0.x + 14, y: a0.y + a0.height - 12 }, paperPlate, 'baseline chart A');
      assert.ok(near(await capture(hostRect.x + 600, hostRect.y + 360), pageBg), 'untouched page stays warm paper');

      // ---- Round 1: "把所有图表排成心形" (layout through the state graph) ----
      const layoutBounds: Rect = { x: 20, y: 20, width: 600, height: 360 };
      const arranged = graph.arrange(stableIds, 'heart', layoutBounds);
      assert.equal(arranged.length, 3);
      assert.deepEqual(graph.snapshot().map((o) => o.id), stableIds, 'layout must keep stable object ids');
      assert.ok(
        arranged.some((o) => o.box.x !== initialBoxes.get(o.id)!.x || o.box.y !== initialBoxes.get(o.id)!.y),
        'heart arrangement must move the charts',
      );
      const round1 = await sync('round1');
      assert.deepEqual(
        round1.batch.map((op) => (op.op === 'upsert' ? op.id : op.op)).sort(),
        ['spatial:obj-1', 'spatial:obj-2', 'spatial:obj-3'],
      );
      assert.equal((await client.overlayBounds()).activeOps, 3);
      const movedA = arranged.find((o) => o.id === 'obj-1')!;
      const movedAScreen = screenRect(hostRect, movedA.box);
      assert.deepEqual(round1.visible.find((o) => o.id === 'spatial:obj-1')!.rect, movedAScreen);
      const round1Pixel = await waitForPixel(
        { x: movedAScreen.x + 14, y: movedAScreen.y + movedAScreen.height - 12 },
        paperPlate,
        'round 1 chart A at heart position',
      );
      // Old A location no longer holds an annotation unless the heart overlaps it; sample the old top-left corner.
      const oldA = await capture(a0.x + 6, a0.y + 6);
      assert.ok(
        near(oldA, pageBg) || arranged.some((o) => screenRect(hostRect, o.box).x <= a0.x + 6 && screenRect(hostRect, o.box).y <= a0.y + 6),
        `old chart A location ${JSON.stringify(oldA)} must not keep a stale callout`,
      );

      // ---- Round 2: "图表名字都改成中文" (stable-id rename, target resolved by kind) ----
      const byKind = graph.resolve({ kind: 'kind', value: 'chart' });
      assert.deepEqual(byKind.map((o) => o.id).sort(), [...stableIds].sort(), 'kind selector must hit the same stable ids');
      const chineseNames = ['图表一', '图表二', '图表三'];
      byKind.forEach((obj, i) => graph.rename(obj.id, chineseNames[i]!));
      const renamedSnapshot = graph.snapshot();
      assert.deepEqual(renamedSnapshot.map((o) => o.id), stableIds);
      assert.deepEqual(renamedSnapshot.map((o) => o.text), ['图表一', '图表二', '图表三']);
      for (const obj of renamedSnapshot) {
        assert.deepEqual(obj.box, arranged.find((o) => o.id === obj.id)!.box, 'rename must not drift layout boxes');
      }
      const round2 = await sync('round2');
      assert.deepEqual(
        round2.batch.map((op) => (op.op === 'upsert' ? op.id : op.op)).sort(),
        ['spatial:obj-1', 'spatial:obj-2', 'spatial:obj-3'],
        'rename round sends only the three changed ops',
      );
      assert.equal((await client.overlayBounds()).activeOps, 3);
      for (const obj of renamedSnapshot) {
        assert.deepEqual(round2.visible.find((o) => o.id === `spatial:${obj.id}`)!.rect, screenRect(hostRect, obj.box));
      }

      // ---- Round 3: "把中间的图标换成白色" (center selector → single local recolor) ----
      const centerHits = graph.resolve({ kind: 'selector', selector: 'center', matchKind: 'chart' });
      assert.equal(centerHits.length, 1, 'center selector resolves one chart');
      const middle = centerHits[0]!;
      const byCenterX = [...renamedSnapshot].sort(
        (a, b) => (a.box.x + a.box.width / 2) - (b.box.x + b.box.width / 2),
      );
      assert.equal(middle.id, byCenterX[1]!.id, 'center selector must pick the middle chart by x-center');
      graph.recolor(middle.id, '#ffffff');
      assert.equal(graph.get(middle.id)!.style.fill, '#ffffff');

      const round3 = await sync('round3');
      assert.equal(round3.batch.length, 1, 'recolor is a local single-op update');
      assert.equal(round3.batch[0]!.op, 'upsert');
      assert.equal((round3.batch[0] as Extract<Upsert, { op: 'upsert' }>).id, `spatial:${middle.id}`);
      assert.deepEqual(round3.visible.map((o) => o.id).sort(), ['spatial:obj-1', 'spatial:obj-2', 'spatial:obj-3']);
      assert.equal((await client.overlayBounds()).activeOps, 3);
      assert.deepEqual(graph.snapshot().map((o) => o.id), stableIds, 'all three ids stay stable after three rounds');

      const middleScreen = screenRect(hostRect, middle.box);
      const middlePlate = await waitForPixel(
        { x: middleScreen.x + 14, y: middleScreen.y + middleScreen.height - 12 },
        whitePlate,
        'round 3 recolored middle chart',
      );
      const other = graph.snapshot().find((o) => o.id !== middle.id)!;
      const otherScreen = screenRect(hostRect, other.box);
      const otherPixel = await waitForPixel(
        { x: otherScreen.x + 14, y: otherScreen.y + otherScreen.height - 12 },
        paperPlate,
        'round 3 untouched chart keeps paper plate',
      );
      assert.notDeepEqual(otherPixel, middlePlate, 'only the middle object was recolored');

      t.diagnostic(
        `INFRAME_ISSUE35_THREE_ROUND_SPATIAL_E2E ids=${stableIds.join(',')} ` +
          `r1_hearts=${arranged.map((o) => `${o.id}@${o.box.x},${o.box.y}`).join(';')} ` +
          `r2_names=${chineseNames.join('/')} r3_center=${middle.id} ` +
          `r3_batch=${round3.batch.length} active=${(await client.overlayBounds()).activeOps} ` +
          `pixels_base=rgb(${baselinePixel.r},${baselinePixel.g},${baselinePixel.b}) ` +
          `r1=rgb(${round1Pixel.r},${round1Pixel.g},${round1Pixel.b}) ` +
          `r3_middle=rgb(${middlePlate.r},${middlePlate.g},${middlePlate.b}) ` +
          `r3_other=rgb(${otherPixel.r},${otherPixel.g},${otherPixel.b})`,
      );
      await syncer.clear();
      assert.equal((await client.overlayBounds()).activeOps, 0);
    } finally {
      try {
        await syncer?.clear();
      } catch {
        /* best effort */
      }
      try {
        await client.shutdown(3000);
      } catch {
        /* best effort */
      }
      if (daemonPid || client.pid) {
        try {
          spawnSync('taskkill', ['/PID', String(daemonPid ?? client.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch {
          /* already gone */
        }
      }
      fixture.kill();
    }
  });
});
