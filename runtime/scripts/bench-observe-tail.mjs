#!/usr/bin/env node
// Round58 / #129 Gate 2 — reproducible, desktop-free inframe.observe tail benchmark.
//
// Usage (from the repository root):
//   npm --workspace @inframe/runtime run build
//   node runtime/scripts/bench-observe-tail.mjs --self-test
//   node runtime/scripts/bench-observe-tail.mjs --json
//   node runtime/scripts/bench-observe-tail.mjs --quick
//   node runtime/scripts/bench-observe-tail.mjs --samples 80 --warmup 12 --json
//
// The script sets INFRAME_OBSERVE_PROFILE=1 and uses the existing LocalSlaObservation
// ring callback (not a new MCP primitive or wire field). It needs no desktop,
// capture hardware, Windows Pro child session or network listener outside loopback.

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const STAGE_KEYS = ['spotlightMs', 'revisionsMs', 'assembleMs', 'clampMs', 'jsonToolResultMs'];
const TOTAL_BUDGET_MS = 10;
const FIXTURE_SCENE_CANDIDATES = 512;
const FIXTURE_UI_EVENTS = 60;
const SCENARIOS = [
  ['steadySpotlight', 'steady spotlight (no sinceRev)', runSteadySpotlight],
  ['sinceRevQuiet', 'sinceRev quiet delta', runSinceRevQuiet],
  ['singleFieldChange', 'single-field real change (uiEvents)', runSingleFieldChange],
  ['keyReorderFallback', 'key-order-only reorder -> canonical digest fallback', runKeyReorderFallback],
];

function usage() {
  return [
    'Usage: node runtime/scripts/bench-observe-tail.mjs [options]',
    '',
    'Options:',
    '  --json             Print only the machine-readable JSON result',
    '  --self-test        Short run plus invariant assertions (no latency threshold assertions)',
    '  --quick            Short sample count for a fast local check',
    '  --samples N        Number of measured samples (default 80; quick 8; self-test 5)',
    '  --warmup N         Number of discarded warm-up calls (default 12; quick 2; self-test 2)',
    '  --help             Show this help',
    '',
    'Measures totalMs = LocalSlaObservation.elapsedMs using an injected performance.now() SlaClock,',
    'and stage stats/shares from INFRAME_OBSERVE_PROFILE=1 (spotlightMs, revisionsMs, assembleMs,',
    'clampMs, jsonToolResultMs). Stage shares use the sum of the five profiled stage durations as 100%.',
  ].join('\n');
}

function parseArgs(argv) {
  let json = false;
  let selfTest = false;
  let quick = false;
  let samples;
  let warmup;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--self-test') selfTest = true;
    else if (arg === '--quick') quick = true;
    else if (arg === '--help' || arg === '-h') return { help: true };
    else if (arg === '--samples' || arg === '--warmup') {
      const raw = argv[++i];
      if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) < 1) {
        throw new Error(arg + ' requires a positive integer');
      }
      if (arg === '--samples') samples = Number(raw);
      else warmup = Number(raw);
    } else {
      throw new Error('Unknown argument: ' + arg);
    }
  }
  if (samples === undefined) samples = selfTest ? 5 : quick ? 8 : 80;
  if (warmup === undefined) warmup = selfTest ? 2 : quick ? 2 : 12;
  return { json, selfTest, quick, samples, warmup };
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, p) {
  if (sorted.length === 0) throw new Error('percentile needs at least one sample');
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function summarize(values) {
  if (values.length === 0) throw new Error('cannot summarize zero samples');
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('invalid non-finite/negative latency sample: ' + String(value));
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: round(sorted[0]),
    median: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1]),
  };
}

function increment(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function probeTotal(counts) {
  let total = 0;
  for (const value of Object.values(counts)) total += value;
  return total;
}

function buildFixture() {
  const now = Date.now();
  const candidates = Array.from({ length: FIXTURE_SCENE_CANDIDATES }, (_, i) => ({
    id: 'round58-candidate-' + i,
    kind: i % 2 === 0 ? 'uia.button' : 'uia.text',
    label: 'round58 candidate ' + i,
    text: 'synthetic candidate payload ' + i,
    box: { x: (i % 32) * 80, y: Math.floor(i / 32) * 40, width: 70, height: 24 },
    prior: ((i % 9) + 1) / 10,
  }));
  // Future-dated synthetic UI events stay inside the 30s observe window for the whole
  // run; this is fixture data, not a wall-clock change signal.
  const uiEvents = Array.from({ length: FIXTURE_UI_EVENTS }, (_, i) => ({
    cardId: 'round58-card-' + (i % 7),
    action: 'chip_expand',
    selectedIds: [],
    tsMs: now + 3_600_000 + i,
  }));
  if (candidates.length !== FIXTURE_SCENE_CANDIDATES || uiEvents.length !== FIXTURE_UI_EVENTS) {
    throw new Error('fixture cardinality mismatch');
  }
  return { candidates, uiEvents };
}

function highResolutionClock() {
  // Same injectable SlaClock seam used by production/tests; only the clock source differs
  // so LocalSlaObservation.elapsedMs is measured in sub-millisecond performance.now() units.
  return {
    now: () => performance.now(),
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
}

function parseSseJson(text) {
  const dataLines = text.split(/\r?\n/).filter((line) => line.startsWith('data: '));
  if (dataLines.length === 0) return JSON.parse(text);
  return JSON.parse(dataLines[dataLines.length - 1].slice('data: '.length));
}

async function postMcp(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error('MCP HTTP status ' + response.status + ': ' + text.slice(0, 300));
  const payload = parseSseJson(text);
  if (payload.error) throw new Error('MCP error: ' + JSON.stringify(payload.error));
  if (payload.result?.isError) throw new Error('MCP tool error: ' + JSON.stringify(payload.result).slice(0, 500));
  if (!payload.result?.structuredContent) throw new Error('MCP observe response has no structuredContent');
  return payload.result.structuredContent;
}

function isMinimalDelta(result) {
  const keys = Object.keys(result).sort();
  return keys.length === 3 && keys[0] === 'rev' && keys[1] === 'ts' && keys[2] === 'viewMode';
}

function changedFieldNames(result) {
  return Object.keys(result)
    .filter((key) => key !== 'ts' && key !== 'rev' && key !== 'viewMode')
    .sort();
}

async function createHarness(InframeRuntime, startInframeMcpHttpServer) {
  const digestCounts = new Map();
  const canonicalCounts = new Map();
  const runtime = new InframeRuntime({
    // Keep the production default hard SLA; only inject a performance.now() clock
    // so LocalSlaObservation.elapsedMs is sub-millisecond and comparable to stages.
    slaBudget: { clock: highResolutionClock() },
    observeDigestProbe: {
      onDigest: (field) => increment(digestCounts, field),
      onCanonicalValue: (field) => increment(canonicalCounts, field),
    },
  });
  await runtime.start();
  const fixture = buildFixture();
  runtime.ingestSceneCandidates(fixture.candidates, 0x58a1);
  runtime.ingestUiEvents(fixture.uiEvents);
  const observations = [];
  const handle = await startInframeMcpHttpServer(runtime, {
    onLocalSlaObservation: (observation) => {
      if (observation.tool === 'inframe.observe') observations.push(observation);
    },
  });
  let nextId = 1;

  async function observe(args) {
    const before = observations.length;
    const result = await postMcp(handle.url, {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/call',
      params: { name: 'inframe.observe', arguments: args },
    });
    if (observations.length !== before + 1) {
      throw new Error('expected exactly one LocalSlaObservation per observe; got ' + (observations.length - before));
    }
    const observation = observations[before];
    for (const key of STAGE_KEYS) {
      if (typeof observation[key] !== 'number' || !Number.isFinite(observation[key]) || observation[key] < 0) {
        throw new Error('INFRAME_OBSERVE_PROFILE=1 field missing/invalid: ' + key);
      }
    }
    if (typeof observation.elapsedMs !== 'number' || !Number.isFinite(observation.elapsedMs)) {
      throw new Error('LocalSlaObservation.elapsedMs missing');
    }
    const stageMs = {};
    for (const key of STAGE_KEYS) stageMs[key] = observation[key];
    return { result, sample: { totalMs: observation.elapsedMs, stageMs } };
  }

  function snapshotProbeAndClear() {
    const snapshot = { digest: {}, canonical: {} };
    for (const [key, value] of digestCounts) snapshot.digest[key] = value;
    for (const [key, value] of canonicalCounts) snapshot.canonical[key] = value;
    digestCounts.clear();
    canonicalCounts.clear();
    return snapshot;
  }

  async function close() {
    await handle.close();
    await runtime.stop();
  }

  return { runtime, fixture, observe, snapshotProbeAndClear, close };
}

async function runSteadySpotlight(harness, config) {
  const baseline = await harness.observe({ viewMode: 'spotlight' });
  const baseRev = baseline.result.rev;
  let stateRevStable = true;
  for (let i = 0; i < config.warmup; i += 1) {
    const call = await harness.observe({ viewMode: 'spotlight' });
    if (call.result.rev !== baseRev) stateRevStable = false;
  }
  harness.snapshotProbeAndClear();
  const measured = [];
  for (let i = 0; i < config.samples; i += 1) {
    const call = await harness.observe({ viewMode: 'spotlight' });
    measured.push(call.sample);
    if (call.result.rev !== baseRev) stateRevStable = false;
  }
  const probe = harness.snapshotProbeAndClear();
  return {
    samples: measured,
    invariants: {
      stateRevStable,
      zeroFieldDigestsAfterWarmup: probeTotal(probe.digest) === 0,
    },
  };
}

async function runSinceRevQuiet(harness, config) {
  const baseline = await harness.observe({ viewMode: 'spotlight' });
  let sinceRev = baseline.result.rev;
  let stateRevStable = true;
  let minimalDeltaResponses = true;
  for (let i = 0; i < config.warmup; i += 1) {
    const call = await harness.observe({ viewMode: 'spotlight', sinceRev });
    if (call.result.rev !== sinceRev) stateRevStable = false;
    if (!isMinimalDelta(call.result)) minimalDeltaResponses = false;
    sinceRev = call.result.rev;
  }
  harness.snapshotProbeAndClear();
  const measured = [];
  for (let i = 0; i < config.samples; i += 1) {
    const call = await harness.observe({ viewMode: 'spotlight', sinceRev });
    measured.push(call.sample);
    if (call.result.rev !== sinceRev) stateRevStable = false;
    if (!isMinimalDelta(call.result)) minimalDeltaResponses = false;
  }
  harness.snapshotProbeAndClear();
  return { samples: measured, invariants: { stateRevStable, minimalDeltaResponses } };
}

async function runSingleFieldChange(harness, config) {
  const baseline = await harness.observe({ viewMode: 'spotlight' });
  let sinceRev = baseline.result.rev;
  const quiet = await harness.observe({ viewMode: 'spotlight', sinceRev });
  if (quiet.result.rev !== sinceRev) sinceRev = quiet.result.rev;
  let eventSeq = 0;
  const appendEvent = () => {
    harness.runtime.ingestUiEvents([{
      cardId: 'round58-live-' + eventSeq,
      action: 'chip_expand',
      selectedIds: [],
      tsMs: Date.now() + 3_600_000 + eventSeq,
    }]);
    eventSeq += 1;
  };
  let stateRevAdvancedEachSample = true;
  let onlyUiEventsChanged = true;
  for (let i = 0; i < config.warmup; i += 1) {
    appendEvent();
    const call = await harness.observe({ viewMode: 'spotlight', sinceRev });
    if (call.result.rev !== sinceRev + 1) stateRevAdvancedEachSample = false;
    if (changedFieldNames(call.result).join(',') !== 'uiEvents') onlyUiEventsChanged = false;
    sinceRev = call.result.rev;
  }
  harness.snapshotProbeAndClear();
  const measured = [];
  for (let i = 0; i < config.samples; i += 1) {
    appendEvent();
    const call = await harness.observe({ viewMode: 'spotlight', sinceRev });
    measured.push(call.sample);
    if (call.result.rev !== sinceRev + 1) stateRevAdvancedEachSample = false;
    if (changedFieldNames(call.result).join(',') !== 'uiEvents') onlyUiEventsChanged = false;
    sinceRev = call.result.rev;
  }
  const probe = harness.snapshotProbeAndClear();
  return {
    samples: measured,
    invariants: {
      stateRevAdvancedEachSample,
      onlyUiEventsChanged,
      uiEventsDigestCallsAfterWarmup: probe.digest.uiEvents || 0,
    },
  };
}

function reorderFixture(reversed) {
  return reversed
    ? { tsMs: 58_000, reason: 'round58-key-order-only', hwnd: 0x58 }
    : { hwnd: 0x58, reason: 'round58-key-order-only', tsMs: 58_000 };
}

async function runKeyReorderFallback(harness, config) {
  const baseline = await harness.observe({ viewMode: 'spotlight' });
  let sinceRev = baseline.result.rev;
  const quiet = await harness.observe({ viewMode: 'spotlight', sinceRev });
  if (quiet.result.rev !== sinceRev) sinceRev = quiet.result.rev;

  // Prime with a real external-window activity so the field is present; this is
  // a normal revision advance, not part of the measured key-order samples.
  harness.runtime.ingestExternalWindowActivity([reorderFixture(false)]);
  const primed = await harness.observe({ viewMode: 'spotlight', sinceRev });
  const primingAdvancedRevision = primed.result.rev > sinceRev;
  sinceRev = primed.result.rev;

  let stateRevStable = true;
  let minimalDeltaResponses = true;
  let nextReversed = true;
  const oneReorder = async () => {
    harness.runtime.ingestExternalWindowActivity([reorderFixture(nextReversed)]);
    nextReversed = !nextReversed;
    const call = await harness.observe({ viewMode: 'spotlight', sinceRev });
    if (call.result.rev !== sinceRev) stateRevStable = false;
    if (!isMinimalDelta(call.result)) minimalDeltaResponses = false;
    return call;
  };
  for (let i = 0; i < config.warmup; i += 1) await oneReorder();
  harness.snapshotProbeAndClear();
  const measured = [];
  for (let i = 0; i < config.samples; i += 1) {
    const call = await oneReorder();
    measured.push(call.sample);
  }
  const probe = harness.snapshotProbeAndClear();
  const fallbackDigestCalls = probe.digest.externalWindowActivity || 0;
  return {
    samples: measured,
    invariants: {
      primingAdvancedRevision,
      stateRevStable,
      minimalDeltaResponses,
      fallbackDigestCallsAfterWarmup: fallbackDigestCalls,
      canonicalFallbackObserved: fallbackDigestCalls === config.samples,
    },
  };
}

function summarizeScenario(name, description, raw, config) {
  const totals = raw.samples.map((sample) => sample.totalMs);
  const stages = {};
  const stageSums = {};
  for (const key of STAGE_KEYS) {
    const values = raw.samples.map((sample) => sample.stageMs[key]);
    stages[key] = summarize(values);
    stageSums[key] = values.reduce((sum, value) => sum + value, 0);
  }
  const allStageSum = STAGE_KEYS.reduce((sum, key) => sum + stageSums[key], 0);
  const stageSharePct = {};
  for (const key of STAGE_KEYS) {
    stageSharePct[key] = round(allStageSum === 0 ? 0 : (stageSums[key] / allStageSum) * 100, 2);
  }
  const totalSum = totals.reduce((sum, value) => sum + value, 0);
  const unattributed = raw.samples.map((sample) => {
    const profileSum = STAGE_KEYS.reduce((sum, key) => sum + sample.stageMs[key], 0);
    return Math.max(0, sample.totalMs - profileSum);
  });
  const totalStats = summarize(totals);
  const largestStage = STAGE_KEYS
    .slice()
    .sort((a, b) => stageSharePct[b] - stageSharePct[a])[0];
  const normalizedInvariants = {};
  for (const [key, value] of Object.entries(raw.invariants)) {
    normalizedInvariants[key] = typeof value === 'number' ? value : Boolean(value);
  }
  const worstIndex = raw.samples.reduce(
    (best, sample, index) => sample.totalMs > raw.samples[best].totalMs ? index : best,
    0,
  );
  const worst = raw.samples[worstIndex];
  const worstStageSum = STAGE_KEYS.reduce((sum, key) => sum + worst.stageMs[key], 0);
  const worstStageSharePct = {};
  for (const key of STAGE_KEYS) {
    worstStageSharePct[key] = round(worstStageSum === 0 ? 0 : (worst.stageMs[key] / worstStageSum) * 100, 2);
  }
  return {
    description,
    sampleCount: raw.samples.length,
    warmupCount: config.warmup,
    totalMs: totalStats,
    stages,
    stageSharePct,
    stageShareDenominator: 'sum of the five profiled stage durations',
    profiledStageShareOfTotalPct: round(totalSum === 0 ? 0 : (allStageSum / totalSum) * 100, 2),
    unattributedMs: summarize(unattributed),
    over10msP95: totalStats.p95 > TOTAL_BUDGET_MS,
    over10msMax: totalStats.max > TOTAL_BUDGET_MS,
    over10msSampleCount: raw.samples.filter((sample) => sample.totalMs > TOTAL_BUDGET_MS).length,
    largestStage: { name: largestStage, sharePct: stageSharePct[largestStage] },
    worstSample: {
      totalMs: round(worst.totalMs),
      stages: Object.fromEntries(STAGE_KEYS.map((key) => [key, round(worst.stageMs[key])])),
      stageSharePct: worstStageSharePct,
    },
    invariants: normalizedInvariants,
  };
}

function validateSelfTest(result) {
  assert.equal(result.fixture.sceneCandidates, FIXTURE_SCENE_CANDIDATES);
  assert.equal(result.fixture.uiEvents, FIXTURE_UI_EVENTS);
  assert.deepEqual(Object.keys(result.scenarios).sort(), SCENARIOS.map(([key]) => key).sort());
  for (const [name, scenario] of Object.entries(result.scenarios)) {
    assert.equal(scenario.sampleCount, result.config.samples, name + ' sampleCount');
    assert.equal(scenario.warmupCount, result.config.warmup, name + ' warmupCount');
    assert.equal(scenario.over10msP95, scenario.totalMs.p95 > 10, name + ' p95 budget flag');
    const total = scenario.totalMs;
    for (const key of ['min', 'median', 'p95', 'max']) {
      assert.equal(typeof total[key], 'number', name + '.totalMs.' + key);
      assert.ok(Number.isFinite(total[key]) && total[key] >= 0, name + '.totalMs.' + key + ' finite');
    }
    assert.ok(total.min <= total.median && total.median <= total.p95 && total.p95 <= total.max,
      name + ' total distribution must be monotonic');
    for (const key of STAGE_KEYS) {
      assert.equal(typeof scenario.stages[key].p95, 'number', name + '.' + key + '.p95');
      assert.equal(typeof scenario.stageSharePct[key], 'number', name + ' share ' + key);
    }
    const shareSum = Object.values(scenario.stageSharePct).reduce((sum, value) => sum + value, 0);
    assert.ok(Math.abs(shareSum - 100) <= 0.25, name + ' stage shares must total ~100, got ' + shareSum);
    for (const [key, value] of Object.entries(scenario.invariants)) {
      if (typeof value === 'boolean') assert.equal(value, true, name + ' invariant ' + key);
    }
  }
  const probes = result.scenarios;
  assert.ok(probes.steadySpotlight.invariants.zeroFieldDigestsAfterWarmup,
    'steady spotlight must not hash fields after warm-up');
  assert.ok(probes.sinceRevQuiet.invariants.minimalDeltaResponses,
    'quiet sinceRev must return only ts/rev/viewMode');
  assert.ok(probes.singleFieldChange.invariants.onlyUiEventsChanged,
    'single-field change must surface only uiEvents');
  assert.equal(probes.singleFieldChange.invariants.uiEventsDigestCallsAfterWarmup, result.config.samples,
    'single-field change must compute one uiEvents digest per measured sample');
  assert.equal(probes.keyReorderFallback.invariants.fallbackDigestCallsAfterWarmup, result.config.samples,
    'key-order-only samples must compute one fallback digest per measured sample');
  assert.ok(probes.keyReorderFallback.invariants.canonicalFallbackObserved,
    'key-order-only samples must hit canonical fallback digest');
  return true;
}

function printHuman(result) {
  console.log('inframe.observe tail benchmark (ms) — ' + result.node + ' ' + result.platform);
  console.log('fixture: ' + result.fixture.sceneCandidates + ' SceneCandidates + ' + result.fixture.uiEvents
    + ' UiEvents; warmup=' + result.config.warmup + ', samples=' + result.config.samples
    + ', profile=' + result.config.profileEnv);
  for (const [name, scenario] of Object.entries(result.scenarios)) {
    const t = scenario.totalMs;
    console.log(name + ' [' + scenario.description + ']: min=' + t.min + ' median=' + t.median
      + ' p95=' + t.p95 + ' max=' + t.max
      + (scenario.over10msP95 ? ' (p95 > 10ms)' : ''));
    console.log('  stage share: ' + STAGE_KEYS.map((key) => key + '=' + scenario.stageSharePct[key] + '%').join(' '));
    console.log('  largest stage: ' + scenario.largestStage.name + ' ' + scenario.largestStage.sharePct
      + '%; unattributed p95=' + scenario.unattributedMs.p95 + 'ms');
    if (scenario.over10msSampleCount > 0) {
      console.log('  >10ms samples: ' + scenario.over10msSampleCount + '; worst=' + scenario.worstSample.totalMs
        + 'ms, worst stage share=' + JSON.stringify(scenario.worstSample.stageSharePct));
    }
  }
  console.log('JSON available with --json.');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  process.env.INFRAME_OBSERVE_PROFILE = '1';
  const indexPath = new URL('../dist/src/index.js', import.meta.url);
  let runtimeModule;
  try {
    runtimeModule = await import(indexPath.href);
  } catch (error) {
    console.error('Cannot import built runtime at ' + indexPath.pathname + ': ' + error.message);
    console.error('Run: npm --workspace @inframe/runtime run build');
    process.exitCode = 2;
    return;
  }
  const { InframeRuntime, startInframeMcpHttpServer } = runtimeModule;
  if (typeof InframeRuntime !== 'function' || typeof startInframeMcpHttpServer !== 'function') {
    throw new Error('runtime dist is missing InframeRuntime/startInframeMcpHttpServer');
  }
  const config = { warmup: options.warmup, samples: options.samples };
  const results = {};
  for (const [name, description, run] of SCENARIOS) {
    const harness = await createHarness(InframeRuntime, startInframeMcpHttpServer);
    try {
      const raw = await run(harness, config);
      results[name] = summarizeScenario(name, description, raw, config);
    } finally {
      await harness.close();
    }
  }
  const output = {
    schema: 'inframe.observe-tail-bench.v1',
    description: 'Round58 reproducible desktop-free inframe.observe tail benchmark',
    node: process.version,
    platform: process.platform + '-' + process.arch,
    fixture: { sceneCandidates: FIXTURE_SCENE_CANDIDATES, uiEvents: FIXTURE_UI_EVENTS },
    config: {
      warmup: config.warmup,
      samples: config.samples,
      profileEnv: 'INFRAME_OBSERVE_PROFILE=1',
      timeClock: 'injected performance.now() SlaClock; totalMs = LocalSlaObservation.elapsedMs',
      stageShareDenominator: 'sum of the five profiled stage durations',
      percentile: 'linear interpolation over sorted metrics: p95 = 95th percentile',
      p95BudgetMs: TOTAL_BUDGET_MS,
    },
    scenarios: results,
  };
  if (options.selfTest) {
    validateSelfTest(output);
    output.selfTest = 'pass';
  }
  if (options.json) {
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    printHuman(output);
    if (options.selfTest) console.log('self-test: pass');
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
