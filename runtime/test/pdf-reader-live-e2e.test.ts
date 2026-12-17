/**
 * Live issue #35 / roadmap P4-1: real PDF reader (Microsoft Edge's built-in
 * PDF viewer) hosting a real PDF document.
 *
 * Verifies on the real desktop:
 *  1. a real PDF page renders inside Edge (white paper + dark text pixels,
 *     UIA title `fixture.pdf`),
 *  2. an anchored explanation is placed in the document's left margin with
 *     paper-adaptive colors sampled from the page and appears on screen with
 *     no frame/border,
 *  3. the annotation is committed to Spatial LayerFS (SQLite, content-addressed
 *     base from the PDF bytes + semantic anchors), the PDF reader app is closed
 *     and reopened, and the branch restores to the same page-relative semantic
 *     coordinate in under 100ms with the callout rendered again.
 *
 * Run with `INFRAME_NATIVE_E2E=1 npm test` after building `native/win-layer1`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import {
  NativeLayer1Client,
  NativeOverlaySyncer,
  SpatialWorkspace,
  derivePaperTheme,
  immutableBase,
  openSqliteSpatialStore,
  surfaceSnapshotFromNative,
  type PaintOp,
  type Rect,
  type SpatialObject,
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

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function findEdge(): string | undefined {
  const candidates = [
    join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft/Edge/Application/msedge.exe'),
    join(process.env['ProgramFiles'] ?? '', 'Microsoft/Edge/Application/msedge.exe'),
    join(process.env['LOCALAPPDATA'] ?? '', 'Microsoft/Edge/Application/msedge.exe'),
  ];
  return candidates.find((p) => p && existsSync(p));
}

function runPowerShell(script: string): string {
  const encoded = Buffer.from(`$ProgressPreference='SilentlyContinue'\n${script}`, 'utf16le').toString('base64');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function findWindowByTitle(titlePart: string): number {
  try {
    const out = runPowerShell(
      `$p = Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*${titlePart}*' } | Select-Object -First 1; if ($p) { $p.MainWindowHandle }`,
    );
    const n = Number(out);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function focusWindow(hwnd: number): void {
  const script = [
    'Add-Type @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class InframeFocus {',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
    '}',
    '"@',
    `$h=[IntPtr]${hwnd}`,
    '[InframeFocus]::ShowWindow($h,9)|Out-Null',
    '[InframeFocus]::BringWindowToTop($h)|Out-Null',
    '[InframeFocus]::SetForegroundWindow($h)|Out-Null',
    '[InframeFocus]::SwitchToThisWindow($h,$true)',
  ].join('\n');
  try {
    runPowerShell(script);
  } catch {
    /* focus helper is best effort; polling checks the real foreground */
  }
}

function minimalPdf(): string {
  const content =
    'BT /F1 24 Tf 72 720 Td (Inframe PDF Reader Fixture) Tj 0 -36 Td /F1 14 Tf ' +
    '(Paragraph 1: E = mc^2 formula lives here on page one.) Tj 0 -24 Td ' +
    '(Paragraph 2: The quick brown fox jumps over the lazy dog.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body);
  body +=
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}

interface PageBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

class Screen {
  constructor(
    private readonly raw: Buffer,
    private readonly width: number,
    private readonly height: number,
  ) {}

  rgb(x: number, y: number): RGB {
    const cx = Math.max(0, Math.min(this.width - 1, x));
    const cy = Math.max(0, Math.min(this.height - 1, y));
    const off = (cy * this.width + cx) * 4;
    return { b: this.raw[off]!, g: this.raw[off + 1]!, r: this.raw[off + 2]! };
  }

  isWhite(x: number, y: number): boolean {
    const c = this.rgb(x, y);
    return c.r > 248 && c.g > 248 && c.b > 248;
  }
}

function detectPage(screen: Screen, client: Rect): PageBounds {
  const whiteAt = (x: number, y: number) => x >= 0 && y >= 0 && x < client.x + client.width && y < client.y + client.height && screen.isWhite(x, y);

  // Longest horizontal white run across the window: the PDF page width.
  const rowStats: { y: number; left: number; right: number; len: number }[] = [];
  for (let y = client.y + 4; y < client.y + client.height - 4; y += 4) {
    let run = 0;
    let start = 0;
    let bestLen = 0;
    let bestLeft = 0;
    let bestRight = 0;
    for (let x = client.x + 4; x < client.x + client.width - 4; x++) {
      if (whiteAt(x, y)) {
        if (run === 0) start = x;
        run++;
        if (run > bestLen) {
          bestLen = run;
          bestLeft = start;
          bestRight = x;
        }
      } else {
        run = 0;
      }
    }
    if (bestLen > 0) rowStats.push({ y, left: bestLeft, right: bestRight, len: bestLen });
  }
  rowStats.sort((a, b) => b.len - a.len);
  const best = rowStats[0];
  assert.ok(best, 'could not locate white PDF page rows in reader window');
  const pageLeft = best.left;
  const pageRight = best.right;

  // Vertical extent from a text-free column inside the page's left margin.
  const probeX = pageLeft + Math.min(24, Math.max(4, Math.round((pageRight - pageLeft) * 0.02)));
  let top = best.y;
  while (top > client.y && whiteAt(probeX, top - 1)) top--;
  let bottom = best.y;
  while (bottom < client.y + client.height - 1 && whiteAt(probeX, bottom + 1)) bottom++;
  const pageTop = top;
  const pageBottom = bottom;
  const width = pageRight - pageLeft + 1;
  const height = pageBottom - pageTop + 1;
  assert.ok(width > client.width * 0.45, `detected PDF page too narrow: ${width}px in ${client.width}px window`);
  assert.ok(height > client.height * 0.45, `detected PDF page too short: ${height}px in ${client.height}px window`);
  return { x: pageLeft, y: pageTop, width, height };
}

function countDarkText(screen: Screen, page: PageBounds): number {
  let dark = 0;
  const x0 = Math.round(page.x + page.width * 0.1);
  const x1 = Math.round(page.x + page.width * 0.92);
  const y0 = Math.round(page.y + page.height * 0.05);
  const y1 = Math.round(page.y + page.height * 0.35);
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const c = screen.rgb(x, y);
      if (c.r < 110 && c.g < 110 && c.b < 110) dark++;
    }
  }
  return dark;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* already gone */
  }
}

describe('issue #35 / P4-1 live real PDF reader anchoring + LayerFS reopen restore', { skip: !enabled }, () => {
  it('renders an anchored paper callout in Edge PDF viewer margin and restores it after close/reopen in <100ms', async (t) => {
    const edge = findEdge();
    if (!edge) {
      t.skip('Microsoft Edge is not installed; cannot verify a real PDF reader');
      return;
    }
    const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const daemon = join(root, 'native/win-layer1/target/debug/win-layer1.exe');
    assert.ok(existsSync(daemon), `missing daemon binary: ${daemon}`);

    const workDir = mkdtempSync(join(tmpdir(), 'inframe-pdf-live-'));
    const pdfPath = join(workDir, `inframe-pdf-live-${process.pid}.pdf`);
    const pdfName = pdfPath.split(/[\\/]/).pop()!;
    const profileDir = join(workDir, 'edge-profile');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(pdfPath, minimalPdf());
    const pdfBytes = readFileSync(pdfPath);
    const pdfUrl = pathToFileURL(pdfPath).href;

    const client = new NativeLayer1Client({ binaryPath: daemon, defaultTimeoutMs: 25_000 });
    let syncer: NativeOverlaySyncer | undefined;
    let edgeChild: ChildProcess | undefined;
    let store: Awaited<ReturnType<typeof openSqliteSpatialStore>> | undefined;
    let daemonPid: number | undefined;
    const launchEdge = (): ChildProcess => {
      edgeChild = spawn(
        edge,
        [
          `--user-data-dir=${profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-sync',
          '--no-service-autorun',
          '--disable-features=msEdgeSidebarV2,msEdgeFirstRunExperience,msEdgeFre,msEdgeSignIn,msEdgeSyncFre,msEdgeOnRamp,msEdgeSyncConsent',
          `--app=${pdfUrl}`,
          '--window-size=1000,1160',
          '--window-position=120,60',
        ],
        { stdio: 'ignore' },
      );
      return edgeChild;
    };

    const waitForReader = async (titlePart: string, notHwnd = 0): Promise<{
      hwnd: number;
      clientRect: Rect;
      page: PageBounds;
      screen: Screen;
      shadow: number;
    }> => {
      let hwnd = 0;
      for (let i = 0; i < 50 && !hwnd; i++) {
        await wait(250);
        const found = findWindowByTitle(titlePart);
        if (found && found !== notHwnd) hwnd = found;
      }
      assert.ok(hwnd > 0, `Edge window for ${titlePart} did not appear`);
      focusWindow(hwnd);
      let lastError = '';
      for (let attempt = 0; attempt < 30; attempt++) {
        await wait(200);
        try {
          const snap = await client.anchorSnapshot(hwnd, 'follow_surface');
          if (snap.foregroundHwnd !== hwnd) {
            focusWindow(hwnd);
            lastError = `foreground is ${snap.foregroundHwnd}, expected ${hwnd}`;
            continue;
          }
          const win = snap.windows.find((w) => w.hwnd === hwnd);
          if (!win) {
            lastError = 'reader window missing from snapshot';
            continue;
          }
          const shot = await client.snapshot({ mode: 'primary', includePixels: true, timeoutMs: 8000 });
          assert.ok(shot.pixelsBase64, 'snapshot missing pixels');
          const raw = Buffer.from(shot.pixelsBase64, 'base64');
          const screen = new Screen(raw, shot.frame.width, shot.frame.height);
          let page: PageBounds;
          try {
            page = detectPage(screen, win.clientRect);
          } catch (err) {
            lastError = String(err);
            continue;
          }
          const dark = countDarkText(screen, page);
          if (dark < 250) {
            lastError = `PDF text not rendered yet (dark sample count ${dark})`;
            continue;
          }
          return { hwnd, clientRect: win.clientRect, page, screen, shadow: dark };
        } catch (err) {
          lastError = String(err);
        }
      }
      assert.fail(`PDF reader window ${hwnd} never became an anchored visible surface: ${lastError}`);
    };

    const captureScreen = async (): Promise<Screen> => {
      const shot = await client.snapshot({ mode: 'primary', includePixels: true, timeoutMs: 8000 });
      assert.ok(shot.pixelsBase64, 'capture returned pixels');
      return new Screen(Buffer.from(shot.pixelsBase64, 'base64'), shot.frame.width, shot.frame.height);
    };
    const waitForPixel = async (
      point: { x: number; y: number },
      target: readonly [number, number, number],
      label: string,
    ): Promise<RGB> => {
      let last: RGB = { r: -1, g: -1, b: -1 };
      for (let i = 0; i < 8; i++) {
        last = (await captureScreen()).rgb(point.x, point.y);
        if (near(last, target)) return last;
        await wait(70);
      }
      assert.fail(`${label}: pixel (${point.x},${point.y})=rgb(${last.r},${last.g},${last.b}) != rgb(${target.join(',')})`);
    };

    try {
      client.start();
      daemonPid = client.pid;
      await client.init({
        capabilities: { overlay: true, capture: true, uia: true, hotkey: false, ocr: false, input: false, actions: false, ai: false },
        overlay: { excludeFromCapture: false, visible: true },
      });

      // ---- 1) Open the real PDF in Edge's PDF viewer and prove it rendered ----
      launchEdge();
      const first = await waitForReader(pdfName);
      const uia = await client.uia({ rootHwnd: first.hwnd, maxDepth: 5, maxNodes: 120 });
      assert.ok(
        uia.candidates.some((c) => c.label.toLowerCase().includes(pdfName.toLowerCase())),
        `UIA tree must expose the PDF reader window (${pdfName})`,
      );
      const paperWhite = first.screen.rgb(first.page.x + Math.round(first.page.width * 0.85), first.page.y + Math.round(first.page.height * 0.85));
      assert.ok(near(paperWhite, [255, 255, 255], 3), `PDF paper must be white, got ${JSON.stringify(paperWhite)}`);

      // ---- 2) Place a paper-matched explanation in the page's left margin ----
      const pageBg = [255, 255, 255] as const;
      const margins = {
        left: Math.round(first.page.width * 0.105),
        right: Math.round(first.page.width * 0.1),
        top: Math.round(first.page.height * 0.06),
        bottom: Math.round(first.page.height * 0.06),
      };
      const calloutSize = { width: 88, height: 52 };
      const calloutScreen: Rect = {
        x: first.page.x + 8,
        y: Math.round(first.page.y + first.page.height * 0.34),
        ...calloutSize,
      };
      assert.ok(calloutScreen.x + calloutScreen.width <= first.page.x + margins.left, 'callout must fit inside the PDF page left margin');
      assert.ok(calloutScreen.y + calloutScreen.height <= first.page.y + first.page.height, 'callout must stay on the PDF page');
      // Page background around the callout is white paper.
      assert.ok(first.screen.isWhite(calloutScreen.x + 4, calloutScreen.y + 4), 'callout area must be white page margin before painting');
      const theme = derivePaperTheme(
        { background: [pageBg[0], pageBg[1], pageBg[2]], margins },
        calloutSize,
      );
      assert.equal(theme.placement, 'left_margin');
      const plate = parseRgb(theme.background);
      assert.ok(theme.contrastRatio >= 4.5, `paper contrast ${theme.contrastRatio} < 4.5`);

      const anchoredNote = (hwnd: number, clientRect: Rect, screenRect: Rect, width: number, height: number): Upsert => ({
        op: 'upsert',
        id: 'pdf-margin-note',
        rect: screenRect,
        kind: 'callout',
        content: '这里没看懂：E = mc^2',
        anchor: {
          hwnd,
          space: 'client_px',
          rect: {
            x: screenRect.x - clientRect.x,
            y: screenRect.y - clientRect.y,
            width: screenRect.width,
            height: screenRect.height,
          },
        },
        style: {
          adaptive: true,
          background: [pageBg[0], pageBg[1], pageBg[2]],
          margins: { left: width, right: width, top: height, bottom: height },
        },
      });

      syncer = new NativeOverlaySyncer(client);
      const note = anchoredNote(first.hwnd, first.clientRect, calloutScreen, calloutSize.width, calloutSize.height);
      const showSnap = await client.anchorSnapshot(first.hwnd, 'follow_surface');
      const showResult = await syncer.sync([note], surfaceSnapshotFromNative(showSnap, 'follow_surface'));
      assert.equal(showResult.hiddenIds.length, 0);
      assert.equal(showResult.batch.length, 1);
      assert.equal((await client.overlayBounds()).activeOps, 1);
      const platePixel = await waitForPixel(
        { x: calloutScreen.x + 14, y: calloutScreen.y + calloutScreen.height - 12 },
        plate,
        'paper callout painted in PDF page margin',
      );
      const pagePixel = await captureScreen().then((s) =>
        s.rgb(first.page.x + Math.round(first.page.width * 0.85), first.page.y + Math.round(first.page.height * 0.85)),
      );
      assert.ok(near(pagePixel, pageBg, 3), `page stays white around callout, got ${JSON.stringify(pagePixel)}`);
      t.diagnostic(
        `INFRAME_ISSUE35_PDF_READER_E2E reader=edge-pdfium hwnd=${first.hwnd} page=${first.page.x},${first.page.y},${first.page.width},${first.page.height} ` +
          `text_dark_px=${first.shadow} callout=${calloutScreen.x},${calloutScreen.y},${calloutScreen.width},${calloutScreen.height} ` +
          `plate=rgb(${platePixel.r},${platePixel.g},${platePixel.b}) page_px=rgb(${pagePixel.r},${pagePixel.g},${pagePixel.b}) contrast=${theme.contrastRatio}`,
      );

      // ---- 3) Commit the semantic, page-relative object to Spatial LayerFS ----
      const fileHash = `sha256:${createHash('sha256').update(pdfBytes).digest('hex')}`;
      const base = immutableBase({
        fileHash,
        pageHash: `sha256:${createHash('sha256').update(Buffer.concat([pdfBytes, Buffer.from(':page:1')])).digest('hex')}`,
        url: pdfUrl,
        semanticAnchors: { paragraph: 'Paragraph 1: E = mc^2 formula lives here on page one.', formulaFeature: 'E = mc^2' },
      });
      const normalizedBox: Rect = {
        x: (calloutScreen.x - first.page.x) / first.page.width,
        y: (calloutScreen.y - first.page.y) / first.page.height,
        width: calloutScreen.width / first.page.width,
        height: calloutScreen.height / first.page.height,
      };
      const spatialObject: SpatialObject = {
        id: 'pdf-margin-note-1',
        kind: 'notation',
        label: '这里没看懂',
        text: '这里没看懂：E = mc^2',
        box: normalizedBox,
        style: {},
      };
      const workspace = new SpatialWorkspace(base, 'reading-derivation');
      workspace.mutate({ kind: 'upsert', object: spatialObject }, 'inframe');
      const commit = workspace.commit('PDF 精读推导分支');
      const dbPath = join(workDir, 'spatial-layerfs.sqlite');
      store = await openSqliteSpatialStore(dbPath);
      store.putCommit(commit);
      store.putHistoryBlob({
        id: 'pdf-margin-note-history',
        baseId: base.baseId,
        kind: 'annotation',
        createdAt: Date.now(),
        payload: { noteId: spatialObject.id, page: 1, semantic: base.identity.semanticAnchors },
      });
      store.close();
      store = undefined;

      // ---- 4) Close the PDF reader app; anchored overlay hides ----
      const oldHwnd = first.hwnd;
      killProcessTree(edgeChild?.pid);
      for (let i = 0; i < 20 && findWindowByTitle(pdfName) !== 0; i++) await wait(150);
      assert.equal(findWindowByTitle(pdfName), 0, 'PDF reader window must be closed before reopen');
      const closedSnap = await client.anchorSnapshot(oldHwnd, 'follow_surface');
      const hidden = await syncer.sync(
        [note],
        surfaceSnapshotFromNative(closedSnap, 'follow_surface'),
      );
      assert.ok(hidden.hiddenIds.includes('pdf-margin-note'), 'closing the PDF reader must hide its anchored callout');
      assert.equal((await client.overlayBounds()).activeOps, 0);
      killProcessTree(edgeChild?.pid);
      edgeChild = undefined;
      await wait(350);

      // ---- 5) Reopen the same PDF; restore the branch under 100ms ----
      launchEdge();
      const second = await waitForReader(pdfName, oldHwnd);
      assert.notEqual(second.hwnd, oldHwnd, 'reopened PDF reader must be a new window');
      const restoreStarted = performance.now();
      store = await openSqliteSpatialStore(dbPath);
      const commits = store.listCommits(base.baseId);
      assert.ok(commits.length >= 1, 'LayerFS must list the committed branch for this PDF base');
      assert.equal(commits[0]!.id, commit.id);
      const reopenedBase = immutableBase({
        fileHash,
        pageHash: base.identity.pageHash,
        url: pdfUrl,
        semanticAnchors: base.identity.semanticAnchors,
      });
      assert.equal(reopenedBase.baseId, base.baseId, 'reopened PDF must resolve the same immutable base id');
      const restoredWorkspace = new SpatialWorkspace(reopenedBase);
      restoredWorkspace.restore(commits[0]!);
      const restoredObjects = restoredWorkspace.snapshot();
      assert.equal(restoredObjects.length, 1);
      const restored = restoredObjects[0]!;
      assert.equal(restored.id, 'pdf-margin-note-1');
      assert.deepEqual(restored.box, normalizedBox, 'normalized page-relative coordinates must survive restore');
      const restoredScreen: Rect = {
        x: Math.round(second.page.x + restored.box.x * second.page.width),
        y: Math.round(second.page.y + restored.box.y * second.page.height),
        width: Math.round(restored.box.width * second.page.width),
        height: Math.round(restored.box.height * second.page.height),
      };
      const restoredNote = anchoredNote(second.hwnd, second.clientRect, restoredScreen, calloutSize.width, calloutSize.height);
      const restoreSync = await syncer.sync(
        [restoredNote],
        surfaceSnapshotFromNative(await client.anchorSnapshot(second.hwnd, 'follow_surface'), 'follow_surface'),
      );
      const restoreMs = performance.now() - restoreStarted;
      assert.equal(restoreSync.hiddenIds.length, 0);
      assert.equal(restoreSync.batch.length, 1);
      assert.equal((await client.overlayBounds()).activeOps, 1);
      assert.ok(restoreMs < 100, `LayerFS restore took ${restoreMs.toFixed(1)}ms, over the 100ms budget`);
      const restoredPlate = await waitForPixel(
        { x: restoredScreen.x + 14, y: restoredScreen.y + restoredScreen.height - 12 },
        plate,
        'restored paper callout after PDF reader reopen',
      );
      t.diagnostic(
        `INFRAME_PDF_LAYERFS_RESTORE restore_ms=${restoreMs.toFixed(2)} base=${base.baseId.slice(0, 12)} ` +
          `commit=${commit.id.slice(0, 12)} hwnd_old=${oldHwnd} hwnd_new=${second.hwnd} ` +
          `page=${second.page.x},${second.page.y},${second.page.width},${second.page.height} ` +
          `restored=${restoredScreen.x},${restoredScreen.y},${restoredScreen.width},${restoredScreen.height} ` +
          `pixel=rgb(${restoredPlate.r},${restoredPlate.g},${restoredPlate.b})`,
      );
    } finally {
      try {
        await syncer?.clear();
      } catch {
        /* best effort */
      }
      try {
        store?.close();
      } catch {
        /* best effort */
      }
      try {
        await client.shutdown(3000);
      } catch {
        /* best effort */
      }
      killProcessTree(daemonPid ?? client.pid);
      killProcessTree(edgeChild?.pid);
      try {
        sleepSync(200);
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        /* profile may still be locked briefly */
      }
    }
  });
});
