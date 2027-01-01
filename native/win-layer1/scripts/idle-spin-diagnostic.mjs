#!/usr/bin/env node
// Repeatable #323 P1 idle-spin diagnostic for a *fresh* Release win-layer1.exe.
//
// It verifies deployed assets, spawns the daemon, settles, measures CPU-seconds
// per wall-second, thread count and working set for 30..60 seconds, then runs a
// bounded named-pipe / QPC observe smoke, gracefully shuts down via layer1.shutdown
// and verifies zero lingering daemon/WebView2 descendants. Any threshold miss or
// cleanup leak exits non-zero (never fake-green).
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const HERE = dirname(fileURLToPath(import.meta.url));
const NATIVE = resolve(HERE, '..');
const RELEASE = join(NATIVE, 'target', 'release');
const PIPE = '\\\\.\\pipe\\inframe-layer1-v2';
const SOURCE_ASSETS = join(NATIVE, 'assets', 'l1-host');
const DEPLOYED_ASSETS = join(RELEASE, 'assets', 'l1-host');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return fallback;
}
const durationSeconds = Number(arg('duration-seconds', '45'));
// Screening cap for this host: less than one third of the issue's historical
// 1.1194 CPU-s/s baseline (~0.35 is the math bound); 0.30 keeps a small margin
// while still failing loudly on the old 403 CPU-s / 6 min spin regression.
const maxCpuRate = Number(arg('max-cpu-rate', '0.30'));
const maxPipeP95Ms = Number(arg('max-pipe-p95-ms', '50'));
const maxObserveFirstMs = Number(arg('max-observe-first-ms', '300'));
const executable = resolve(arg('exe', join(RELEASE, 'win-layer1.exe')));
const pipeRuns = Number(arg('pipe-runs', '40'));
const observeRuns = Number(arg('observe-runs', '5'));
const PS = 'powershell.exe';

function sleep(ms) { return new Promise((resolveSleep) => setTimeout(resolveSleep, ms)); }
function rounded(value) { return Number(value.toFixed(3)); }
function mb(bytes) { return Number((bytes / 1048576).toFixed(2)); }
function pct(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))];
}
function psJson(script, timeout = 20000) {
  const out = execFileSync(PS, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024,
  }).trim();
  return out ? JSON.parse(out) : null;
}
function allWinLayer1() {
  const out = psJson("ConvertTo-Json -InputObject @(Get-Process -Name win-layer1 -ErrorAction SilentlyContinue | Select-Object Id,Path) -Compress");
  if (!out) return [];
  return Array.isArray(out) ? out : [out];
}
function allProcesses() {
  const out = psJson("ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name) -Compress");
  if (!out) return [];
  return Array.isArray(out) ? out : [out];
}
function descendants(rootPid) {
  const rows = allProcesses();
  const children = new Map();
  for (const row of rows) {
    const parent = Number(row.ParentProcessId);
    if (!Number.isFinite(parent)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(row);
  }
  const out = [];
  const queue = [Number(rootPid)];
  const seen = new Set(queue);
  while (queue.length) {
    const parent = queue.shift();
    for (const row of children.get(parent) ?? []) {
      const pid = Number(row.ProcessId);
      if (!Number.isFinite(pid) || seen.has(pid)) continue;
      seen.add(pid);
      out.push({ pid, name: String(row.Name || '') });
      queue.push(pid);
    }
  }
  return out;
}
function sampleProcess(pid) {
  const at = Date.now();
  const out = psJson(`$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { [pscustomobject]@{ cpuSeconds = [double]$p.TotalProcessorTime.TotalSeconds; threadCount = [int]$p.Threads.Count; workingSetBytes = [long]$p.WorkingSet64; peakWorkingSetBytes = [long]$p.PeakWorkingSet64 } | ConvertTo-Json -Compress }`);
  if (!out) return null;
  return { ...out, at };
}
function walkFiles(root) {
  if (!existsSync(root)) return [];
  const files = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) files.push(...walkFiles(path));
    else files.push(relative(root, path).split(sep).join('/'));
  }
  return files.sort();
}
function sha256File(path) { return createHash('sha256').update(readFileSync(path)).digest('hex').toUpperCase(); }
function verifyDeployment() {
  const source = walkFiles(SOURCE_ASSETS);
  const deployed = walkFiles(DEPLOYED_ASSETS);
  const missing = source.filter((path) => !deployed.includes(path));
  const hashes = source.filter((path) => existsSync(join(DEPLOYED_ASSETS, path)) && sha256File(join(SOURCE_ASSETS, path)) !== sha256File(join(DEPLOYED_ASSETS, path)));
  return {
    sourceFileCount: source.length,
    deployedFileCount: deployed.length,
    missingInDeployment: missing,
    hashMismatches: hashes,
    indexHtmlPresent: existsSync(join(DEPLOYED_ASSETS, 'index.html')),
    webView2LoaderPresent: existsSync(join(RELEASE, 'WebView2Loader.dll')),
    pass: source.length > 0 && source.length === deployed.length && missing.length === 0 && hashes.length === 0 && existsSync(join(DEPLOYED_ASSETS, 'index.html')) && existsSync(join(RELEASE, 'WebView2Loader.dll')),
  };
}

class RpcPipe {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.closedError = null;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      for (;;) {
        const index = this.buffer.indexOf('\n');
        if (index < 0) break;
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let message; try { message = JSON.parse(line); } catch { continue; }
        const entry = this.pending.get(message.id);
        if (!entry) continue;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`));
        else entry.resolve(message.result);
      }
    });
    socket.on('error', (error) => { this.closedError = error; this.rejectAll(`pipe error: ${error.message}`); });
    socket.on('close', () => { if (!this.closedError) this.rejectAll('pipe closed before response'); });
  }
  rejectAll(message) { for (const [, entry] of this.pending) { clearTimeout(entry.timer); entry.reject(new Error(message)); } this.pending.clear(); }
  rpc(method, params = {}, timeoutMs = 10000) {
    if (this.closedError) return Promise.reject(new Error(`pipe unavailable: ${this.closedError.message}`));
    const id = this.nextId++;
    return new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => { this.pending.delete(id); rejectRpc(new Error(`${method} timeout after ${timeoutMs}ms`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer });
      try { this.socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); rejectRpc(error); }
    });
  }
}

async function connectPipe(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const socket = net.createConnection(PIPE);
    const connected = await new Promise((resolveConnect) => {
      socket.once('connect', () => resolveConnect(true));
      socket.once('error', () => resolveConnect(false));
    });
    if (connected) return new RpcPipe(socket);
    socket.destroy();
    if (Date.now() >= deadline) throw new Error(`pipe did not become ready: ${PIPE}`);
    await sleep(100);
  }
}

async function timedRpc(pipe, method, params = {}, timeoutMs = 10000) {
  const started = performance.now();
  const result = await pipe.rpc(method, params, timeoutMs);
  return { ms: performance.now() - started, result };
}
function latencySummary(samples) {
  return { minMs: rounded(Math.min(...samples)), p50Ms: rounded(pct(samples, 0.5)), p95Ms: rounded(pct(samples, 0.95)), maxMs: rounded(Math.max(...samples)), samples: samples.length };
}

function stripAnsi(text) {
  return String(text).replace(/\u001b\[[0-9;]*m/g, '');
}

/** Parse one `wgc idle diagnostics` tracing line (fields may be quoted or bare). */
function parseWgcDiagLine(line) {
  if (!line.includes('wgc idle diagnostics')) return null;
  const field = (name) => {
    const match = new RegExp('(?:^|\\s)' + name + '=(?:"([^"]*)"|(\\S+))').exec(line);
    return match ? (match[1] ?? match[2]) : null;
  };
  const num = (name) => {
    const raw = field(name);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const frames = num('frames'), heavy = num('heavy'), small = num('small'), skipped = num('skipped');
  if (frames === null || heavy === null || small === null || skipped === null) return null;
  // Rust <=84f emits frames/skipped but not an explicit accepted field.
  const accepted = Math.max(0, frames - skipped);
  return { frames, heavy, small, skipped, accepted, acceptedFpsApprox: Number((accepted / 2).toFixed(3)) };
}

function wgcDiagnosticSummary(events, idleStartWall, idleEndWall) {
  const windows = events.map((event) => ({
    atWallMs: event.atWallMs,
    phase: idleStartWall > 0 && event.atWallMs >= idleStartWall
      ? (event.atWallMs <= idleEndWall ? 'idle' : 'postIdle')
      : 'preIdle',
    frames: event.frames, heavy: event.heavy, small: event.small, skipped: event.skipped,
    accepted: event.accepted, acceptedFpsApprox: event.acceptedFpsApprox,
  }));
  const idle = windows.filter((w) => w.phase === 'idle');
  const accepted = idle.reduce((sum, w) => sum + w.accepted, 0);
  const fps = idle.map((w) => w.acceptedFpsApprox);
  return {
    method: 'accepted = frames - skipped; acceptedFpsApprox = accepted / 2 (Rust log window is >=2000ms)',
    windows,
    idle: {
      windowCount: idle.length,
      acceptedFrames: accepted,
      acceptedFpsMeanApprox: idle.length > 0 ? Number((accepted / (idle.length * 2)).toFixed(3)) : null,
      acceptedFpsMinApprox: idle.length > 0 ? Math.min(...fps) : null,
      acceptedFpsMaxApprox: idle.length > 0 ? Math.max(...fps) : null,
    },
  };
}

async function main() {
  const report = { pass: false, durationSeconds, thresholds: { maxCpuRate, maxPipeP95Ms, maxObserveFirstMs }, checks: {} };
  if (!(durationSeconds >= 30 && durationSeconds <= 60)) throw new Error('--duration-seconds must be 30..60 for this diagnostic');
  if (!(maxCpuRate > 0)) throw new Error('--max-cpu-rate must be > 0');
  if (!existsSync(executable)) throw new Error(`release executable missing: ${executable}`);
  report.executable = { path: executable, bytes: statSync(executable).size, sha256: sha256File(executable) };
  report.deployment = verifyDeployment();
  report.checks.deploymentVerified = report.deployment.pass;

  const beforeDaemons = allWinLayer1();
  report.preflight = { existingWinLayer1: beforeDaemons };
  report.checks.noPreExistingDaemon = beforeDaemons.length === 0;
  if (!report.checks.noPreExistingDaemon) throw new Error('pre-existing win-layer1.exe/pipe detected; stop it before running this diagnostic');

  let child = null;
  let pipe = null;
  let shutdownRequested = false;
  let forcedKill = false;
  let ownedDescendantsBeforeShutdown = [];
  let stderrTail = '';
  let stdoutTail = '';
  let wgcLineBuffer = '';
  const wgcEvents = [];
  let idleWindowStartWall = 0;
  let idleWindowEndWall = 0;
  const wgcDiagRequested = Object.keys(process.env).some((key) => key.toUpperCase() === 'NEWTYPE_WGC_DIAG');
  const wgcRustLog = wgcDiagRequested ? 'warn,win_layer1::sense::platform=info' : 'warn';
  try {
    const spawnStarted = Date.now();
    child = spawn(executable, [], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, RUST_LOG: wgcRustLog, ...(wgcDiagRequested ? { NO_COLOR: '1' } : {}) } });
    const childPid = child.pid;
    report.daemonPid = childPid;
    child.stderr.on('data', (data) => { stderrTail = (stderrTail + stripAnsi(data.toString())).slice(-16000); });
    child.stdout.on('data', (data) => {
      const text = stripAnsi(data.toString());
      stdoutTail = (stdoutTail + text).slice(-16000);
      wgcLineBuffer += text;
      for (;;) {
        const newline = wgcLineBuffer.indexOf('\n');
        if (newline < 0) break;
        const line = wgcLineBuffer.slice(0, newline);
        wgcLineBuffer = wgcLineBuffer.slice(newline + 1);
        const parsed = parseWgcDiagLine(line);
        if (parsed !== null) wgcEvents.push({ atWallMs: Date.now(), ...parsed });
      }
      if (wgcLineBuffer.length > 16000) wgcLineBuffer = wgcLineBuffer.slice(-16000);
    });
    const exitPromise = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));
    pipe = await connectPipe(9000);
    report.startupReadyMs = Date.now() - spawnStarted;
    await pipe.rpc('layer1.ai.status', {}, 10000);

    // Warm capture/QPC before the strict idle window; observe returns the five QPC ticks + frequency.
    for (let i = 0; i < 2; i += 1) await pipe.rpc('layer1.observe', { includeUia: false, includeOcr: false, includeCaptureMeta: true }, 15000);
    const prePipe = [];
    for (let i = 0; i < 10; i += 1) { const started = performance.now(); await pipe.rpc('layer1.ai.status', {}, 5000); prePipe.push(performance.now() - started); }
    report.preIdlePipeSmoke = latencySummary(prePipe);

    await sleep(1500);
    let startSample = sampleProcess(childPid);
    if (!startSample) throw new Error('daemon exited before idle measurement started');
    const samples = [startSample];
    const idleStartWall = Date.now();
    idleWindowStartWall = idleStartWall;
    const targetEnd = idleStartWall + durationSeconds * 1000;
    while (Date.now() < targetEnd - 1000) {
      await sleep(Math.min(5000, Math.max(50, targetEnd - Date.now() - 1000)));
      const sample = sampleProcess(childPid);
      if (!sample) throw new Error('daemon exited during idle measurement');
      samples.push(sample);
    }
    await sleep(Math.max(0, targetEnd - Date.now()));
    const endSample = sampleProcess(childPid);
    if (!endSample) throw new Error('daemon exited before idle measurement end');
    idleWindowEndWall = endSample.at;
    samples.push(endSample);
    const measuredWallSeconds = (endSample.at - startSample.at) / 1000;
    const cpuDelta = endSample.cpuSeconds - startSample.cpuSeconds;
    const cpuRate = cpuDelta / measuredWallSeconds;
    report.idle = {
      requestedSeconds: durationSeconds,
      measuredWallSeconds: rounded(measuredWallSeconds),
      cpuSecondsBefore: rounded(startSample.cpuSeconds),
      cpuSecondsAfter: rounded(endSample.cpuSeconds),
      cpuSecondsDelta: rounded(cpuDelta),
      cpuSecondsPerWallSecond: rounded(cpuRate),
      historicalBaseline: { cpuSeconds: 403, wallSeconds: 360, cpuSecondsPerWallSecond: 1.1194 },
      improvementFactorVsHistorical: rounded(1.1194 / Math.max(cpuRate, 0.000001)),
      threads: { start: startSample.threadCount, end: endSample.threadCount, maxObserved: Math.max(...samples.map((s) => s.threadCount)) },
      workingSetMB: { start: mb(startSample.workingSetBytes), end: mb(endSample.workingSetBytes), maxObserved: mb(Math.max(...samples.map((s) => s.workingSetBytes))) },
      samples: samples.map((s) => ({ atWallMs: s.at - samples[0].at, cpuSeconds: rounded(s.cpuSeconds), threads: s.threadCount, workingSetMB: mb(s.workingSetBytes) })),
    };
    report.checks.cpuRateWithinThreshold = cpuRate <= maxCpuRate;

    const pipeSamples = [];
    for (let i = 0; i < pipeRuns; i += 1) { const started = performance.now(); await pipe.rpc('layer1.ai.status', {}, 5000); pipeSamples.push(performance.now() - started); }
    report.postIdlePipeSmoke = { ...latencySummary(pipeSamples), method: 'layer1.ai.status' };
    report.checks.pipeSmokeP95WithinThreshold = report.postIdlePipeSmoke.p95Ms <= maxPipeP95Ms;

    const observeSamples = [];
    let observeFirst = null;
    for (let i = 0; i < observeRuns; i += 1) {
      const timed = await timedRpc(pipe, 'layer1.observe', { includeUia: false, includeOcr: false, includeCaptureMeta: true }, 15000);
      observeSamples.push(timed.ms);
      if (i === 0) observeFirst = timed.result;
    }
    const capture = observeFirst && observeFirst.capture ? observeFirst.capture : null;
    const ticks = capture && Array.isArray(capture.qpcTicks) ? capture.qpcTicks : (observeFirst && Array.isArray(observeFirst.qpcTicks) ? observeFirst.qpcTicks : null);
    const qpcFreq = (capture && capture.qpcFreqHz) || (observeFirst && observeFirst.qpcFreqHz) || null;
    const qpcValid = Number.isFinite(Number(qpcFreq)) && Number(qpcFreq) > 0 && Array.isArray(ticks) && ticks.length === 5 && ticks.every((v) => Number.isFinite(Number(v))) && ticks.every((v, i) => i === 0 || Number(v) >= Number(ticks[i - 1]));
    report.observeSmoke = {
      method: 'layer1.observe', params: { includeUia: false, includeOcr: false, includeCaptureMeta: true },
      firstMs: rounded(observeSamples[0]), p95Ms: rounded(pct(observeSamples, 0.95)), maxMs: rounded(Math.max(...observeSamples)), samples: observeSamples.map(rounded),
      capturePresent: Boolean(capture), qpcFreqHz: qpcFreq, qpcTicks: ticks, qpcTicksMonotonic: qpcValid,
      timestampQpcUs: capture ? capture.timestampQpcUs : (observeFirst ? observeFirst.timestampQpcUs : null),
    };
    report.checks.observeFirstWithinThreshold = observeSamples[0] <= maxObserveFirstMs;
    report.checks.qpcHandshakeValid = qpcValid;

    ownedDescendantsBeforeShutdown = descendants(childPid);
    report.ownedDescendantsBeforeShutdown = ownedDescendantsBeforeShutdown;
    const shutdown = await pipe.rpc('layer1.shutdown', {}, 10000);
    shutdownRequested = true;
    report.shutdown = { requested: true, response: shutdown };
    try { pipe.socket.destroy(); } catch {}
    pipe = null;
    const exited = await Promise.race([exitPromise, sleep(15000).then(() => null)]);
    if (!exited) {
      forcedKill = true;
      try { child.kill(); } catch {}
      await exitPromise;
      report.shutdown.forcedKill = true;
    } else {
      report.shutdown.exit = exited;
    }
    await sleep(750);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.stderrTail = stderrTail;
  } finally {
    if (child && child.exitCode === null) {
      if (!shutdownRequested && pipe) { try { await pipe.rpc('layer1.shutdown', {}, 5000); shutdownRequested = true; } catch {} }
      try { pipe && pipe.socket.destroy(); } catch {}
      const exited = await Promise.race([new Promise((resolveExit) => child.once('exit', resolveExit)), sleep(10000).then(() => null)]);
      if (!exited) { forcedKill = true; try { child.kill(); } catch {} }
    }
  }

  const afterDaemons = allWinLayer1();
  const lingeringOwned = ownedDescendantsBeforeShutdown.filter((row) => {
    try { process.kill(row.pid, 0); return true; } catch { return false; }
  });
  report.cleanup = {
    shutdownRequested, forcedKill,
    lingeringWinLayer1: afterDaemons,
    lingeringOwnedDescendants: lingeringOwned,
    pass: shutdownRequested && !forcedKill && afterDaemons.length === 0 && lingeringOwned.length === 0,
  };
  report.checks.cleanShutdownAndZeroLingering = report.cleanup.pass;
  report.wgcDiagnostics = wgcDiagnosticSummary(wgcEvents, idleWindowStartWall, idleWindowEndWall);
  if (wgcDiagRequested) report.checks.wgcDiagnosticsCaptured = report.wgcDiagnostics.idle.windowCount > 0;
  report.stdoutTail = stdoutTail;
  report.pass = Object.values(report.checks).every(Boolean);
  report.stderrTail = report.stderrTail || stderrTail;
  console.log(JSON.stringify(report, null, 2));
  return report.pass ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  console.log(JSON.stringify({ pass: false, error: error instanceof Error ? error.message : String(error) }, null, 2));
  process.exitCode = 1;
});
