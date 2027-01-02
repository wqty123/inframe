#!/usr/bin/env node
/**
 * #374 high-density dynamic-reflow performance stress benchmark (Node, no Cargo).
 *
 * Same 59-obstacle mixed layout as web-mv3-dynamic-reflow-stress.test.ts:
 * paragraphs, images, sidebars and floats fill a 1280x900 editorial page, all
 * anchor sides are blocked, and only bottom-right whitespace is free.
 *
 * It times 30 warmed zero-occlusion planner runs, then runs two synchronous
 * 20-event bursts (alternating real resize/MutationObserver callbacks) through
 * the dynamic-refresh controller and asserts one microtask reflow each, zero
 * overlap, no viewport overflow, and eventToReflowMs within the 16.7ms budget.
 *
 * Usage (repo root, after npm run build):
 *   node runtime/scripts/bench-web-mv3-dynamic-reflow-stress.mjs [--json-out report.json]
 */
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const gitText = (argv) => { const probe = spawnSync('git', argv, { cwd: root, encoding: 'utf8', windowsHide: true }); return probe.status === 0 ? probe.stdout.trim() : ''; };
const envBase = (process.env.NEWTYPE_DYNAMIC_REFLOW_BASE_SHA || '').trim();
const measuredBase = envBase || gitText(['merge-base', 'HEAD', 'origin/main']) || gitText(['rev-parse', 'origin/main']) || gitText(['rev-parse', 'HEAD']) || 'unknown';
const mod = await import(pathToFileURL(resolve(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js')).href);
const { DYNAMIC_REFLOW_FRAME_BUDGET_MS, createDynamicReflowController, occlusionOverlapArea, planZeroOcclusionPlacement } = mod;

const args = { samples: 30, warmup: 16, jsonOut: '' };
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--help' || a === '-h') { console.log('Usage: node runtime/scripts/bench-web-mv3-dynamic-reflow-stress.mjs [--samples N] [--warmup N] [--json-out PATH]'); process.exit(0); }
  if (a === '--samples') args.samples = Number(process.argv[++i]);
  else if (a === '--warmup') args.warmup = Number(process.argv[++i]);
  else if (a === '--json-out') args.jsonOut = process.argv[++i] || '';
  else throw new Error('unknown argument: ' + a);
}
if (!Number.isInteger(args.samples) || args.samples < 8) throw new Error('--samples must be integer >=8');
if (!Number.isInteger(args.warmup) || args.warmup < 0) throw new Error('--warmup must be non-negative integer');

function rng(seed) { let state = seed >>> 0; return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; }; }
function percentile(sorted, fraction) { const position = (sorted.length - 1) * fraction; const lower = Math.floor(position); const upper = Math.ceil(position); if (lower === upper) return sorted[lower]; return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower); }
function round3(value) { return Math.round(value * 1000) / 1000; }
function buildDenseLayout() {
  const random = rng(374);
  const kinds = ['paragraph', 'image', 'sidebar', 'float', 'paragraph', 'sidebar', 'image', 'float'];
  const obstacles = [];
  for (let row = 0; row < 8; row += 1) for (let column = 0; column < 8; column += 1) {
    if ((column === 1 && row === 2) || (column >= 6 && row >= 6)) continue;
    obstacles.push({ id: 'rf-' + row + '-' + column, kind: kinds[(row * 8 + column) % kinds.length], rect: {
      x: column * 160 + 3 + random() * 8, y: row * 112.5 + 3 + random() * 8,
      width: 150 - random() * 20, height: 100 - random() * 18,
    } });
  }
  return { viewport: { width: 1280, height: 900 }, anchor: { x: 168, y: 242, width: 140, height: 70 }, obstacles };
}
const placementOptions = { preferredEdges: ['right', 'left', 'bottom', 'top'], gap: 8, viewportInset: 8 };
function overlapOf(rect, layout) { let total = occlusionOverlapArea(rect, layout.anchor); for (const o of layout.obstacles) total += occlusionOverlapArea(rect, o.rect); return total; }
function assertWithin(rect, layout) {
  const vx = layout.viewport.x ?? 0; const vy = layout.viewport.y ?? 0;
  if (rect.x < vx || rect.y < vy || rect.x + rect.width > vx + layout.viewport.width || rect.y + rect.height > vy + layout.viewport.height) throw new Error('placement overflows viewport');
  const overlap = overlapOf(rect, layout);
  if (overlap !== 0) throw new Error('placement overlapArea=' + overlap);
}

class FakeWindow { constructor() { this.listeners = new Map(); } addEventListener(t, f) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(f); } removeEventListener(t, f) { this.listeners.get(t)?.delete(f); } dispatch(t) { for (const f of [...(this.listeners.get(t) || [])]) f(); } listenerCount(t) { return this.listeners.get(t)?.size ?? 0; } }
let lastObserver = null;
class FakeMutationObserver { constructor(cb) { this.cb = cb; lastObserver = this; } observe() {} disconnect() { this.disconnected = true; } fire() { this.cb([]); } }

const initialLayout = buildDenseLayout();
if (initialLayout.obstacles.length !== 59) throw new Error('dense scene must have 59 obstacles');
const size = { width: 300, height: 70 };
for (let i = 0; i < args.warmup; i += 1) {
  const warm = planZeroOcclusionPlacement({ ...placementOptions, ...initialLayout, size });
  if (!warm || !warm.ok) throw new Error('warm-up placement not ok');
  assertWithin(warm.rect, initialLayout);
}

const planMs = [];
let candidatesEvaluated = 0;
for (let i = 0; i < args.samples; i += 1) {
  const t = performance.now();
  const placement = planZeroOcclusionPlacement({ ...placementOptions, ...initialLayout, size });
  planMs.push(performance.now() - t);
  if (!placement || !placement.ok || placement.overlapArea !== 0) throw new Error('dense placement must be zero-overlap');
  candidatesEvaluated = placement.candidatesEvaluated;
  assertWithin(placement.rect, initialLayout);
}
planMs.sort((a, b) => a - b);
const plan = { n: args.samples, p50Ms: round3(percentile(planMs, 0.5)), p95Ms: round3(percentile(planMs, 0.95)), maxMs: round3(planMs[planMs.length - 1]), minMs: round3(planMs[0]) };
if (plan.p95Ms > DYNAMIC_REFLOW_FRAME_BUDGET_MS || plan.maxMs > DYNAMIC_REFLOW_FRAME_BUDGET_MS) throw new Error('planner p95/max over 16.7ms: ' + JSON.stringify(plan));

let layout = initialLayout; let applied = 0; let appliedAfterA = 0; let appliedAfterB = 0; let initial = null; let a = null; let b = null;
const win = new FakeWindow();
const controller = createDynamicReflowController({ window: win, document: { documentElement: {} }, mutationObserver: FakeMutationObserver, config: { size, ...placementOptions }, readLayout: () => layout, apply: () => { applied += 1; }, now: () => performance.now() });
try {
  initial = controller.start();
  if (!initial || !initial.placement.ok || initial.placement.overlapArea !== 0) throw new Error('initial dense reflow not zero-overlap');
  assertWithin(initial.rect, layout);

  layout = { viewport: { width: 1260, height: 880 }, anchor: layout.anchor, obstacles: layout.obstacles };
  const beforeA = controller.stats();
  for (let i = 0; i < 20; i += 1) { if (i % 2 === 0) win.dispatch('resize'); else lastObserver.fire(); }
  await Promise.resolve(); await Promise.resolve();
  a = controller.stats();
  if (a.eventCount - beforeA.eventCount !== 20 || a.updateCount - beforeA.updateCount !== 1 || applied !== 2) throw new Error('burst A did not coalesce 20 events into one reflow');
  appliedAfterA = applied;
  if (a.lastUpdate.withinFrame !== true || a.lastUpdate.eventToReflowMs === null || a.lastUpdate.eventToReflowMs > DYNAMIC_REFLOW_FRAME_BUDGET_MS || a.lastUpdate.reflowMs > DYNAMIC_REFLOW_FRAME_BUDGET_MS) throw new Error('burst A over 16.7ms: ' + JSON.stringify({ eventToReflowMs: a.lastUpdate.eventToReflowMs, reflowMs: a.lastUpdate.reflowMs, withinFrame: a.lastUpdate.withinFrame }));
  assertWithin(a.lastUpdate.rect, layout);

  layout = { viewport: layout.viewport, anchor: layout.anchor, obstacles: [...layout.obstacles, { id: 'burst-new-float', kind: 'float', rect: { ...initial.rect } }] };
  const beforeB = controller.stats();
  for (let i = 0; i < 20; i += 1) { if (i % 2 === 0) lastObserver.fire(); else win.dispatch('resize'); }
  await Promise.resolve(); await Promise.resolve();
  b = controller.stats();
  if (b.eventCount - beforeB.eventCount !== 20 || b.updateCount - beforeB.updateCount !== 1 || applied !== 3) throw new Error('burst B did not coalesce 20 events into one reflow');
  appliedAfterB = applied;
  if (b.lastUpdate.reason !== 'mutation' || b.lastUpdate.withinFrame !== true || b.lastUpdate.eventToReflowMs === null || b.lastUpdate.eventToReflowMs > DYNAMIC_REFLOW_FRAME_BUDGET_MS || b.lastUpdate.reflowMs > DYNAMIC_REFLOW_FRAME_BUDGET_MS) throw new Error('burst B over 16.7ms: ' + JSON.stringify({ reason: b.lastUpdate.reason, eventToReflowMs: b.lastUpdate.eventToReflowMs, reflowMs: b.lastUpdate.reflowMs, withinFrame: b.lastUpdate.withinFrame }));
  assertWithin(b.lastUpdate.rect, layout);
  if (JSON.stringify(a.lastUpdate.rect) === JSON.stringify(b.lastUpdate.rect)) throw new Error('mutation did not move the placement');
} finally { controller.stop(); }

const result = {
  protocol: 'newtype.web-mv3.dynamic-reflow-stress.v1',
  pass: true,
  base: measuredBase,
  scene: { obstacles: initialLayout.obstacles.length, afterMutation: layout.obstacles.length, kinds: ['paragraph', 'image', 'sidebar', 'float'], viewport: initialLayout.viewport },
  budgetMs: DYNAMIC_REFLOW_FRAME_BUDGET_MS,
  planner: { ...plan, candidatesEvaluated, zeroOverlap: true, viewportOverflow: false },
  controller: {
    initial: { reflowMs: round3(initial.reflowMs), candidatesEvaluated: initial.placement.candidatesEvaluated, ok: initial.placement.ok, overlaps: 0 },
    burstA: { events: 20, reflows: 1, reason: 'resize', reflowMs: round3(a.lastUpdate.reflowMs), eventToReflowMs: round3(a.lastUpdate.eventToReflowMs), withinFrame: a.lastUpdate.withinFrame, overlaps: 0, applied: appliedAfterA },
    burstB: { events: 20, reflows: 1, reason: 'mutation', reflowMs: round3(b.lastUpdate.reflowMs), eventToReflowMs: round3(b.lastUpdate.eventToReflowMs), withinFrame: b.lastUpdate.withinFrame, overlaps: 0, applied: appliedAfterB },
  },
};
console.log('dynamic-reflow stress: obstacles=' + result.scene.obstacles + ' planner p50=' + plan.p50Ms + 'ms p95=' + plan.p95Ms + 'ms max=' + plan.maxMs + 'ms');
console.log('burstA resize: events=20 reflows=1 reflow=' + result.controller.burstA.reflowMs + 'ms eventToReflow=' + result.controller.burstA.eventToReflowMs + 'ms withinFrame=' + result.controller.burstA.withinFrame);
console.log('burstB mutation: events=20 reflows=1 reflow=' + result.controller.burstB.reflowMs + 'ms eventToReflow=' + result.controller.burstB.eventToReflowMs + 'ms withinFrame=' + result.controller.burstB.withinFrame);
console.log('WEB_MV3_DYNAMIC_REFLOW_STRESS=' + JSON.stringify(result));
if (args.jsonOut) writeFileSync(resolve(args.jsonOut), JSON.stringify(result, null, 2) + '\n', 'utf8');
