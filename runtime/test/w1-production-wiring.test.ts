import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FileAnchorStore,
  GazeSidecar,
  NewtypeRuntime,
  planTransformInterlayerChart,
} from '../src/index.js';
import type { GazeGateOutput } from '../src/multimodal-gates.js';

test('#374 W1: GazeSidecar wires GazeConsumerGate (pointer fallback + OneEuro + >200ms dropout)', () => {
  const gatedOutputs: GazeGateOutput[] = [];
  const sidecar = new GazeSidecar({
    pythonExe: 'python',
    scriptPath: 'missing.py',
    onSample: () => {},
    onGatedSample: (gated) => { gatedOutputs.push(gated); },
  });
  (sidecar as unknown as { screenWidth: number; screenHeight: number }).screenWidth = 2560;
  (sidecar as unknown as { screenWidth: number; screenHeight: number }).screenHeight = 1600;
  sidecar.updatePointerFallback({ x: 300, y: 400 });

  const handle = (sidecar as unknown as { handleLine(line: string): void }).handleLine.bind(sidecar);
  handle(JSON.stringify({ type: 'gaze', tsMs: 1000, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 }));
  handle(JSON.stringify({ type: 'gaze', tsMs: 1100, xNorm: 0.1, yNorm: 0.1, confidence: 0.4 }));
  handle(JSON.stringify({ type: 'gaze', tsMs: 1260, xNorm: 0.1, yNorm: 0.1, confidence: 0.3 }));

  assert.equal(gatedOutputs.length, 3);
  assert.equal(gatedOutputs[0]?.source, 'gaze');
  assert.deepEqual(gatedOutputs[0]?.point, { x: 1280, y: 800 });
  assert.equal(gatedOutputs[1]?.source, 'pointer');
  assert.deepEqual(gatedOutputs[1]?.point, { x: 300, y: 400 });
  assert.equal(gatedOutputs[1]?.cancelDwellPrefetch, false);
  assert.equal(gatedOutputs[2]?.source, 'pointer');
  assert.equal(gatedOutputs[2]?.cancelDwellPrefetch, true);
});

test('#374 W1: NewtypeRuntime.emitReopenGlintHint re-anchors pinnedSpans and paints glint', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newtype-w1-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = new FileAnchorStore({ filePath: path.join(tmpDir, 'anchors.json') });
  store.save('C:/docs/paper.md', {
    pinnedSpans: [{
      quoteExact: 'Screen Awakening',
      prefix: 'the ',
      suffix: ' spec',
      normFallback: { x: 0.125, y: 0.25, w: 0.25, h: 0.05 },
    }],
  });

  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null, fileAnchorStore: store });
  await runtime.start();
  try {
    const res = runtime.emitReopenGlintHint(
      'C:/docs/paper.md',
      'Intro. Read the Screen Awakening spec carefully.',
      2560,
      1600,
      2000,
    );
    assert.equal(res.emitted, true);
    assert.equal(res.results[0]?.reanchorStatus, 'exact');
    const observed = runtime.observe({ viewMode: 'full' }, 2001);
    const glint = (observed.activeOverlays ?? []).find((op) => 'kind' in op && op.kind === 'glint');
    assert.ok(glint, 'reopen glint overlay must be painted via paintFast');
  } finally {
    await runtime.stop();
  }
});

test('#374 W1: transform-interlayer exposes async pixel->chart boundary & host.js emits ink_state true/false', () => {
  const pixel = planTransformInterlayerChart('px-chart', 'pixel', 'j1');
  assert.equal(pixel.mode, 'async_vlm_extraction');
  assert.equal(pixel.phase, 'placeholder_skeleton');
  assert.equal(pixel.instantConversionAllowed, false);

  // Resolve from the test file's location, not process.cwd(): the full-suite sweep
  // command runs from the repo root, while npm test historically runs from runtime/.
  let repoRoot = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(repoRoot, 'native', 'win-layer1', 'assets', 'l1-host', 'host.js'))) break;
    const parent = path.dirname(repoRoot);
    if (parent === repoRoot) throw new Error('repo root containing l1-host/host.js was not found');
    repoRoot = parent;
  }
  const hostJsPath = path.join(repoRoot, 'native', 'win-layer1', 'assets', 'l1-host', 'host.js');
  const hostJs = fs.readFileSync(hostJsPath, 'utf8');
  assert.ok(hostJs.includes("post({ kind: 'ink_state', active: true })"), 'host.js must emit ink_state active:true');
  assert.ok(hostJs.includes("post({ kind: 'ink_state', active: false })"), 'host.js must emit ink_state active:false');
});
