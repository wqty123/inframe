#!/usr/bin/env node
/**
 * Newtype 3-tier dev loop helper.
 *
 * Tier 1 (host assets): watch assets/l1-host, mirror changed files to the
 *   running dev profile's target assets dir, then reload the dev WebView2 page
 *   through its private Chrome DevTools Protocol port (or a debugHostMessage
 *   fallback) without touching Rust.
 * Tier 2 (Rust dev loop): incremental cargo build --profile dev with
 *   CARGO_PROFILE_DEV_DEBUG=0 / CARGO_BUILD_JOBS=1 / shared CARGO_TARGET_DIR,
 *   then safely stop only the verified debug win-layer1.exe and start it
 *   hidden, waiting for the named pipe before reporting readiness.
 * Tier 3 is left to CI/releases (do not use this watcher for release builds).
 *
 * Usage:
 *   node native/win-layer1/scripts/dev_watch.mjs watch
 *   node native/win-layer1/scripts/dev_watch.mjs signal
 *   node native/win-layer1/scripts/dev_watch.mjs restart
 *   node native/win-layer1/scripts/dev_watch.mjs dev
 *   node native/win-layer1/scripts/dev_watch.mjs status
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');

export const DEV_PIPE_NAME = '\\\\.\\pipe\\newtype-layer1-v2';
export const DEV_RELOAD_KIND = 'newtype.dev.reload';
export const DEFAULT_DEVTOOLS_PORT = 9333;
export const DEFAULT_CARGO_TARGET_DIR = getEnvValue(process.env, 'CARGO_TARGET_DIR') || path.join(REPO_ROOT, 'native', 'win-layer1', 'target');
export const DEFAULT_DEV_EXE = path.join(DEFAULT_CARGO_TARGET_DIR, 'debug', 'win-layer1.exe');
export const DEFAULT_SOURCE_DIR = path.join(REPO_ROOT, 'native', 'win-layer1', 'assets', 'l1-host');
export const DEFAULT_TARGET_ASSETS_DIR = path.join(DEFAULT_CARGO_TARGET_DIR, 'debug', 'assets', 'l1-host');
export const DEFAULT_MANIFEST = path.join(REPO_ROOT, 'native', 'win-layer1', 'Cargo.toml');
export const DEFAULT_DEBOUNCE_MS = 120;
export const DEFAULT_RELOAD_TIMEOUT_MS = 1500;
export const DEFAULT_READY_TIMEOUT_MS = 20000;
export const DEFAULT_STOP_TIMEOUT_MS = 10000;
export const DEFAULT_STATE_FILE = path.join(os.tmpdir(), 'newtype-dev-watch-s2.json');
/** No machine-specific PIDs are protected by default; supply --protect-pid or NEWTYPE_DEV_PROTECT_PIDS. */
export const PROTECTED_PIDS = Object.freeze([]);
/** Default protected port remains 39272; override with --protect-port or NEWTYPE_DEV_PROTECT_PORTS. */
export const PROTECTED_PORTS = Object.freeze([39272]);

const IGNORED_ASSET_RE = /(?:^|[\\/])(?:\.DS_Store|Thumbs\.db|desktop\.ini)$|(?:\.tmp|\.swp|~)$/i;

export function isIgnoredHostAssetPath(relativePath) {
  return typeof relativePath === 'string' && IGNORED_ASSET_RE.test(relativePath);
}

/** Dependency-free recursive source -> target asset mirror (content-compared). */
export function syncHostAssets(sourceDir, targetDir) {
  const copied = [];
  let unchanged = 0;
  const walk = (relativeDir) => {
    const sourceCurrent = path.join(sourceDir, relativeDir);
    const targetCurrent = path.join(targetDir, relativeDir);
    fs.mkdirSync(targetCurrent, { recursive: true });
    for (const entry of fs.readdirSync(sourceCurrent, { withFileTypes: true })) {
      const relative = relativeDir ? path.join(relativeDir, entry.name) : entry.name;
      if (isIgnoredHostAssetPath(relative)) continue;
      if (entry.isDirectory()) { walk(relative); continue; }
      if (!entry.isFile()) continue;
      const sourceFile = path.join(sourceDir, relative);
      const targetFile = path.join(targetDir, relative);
      const sourceBytes = fs.readFileSync(sourceFile);
      let same = false;
      try { same = fs.readFileSync(targetFile).equals(sourceBytes); } catch { same = false; }
      if (same) { unchanged += 1; continue; }
      fs.copyFileSync(sourceFile, targetFile);
      copied.push(relative.split(path.sep).join('/'));
    }
  };
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error('host asset source directory missing: ' + sourceDir);
  }
  walk('');
  return { copied, unchanged, total: copied.length + unchanged };
}

export function createDebouncer(waitMs, fire, timerApi = globalThis) {
  let timer = null;
  let pendingReason = '';
  let pendingCount = 0;
  const clear = () => {
    if (timer !== null) { timerApi.clearTimeout(timer); timer = null; }
  };
  return {
    trigger(reason = '') {
      pendingReason = reason;
      pendingCount += 1;
      clear();
      timer = timerApi.setTimeout(() => {
        timer = null;
        const reasonAtFire = pendingReason;
        const countAtFire = pendingCount;
        pendingReason = '';
        pendingCount = 0;
        fire(reasonAtFire, countAtFire);
      }, waitMs);
    },
    flush() {
      if (timer === null) return false;
      clear();
      const reasonAtFire = pendingReason;
      const countAtFire = pendingCount;
      pendingReason = '';
      pendingCount = 0;
      fire(reasonAtFire, countAtFire);
      return true;
    },
    cancel() {
      clear();
      pendingReason = '';
      pendingCount = 0;
    },
    get pending() { return timer !== null; },
    get pendingCount() { return pendingCount; },
  };
}

/**
 * Recursive watcher with editor-noise filtering and a single trailing debounced
 * callback. Returns { close() }; watchImpl can be replaced by unit tests.
 */
export function watchHostAssets({
  sourceDir,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  onFire,
  onError,
  watchImpl = fs.watch,
  timerApi = globalThis,
}) {
  let closed = false;
  let watcher = null;
  const debouncer = createDebouncer(debounceMs, (reason, count) => {
    if (closed) return;
    try {
      const result = onFire({ reason, count });
      if (result && typeof result.catch === 'function') result.catch((error) => onError?.(error));
    } catch (error) { onError?.(error); }
  }, timerApi);
  try {
    watcher = watchImpl(sourceDir, { recursive: true }, (eventType, filename) => {
      if (closed) return;
      const name = filename === null || filename === undefined ? '' : String(filename);
      if (isIgnoredHostAssetPath(name)) return;
      debouncer.trigger(eventType + ':' + name);
    });
  } catch (error) {
    onError?.(error);
    throw error;
  }
  watcher.on?.('error', (error) => onError?.(error));
  return {
    close() {
      if (closed) return;
      closed = true;
      debouncer.cancel();
      try { watcher.close(); } catch {}
    },
    get closed() { return closed; },
  };
}

export function getEnvValue(env, name) {
  const key = Object.keys(env || {}).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

export function defaultCargoTargetDir(env = process.env) {
  return getEnvValue(env, 'CARGO_TARGET_DIR') || path.join(REPO_ROOT, 'native', 'win-layer1', 'target');
}

/** Parse repeatable/comma-separated positive integer IDs/ports for protective options. */
export function parsePositiveIntegerList(raw, label = 'id') {
  if (raw === undefined || raw === null) return [];
  const out = [];
  const seen = new Set();
  for (const part of String(raw).split(/[\s,]+/)) {
    if (!part) continue;
    const value = Number(part);
    if (!Number.isInteger(value) || value <= 0) throw new Error('invalid ' + label + ': ' + part);
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function findMingwBin(env = process.env) {
  const pathValue = getEnvValue(env, 'PATH') || '';
  const entries = pathValue.split(';').map((entry) => entry.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const preferred = entries.find((entry) => /mingw64[\\/]bin$/i.test(entry) && fs.existsSync(path.join(entry, 'gcc.exe')));
  if (preferred) return preferred;
  const fallback = entries.find((entry) => fs.existsSync(path.join(entry, 'gcc.exe')));
  return fallback ?? null;
}

export function defaultGnuLinkerPath() {
  return path.join(
    os.homedir(), '.rustup', 'toolchains', 'stable-x86_64-pc-windows-gnu',
    'lib', 'rustlib', 'x86_64-pc-windows-gnu', 'bin', 'self-contained',
    'x86_64-w64-mingw32-gcc.exe',
  );
}

/**
 * Exact dev-profile environment required by S2 bindings. Keeps mingw64\\bin
 * first on PATH (never prepends self-contained) and supplies the GNU linker via
 * RUSTFLAGS.
 */
export function buildDevBuildEnv(baseEnv = process.env, options = {}) {
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const mingwBin = options.mingwBin ?? findMingwBin(env);
  if (mingwBin) {
    const current = String(env[pathKey] ?? '');
    const rest = current.split(';').map((entry) => entry.trim()).filter((entry) => entry && path.win32.normalize(entry).toLowerCase() !== path.win32.normalize(mingwBin).toLowerCase());
    env[pathKey] = [mingwBin, ...rest].join(';');
  }
  env.CARGO_TARGET_DIR = options.targetDir ?? getEnvValue(env, 'CARGO_TARGET_DIR') ?? DEFAULT_CARGO_TARGET_DIR;
  env.CARGO_BUILD_JOBS = '1';
  env.CARGO_PROFILE_DEV_DEBUG = '0';
  env.CARGO_INCREMENTAL = '1';
  env.RUSTFLAGS = '-C linker=' + (options.linkerPath ?? defaultGnuLinkerPath());
  return env;
}

export function buildDevBuildArgs(manifestPath = DEFAULT_MANIFEST) {
  return ['build', '--manifest-path', manifestPath, '--profile', 'dev', '--bin', 'win-layer1'];
}

export function resolveCargoBinary(env = process.env) {
  const candidates = [getEnvValue(env, 'CARGO'), path.join(os.homedir(), '.cargo', 'bin', 'cargo.exe'), 'cargo.exe'];
  return candidates.find((candidate) => candidate && (candidate === 'cargo.exe' || fs.existsSync(candidate))) ?? 'cargo.exe';
}

export function withWebView2DebugPort(baseEnv, port) {
  const env = { ...baseEnv };
  const key = Object.keys(env).find((entry) => entry.toLowerCase() === 'webview2_additional_browser_arguments')
    ?? 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS';
  const existing = String(env[key] ?? '').trim();
  const flag = '--remote-debugging-port=' + port;
  const withoutPort = existing.split(/\s+/).filter((part) => part && !/^--remote-debugging-port(?:=|$)/i.test(part));
  env[key] = [...withoutPort, flag].join(' ');
  return env;
}

export function parseRuntimeSnapshot(raw) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw.trim() || '{}') : (raw ?? {});
  const processList = Array.isArray(parsed.processes) ? parsed.processes : parsed.processes ? [parsed.processes] : [];
  const ownerList = Array.isArray(parsed.protectedPortOwners)
    ? parsed.protectedPortOwners
    : parsed.protectedPortOwners !== undefined && parsed.protectedPortOwners !== null ? [parsed.protectedPortOwners] : [];
  const processes = processList.map((item) => ({
    pid: Number(item.Id ?? item.pid),
    name: String(item.ProcessName ?? item.name ?? '').replace(/\.exe$/i, '').toLowerCase(),
    executablePath: String(item.Path ?? item.executablePath ?? ''),
  })).filter((item) => Number.isInteger(item.pid) && item.pid > 0);
  const protectedPortOwners = ownerList.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0);
  return { processes, protectedPortOwners };
}

export function cargoConflictProcesses(snapshot) {
  return (snapshot?.processes ?? []).filter((process) => process.name === 'cargo' || process.name === 'rustc');
}

export function selectDevInstance({
  processes,
  devExe = DEFAULT_DEV_EXE,
  protectedPids = PROTECTED_PIDS,
  protectedPortOwners = [],
  preferredPid = undefined,
}) {
  const normalizedDev = path.resolve(String(devExe)).toLowerCase();
  if (path.basename(normalizedDev) !== 'win-layer1.exe' || path.basename(path.dirname(normalizedDev)) !== 'debug') {
    return { ok: false, code: 'invalid-dev-exe', error: 'refusing non-debug dev executable path: ' + devExe };
  }
  const candidates = (processes ?? []).filter((process) => {
    const name = String(process.name ?? '').replace(/\.exe$/i, '').toLowerCase();
    const exe = process.executablePath ? path.resolve(String(process.executablePath)).toLowerCase() : '';
    return name === 'win-layer1' && exe === normalizedDev;
  });
  const protectedSet = new Set([...protectedPids].map(Number));
  const portOwnerSet = new Set([...protectedPortOwners].map(Number));
  for (const candidate of candidates) {
    if (protectedSet.has(candidate.pid) || portOwnerSet.has(candidate.pid)) {
      return { ok: false, code: 'protected-process', pid: candidate.pid, error: 'refusing to stop protected PID ' + candidate.pid };
    }
  }
  if (candidates.length === 0) return { ok: true, pid: null, process: null, status: 'not-running' };
  if (preferredPid !== undefined) {
    const preferred = candidates.find((candidate) => candidate.pid === Number(preferredPid));
    if (preferred) return { ok: true, pid: preferred.pid, process: preferred, status: 'running' };
  }
  if (candidates.length > 1) {
    return { ok: false, code: 'ambiguous-dev-instance', error: 'multiple dev win-layer1.exe processes: ' + candidates.map((c) => c.pid).join(', ') };
  }
  return { ok: true, pid: candidates[0].pid, process: candidates[0], status: 'running' };
}

export async function stopDevProcess(pid, options = {}) {
  const now = options.now ?? (() => performance.now());
  const started = now();
  const killImpl = options.killImpl ?? ((targetPid) => spawnSync('taskkill', ['/PID', String(targetPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS }));
  const isAlive = options.isAlive ?? ((targetPid) => { try { process.kill(targetPid, 0); return true; } catch { return false; } });
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  try { killImpl(pid); } catch (error) { return { ok: false, error: String(error), elapsedMs: now() - started }; }
  const deadline = now() + timeoutMs;
  while (isAlive(pid)) {
    if (now() >= deadline) return { ok: false, error: 'dev process did not exit', elapsedMs: now() - started };
    await sleep(50);
  }
  return { ok: true, elapsedMs: now() - started };
}

export function defaultPipeProbe(pipePath) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ path: pipePath });
    const finish = (ok) => { if (settled) return; settled = true; try { socket.destroy(); } catch {} resolve(ok); };
    const timer = setTimeout(() => finish(false), 250);
    socket.once('connect', () => { clearTimeout(timer); finish(true); });
    socket.once('error', () => { clearTimeout(timer); finish(false); });
  });
}

export async function waitForPipeReady(pipePath = DEV_PIPE_NAME, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const pollMs = options.pollMs ?? 50;
  const probe = options.probe ?? defaultPipeProbe;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const started = now();
  let attempts = 0;
  let lastError = '';
  while (true) {
    attempts += 1;
    try {
      if (await probe(pipePath)) {
        return { ready: true, attempts, elapsedMs: Math.max(0, now() - started), error: lastError };
      }
    } catch (error) { lastError = error instanceof Error ? error.message : String(error); }
    const elapsed = Math.max(0, now() - started);
    if (elapsed >= timeoutMs) return { ready: false, attempts, elapsedMs: elapsed, error: lastError || 'pipe not ready within timeout' };
    await sleep(Math.min(pollMs, Math.max(1, timeoutMs - elapsed)));
  }
}

export function buildPipeRpcRequest(id, method, params = {}) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
}

export async function pipeRpc(pipePath, method, params = {}, options = {}) {
  const timeoutMs = options.timeoutMs ?? 3000;
  const now = options.now ?? (() => performance.now());
  const started = now();
  const requestId = options.id ?? 1;
  return await new Promise((resolve) => {
    let settled = false;
    let dispatched = false;
    let buffer = '';
    const socket = net.createConnection({ path: pipePath });
    const finish = (ok, result, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve({ ok, dispatched, result, error: error ?? '', elapsedMs: Math.max(0, now() - started) });
    };
    const timer = setTimeout(() => finish(false, undefined, 'pipe rpc timeout after ' + timeoutMs + 'ms'), timeoutMs);
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      try { socket.write(buildPipeRpcRequest(requestId, method, params)); dispatched = true; }
      catch (error) { finish(false, undefined, String(error)); }
    });
    socket.on('data', (chunk) => {
      buffer += String(chunk);
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id !== requestId) continue;
        if (message.error) finish(false, undefined, String(message.error.message ?? message.error.code ?? 'rpc error'));
        else finish(true, message.result);
        return;
      }
    });
    socket.on('error', (error) => finish(false, undefined, error.message));
    socket.on('close', () => { if (!settled) finish(false, undefined, 'pipe closed before response'); });
  });
}

export async function reloadViaPipe(pipePath = DEV_PIPE_NAME, options = {}) {
  const response = await pipeRpc(pipePath, 'layer1.debugHostMessage', {
    message: { kind: DEV_RELOAD_KIND },
  }, { timeoutMs: options.timeoutMs ?? DEFAULT_RELOAD_TIMEOUT_MS });
  return {
    ok: response.ok,
    transport: 'pipe',
    dispatched: response.dispatched,
    elapsedMs: response.elapsedMs,
    ...(response.ok ? {} : { error: response.error || 'debugHostMessage failed (is this a dev/debug build?)' }),
  };
}

export function pickCdpPageTarget(targets) {
  if (!Array.isArray(targets)) return null;
  const pages = targets.filter((target) => target && target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string' && target.webSocketDebuggerUrl.length > 0);
  if (pages.length === 0) return null;
  const preferred = pages.find((target) => /newtype/i.test(String(target.url ?? '')));
  if (preferred) return preferred;
  const nonBlank = pages.filter((target) => typeof target.url === 'string' && target.url.length > 0 && !target.url.startsWith('about:'));
  if (nonBlank.length === 1) return nonBlank[0];
  return pages.length === 1 ? pages[0] : null;
}

export async function reloadViaCdp(options = {}) {
  const port = options.port ?? DEFAULT_DEVTOOLS_PORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RELOAD_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  const now = options.now ?? (() => performance.now());
  const started = now();
  const base = { transport: 'cdp', dispatched: false, elapsedMs: 0 };
  if (typeof fetchImpl !== 'function') return { ...base, elapsedMs: now() - started, error: 'fetch unavailable' };
  if (typeof WebSocketImpl !== 'function') return { ...base, elapsedMs: now() - started, error: 'WebSocket unavailable' };
  let response;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(timeoutMs, 500));
    try { response = await fetchImpl('http://127.0.0.1:' + port + '/json/list', { signal: controller.signal }); }
    finally { clearTimeout(timeout); }
  } catch (error) {
    return { ...base, elapsedMs: now() - started, error: 'CDP unreachable: ' + (error instanceof Error ? error.message : String(error)) };
  }
  if (!response || !response.ok) return { ...base, elapsedMs: now() - started, error: 'CDP target list HTTP ' + (response ? response.status : 'missing') };
  let targets;
  try { targets = await response.json(); } catch (error) { return { ...base, elapsedMs: now() - started, error: 'CDP target list invalid JSON' }; }
  const target = pickCdpPageTarget(targets);
  if (!target) return { ...base, elapsedMs: now() - started, error: 'CDP has no unambiguous page target' };
  try {
    const socket = new WebSocketImpl(target.webSocketDebuggerUrl);
    return await new Promise((resolve) => {
      let settled = false;
      let dispatched = false;
      const finish = (ok, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.close(); } catch {}
        resolve({ ok, transport: 'cdp', dispatched, elapsedMs: Math.max(0, now() - started), targetUrl: String(target.url ?? ''), ...(ok ? {} : { error }) });
      };
      const timer = setTimeout(() => finish(false, dispatched ? 'CDP reload timed out after ' + timeoutMs + 'ms' : 'CDP websocket open timed out'), timeoutMs);
      const send = (payload) => socket.send(JSON.stringify(payload));
      socket.addEventListener('open', () => { send({ id: 1, method: 'Page.enable' }); });
      socket.addEventListener('message', (event) => {
        let message;
        try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
        if (message.id === 1) {
          if (message.error) { finish(false, 'Page.enable: ' + String(message.error.message ?? 'error')); return; }
          send({ id: 2, method: 'Page.reload', params: { ignoreCache: true } });
          dispatched = true;
          return;
        }
        if (message.id === 2) { if (message.error) finish(false, 'Page.reload: ' + String(message.error.message ?? 'error')); return; }
        if (message.method === 'Page.loadEventFired') finish(true);
      });
      socket.addEventListener('error', () => finish(false, 'CDP websocket error'));
      socket.addEventListener('close', () => { if (!settled) finish(false, 'CDP websocket closed before page load'); });
    });
  } catch (error) {
    return { ...base, elapsedMs: now() - started, error: 'CDP websocket failed: ' + (error instanceof Error ? error.message : String(error)) };
  }
}

export async function reloadHostAssets(options = {}) {
  const now = options.now ?? (() => performance.now());
  const started = now();
  const transport = options.transport ?? 'auto';
  const timeoutMs = options.timeoutMs ?? DEFAULT_RELOAD_TIMEOUT_MS;
  const reloadCdp = options.reloadCdp ?? reloadViaCdp;
  const reloadPipe = options.reloadPipe ?? reloadViaPipe;
  let cdpError = '';
  if (transport === 'cdp' || transport === 'auto') {
    const cdpResult = await reloadCdp({ port: options.devtoolsPort ?? DEFAULT_DEVTOOLS_PORT, timeoutMs });
    if (cdpResult.ok) return { ...cdpResult, totalElapsedMs: now() - started };
    if (cdpResult.dispatched || transport === 'cdp') return { ...cdpResult, totalElapsedMs: now() - started };
    cdpError = cdpResult.error ?? '';
  }
  const pipeResult = await reloadPipe(options.pipePath ?? DEV_PIPE_NAME, { timeoutMs });
  return { ...pipeResult, ...(transport === 'auto' && cdpError ? { cdpError } : {}), totalElapsedMs: now() - started };
}

function readRuntimeSnapshot(protectedPorts = PROTECTED_PORTS) {
  const ports = [...new Set((protectedPorts ?? []).map((port) => Number(port)).filter((port) => Number.isInteger(port) && port > 0))];
  const ownersExpression = ports.length === 0
    ? '@()'
    : "@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { @(" + ports.join(',') + ") -contains $_.LocalPort } | Select-Object -ExpandProperty OwningProcess -Unique)";
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$ps = @(Get-Process -Name cargo,rustc,win-layer1 -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,Path)",
    "$owners = " + ownersExpression,
    "ConvertTo-Json -Depth 4 -Compress -InputObject ([pscustomobject]@{processes=$ps; protectedPortOwners=$owners})",
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
    windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error) throw result.error;
  return parseRuntimeSnapshot(result.stdout || '{}');
}

function writeState(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
  } catch {}
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function clearState(file) {
  try { fs.rmSync(file, { force: true }); } catch {}
}

function logInfo(line) {
  process.stdout.write('[dev-watch] ' + line + '\n');
}

function printUsage() {
  process.stdout.write([
    'Usage: node native/win-layer1/scripts/dev_watch.mjs <watch|signal|restart|dev|status> [options]',
    '  watch    watch assets/l1-host, mirror target assets, reload dev WebView2 (default)',
    '  signal   sync once and send one reload signal',
    '  restart  incremental dev-profile cargo build + safe dev win-layer1 stop/start',
    '  dev      restart, then watch host assets',
    '  status   inspect Cargo conflict, dev process selection and pipe state',
    'Options: --debounce-ms N --reload-timeout-ms N --ready-timeout-ms N --wait-cargo-ms N',
    '         --transport auto|cdp|pipe --devtools-port N --target-dir DIR --dev-exe FILE',
    '         --source-dir DIR --target-assets-dir DIR --pipe NAME --state-file FILE',
    '         --protect-pid ID[,ID...] (repeatable or NEWTYPE_DEV_PROTECT_PIDS)',
    '         --protect-port PORT[,PORT...] (repeatable or NEWTYPE_DEV_PROTECT_PORTS)',
    '         --no-sync --no-build --help',
    '',
  ].join('\n'));
}

export function parseDevWatchArgs(argv = [], env = process.env) {
  const envProtectedPids = parsePositiveIntegerList(getEnvValue(env, 'NEWTYPE_DEV_PROTECT_PIDS'), 'protected PID');
  const envProtectedPortsRaw = getEnvValue(env, 'NEWTYPE_DEV_PROTECT_PORTS');
  const protectedPorts = envProtectedPortsRaw === undefined
    ? [...PROTECTED_PORTS]
    : parsePositiveIntegerList(envProtectedPortsRaw, 'protected port');
  const options = {
    command: 'watch', debounceMs: DEFAULT_DEBOUNCE_MS, reloadTimeoutMs: DEFAULT_RELOAD_TIMEOUT_MS,
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS, stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS,
    waitCargoMs: 0, transport: 'auto', devtoolsPort: DEFAULT_DEVTOOLS_PORT,
    sourceDir: DEFAULT_SOURCE_DIR, targetDir: defaultCargoTargetDir(env), targetAssetsDir: undefined,
    devExe: undefined, pipePath: DEV_PIPE_NAME, stateFile: DEFAULT_STATE_FILE,
    protectedPids: envProtectedPids, protectedPorts,
    sync: true, build: true, help: false, json: false,
  };
  const commands = new Set(['watch', 'signal', 'restart', 'dev', 'status']);
  const valueFlags = new Set(['debounce-ms', 'reload-timeout-ms', 'ready-timeout-ms', 'stop-timeout-ms', 'wait-cargo-ms', 'devtools-port', 'transport', 'dev-exe', 'target-dir', 'source-dir', 'target-assets-dir', 'pipe', 'state-file', 'protect-pid', 'protect-port']);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--no-sync') { options.sync = false; continue; }
    if (arg === '--no-build') { options.build = false; continue; }
    if (arg === '--json') { options.json = true; continue; }
    if (arg === '--once') { options.command = 'signal'; continue; }
    if (commands.has(arg) && options.command === 'watch') { options.command = arg; continue; }
    if (arg.startsWith('--')) {
      const equal = arg.indexOf('=');
      const name = equal >= 0 ? arg.slice(2, equal) : arg.slice(2);
      if (!valueFlags.has(name)) throw new Error('unknown option --' + name);
      const value = equal >= 0 ? arg.slice(equal + 1) : argv[++index];
      if (value === undefined) throw new Error('missing value for --' + name);
      if (name === 'debounce-ms') options.debounceMs = Number(value);
      else if (name === 'reload-timeout-ms') options.reloadTimeoutMs = Number(value);
      else if (name === 'ready-timeout-ms') options.readyTimeoutMs = Number(value);
      else if (name === 'stop-timeout-ms') options.stopTimeoutMs = Number(value);
      else if (name === 'wait-cargo-ms') options.waitCargoMs = Number(value);
      else if (name === 'devtools-port') options.devtoolsPort = Number(value);
      else if (name === 'transport') options.transport = value;
      else if (name === 'dev-exe') options.devExe = value;
      else if (name === 'target-dir') options.targetDir = value;
      else if (name === 'source-dir') options.sourceDir = value;
      else if (name === 'target-assets-dir') options.targetAssetsDir = value;
      else if (name === 'pipe') options.pipePath = value;
      else if (name === 'state-file') options.stateFile = value;
      else if (name === 'protect-pid') {
        for (const id of parsePositiveIntegerList(value, 'protected PID')) {
          if (!options.protectedPids.includes(id)) options.protectedPids.push(id);
        }
      } else if (name === 'protect-port') {
        for (const port of parsePositiveIntegerList(value, 'protected port')) {
          if (!options.protectedPorts.includes(port)) options.protectedPorts.push(port);
        }
      }
      continue;
    }
    if (options.command === 'watch' && commands.has(arg)) options.command = arg;
    else throw new Error('unknown argument ' + arg);
  }
  if (options.transport !== 'auto' && options.transport !== 'cdp' && options.transport !== 'pipe') throw new Error('transport must be auto, cdp or pipe');
  for (const field of ['debounceMs', 'reloadTimeoutMs', 'readyTimeoutMs', 'stopTimeoutMs', 'waitCargoMs', 'devtoolsPort']) {
    if (!Number.isFinite(options[field]) || options[field] < 0) throw new Error('invalid numeric option ' + field);
  }
  if (options.debounceMs < 1 || options.devtoolsPort < 1) throw new Error('debounceMs and devtoolsPort must be positive');
  options.targetDir = options.targetDir || defaultCargoTargetDir(env);
  options.targetAssetsDir = options.targetAssetsDir || path.join(options.targetDir, 'debug', 'assets', 'l1-host');
  const defaultDevExe = path.join(options.targetDir, 'debug', 'win-layer1.exe');
  options.devExe = options.devExe || defaultDevExe;
  return options;
}

async function waitForCargoIdle(options, deps = {}) {
  const readSnapshot = deps.readSnapshot ?? (() => readRuntimeSnapshot(options.protectedPorts));
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const waitMs = options.waitCargoMs ?? 0;
  const started = performance.now();
  for (;;) {
    const snapshot = readSnapshot();
    const busy = cargoConflictProcesses(snapshot);
    if (busy.length === 0) return { ok: true, snapshot, waitedMs: performance.now() - started };
    if (performance.now() - started >= waitMs) {
      return { ok: false, code: 'cargo-busy', snapshot, waitedMs: performance.now() - started, busy };
    }
    await sleep(Math.min(250, Math.max(1, waitMs - (performance.now() - started))));
  }
}

async function runRestart(options, deps = {}) {
  const started = performance.now();
  const readSnapshot = deps.readSnapshot ?? (() => readRuntimeSnapshot(options.protectedPorts));
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const cargoWait = await waitForCargoIdle(options, { readSnapshot, sleep });
  if (!cargoWait.ok) return { ok: false, code: 'cargo-busy', error: 'another cargo/rustc process is running; wait for it to finish before building', busy: cargoWait.busy, elapsedMs: performance.now() - started };
  let build = null;
  if (options.build) {
    const cargo = deps.cargoBinary ?? resolveCargoBinary();
    const env = buildDevBuildEnv(process.env, { targetDir: options.targetDir });
    const buildStarted = performance.now();
    const result = deps.build ?? (() => spawnSync(cargo, buildDevBuildArgs(DEFAULT_MANIFEST), { cwd: REPO_ROOT, env, windowsHide: true, stdio: 'inherit' }));
    const built = await result();
    if (built && (built.error || built.status !== 0)) {
      return { ok: false, code: 'build-failed', error: built.error ? String(built.error) : 'cargo build exited ' + built.status, buildMs: performance.now() - buildStarted, elapsedMs: performance.now() - started };
    }
    build = { ok: true, elapsedMs: performance.now() - buildStarted };
  }
  if (!fs.existsSync(options.devExe)) return { ok: false, code: 'dev-exe-missing', error: 'dev win-layer1.exe missing: ' + options.devExe, elapsedMs: performance.now() - started };

  const snapshot = readSnapshot();
  const state = readState(options.stateFile);
  const selection = selectDevInstance({
    processes: snapshot.processes, devExe: options.devExe,
    protectedPids: options.protectedPids, protectedPortOwners: snapshot.protectedPortOwners,
    preferredPid: state && Number(state.pid) || undefined,
  });
  if (!selection.ok) return { ok: false, code: selection.code, error: selection.error, elapsedMs: performance.now() - started };
  let stopped = null;
  if (selection.pid !== null) {
    const stopStarted = performance.now();
    const stop = deps.stop ?? ((pid) => stopDevProcess(pid, { timeoutMs: options.stopTimeoutMs }));
    const stoppedResult = await stop(selection.pid);
    if (!stoppedResult.ok) return { ok: false, code: 'stop-failed', error: stoppedResult.error || 'failed to stop dev process', pid: selection.pid, elapsedMs: performance.now() - started };
    stopped = { pid: selection.pid, elapsedMs: performance.now() - stopStarted };
    clearState(options.stateFile);
  }

  const startStarted = performance.now();
  const spawnImpl = deps.spawn ?? spawn;
  const child = spawnImpl(options.devExe, [], {
    cwd: path.dirname(options.devExe),
    env: withWebView2DebugPort(process.env, options.devtoolsPort),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  if (!child || !child.pid) return { ok: false, code: 'spawn-failed', error: 'failed to spawn dev win-layer1.exe', elapsedMs: performance.now() - started };
  const spawnError = await new Promise((resolve) => {
    child.once('spawn', () => resolve(null));
    child.once('error', (error) => resolve(error));
  });
  if (spawnError) {
    try { child.unref(); } catch {}
    return { ok: false, code: 'spawn-failed', error: String(spawnError.message ?? spawnError), elapsedMs: performance.now() - started };
  }
  child.unref();
  writeState(options.stateFile, { pid: child.pid, exe: options.devExe, startedAt: new Date().toISOString(), devtoolsPort: options.devtoolsPort, pipe: options.pipePath });
  const waitPipe = deps.waitPipe ?? waitForPipeReady;
  const pipeReady = await waitPipe(options.pipePath, { timeoutMs: options.readyTimeoutMs });
  const result = {
    ok: pipeReady.ready,
    code: pipeReady.ready ? 'ready' : 'pipe-timeout',
    pid: child.pid,
    build,
    stopped,
    pipeReadyMs: pipeReady.elapsedMs,
    pipeAttempts: pipeReady.attempts,
    spawnMs: performance.now() - startStarted,
    elapsedMs: performance.now() - started,
    ...(pipeReady.ready ? {} : { error: pipeReady.error || 'pipe not ready' }),
  };
  if (!pipeReady.ready) writeState(options.stateFile, { pid: child.pid, exe: options.devExe, failed: 'pipe-timeout' });
  return result;
}

async function runWatch(options, deps = {}) {
  const trigger = deps.trigger ?? (() => triggerHostReload(options));
  let chain = Promise.resolve();
  let changeCount = 0;
  const initialSync = options.sync ? syncHostAssets(options.sourceDir, options.targetAssetsDir) : null;
  if (initialSync) logInfo('synced ' + initialSync.copied.length + ' changed host asset(s) to ' + options.targetAssetsDir);
  const watcher = watchHostAssets({
    sourceDir: options.sourceDir,
    debounceMs: options.debounceMs,
    onFire: ({ reason, count }) => {
      changeCount += 1;
      chain = chain.then(async () => {
        const started = performance.now();
        const sync = options.sync ? syncHostAssets(options.sourceDir, options.targetAssetsDir) : null;
        const result = await trigger();
        const elapsed = performance.now() - started;
        logInfo(JSON.stringify({ event: 'reload', change: changeCount, debouncedEvents: count, reason, copied: sync ? sync.copied.length : 0, transport: result.transport ?? 'none', ok: result.ok === true, dispatched: result.dispatched === true, signalMs: Math.round((result.totalElapsedMs ?? result.elapsedMs ?? elapsed) * 10) / 10, elapsedMs: Math.round(elapsed * 10) / 10, error: result.error ?? null }));
        if (!result.ok) process.exitCode = 1;
      }).catch((error) => { logInfo('reload failed: ' + (error instanceof Error ? error.message : String(error))); });
      return chain;
    },
    onError: (error) => logInfo('watch error: ' + (error instanceof Error ? error.message : String(error))),
  });
  logInfo('watching ' + options.sourceDir + ' -> ' + options.targetAssetsDir + ' (debounce ' + options.debounceMs + 'ms, transport ' + options.transport + ', devtools port ' + options.devtoolsPort + ')');
  await new Promise((resolve) => {
    const shutdown = () => { watcher.close(); resolve(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

async function triggerHostReload(options, deps = {}) {
  const started = performance.now();
  let sync = null;
  if (options.sync) sync = syncHostAssets(options.sourceDir, options.targetAssetsDir);
  const result = await (deps.reload ?? reloadHostAssets({
    transport: options.transport,
    devtoolsPort: options.devtoolsPort,
    pipePath: options.pipePath,
    timeoutMs: options.reloadTimeoutMs,
  }));
  return { ...result, ...(sync ? { copied: sync.copied.length, sync } : {}), totalElapsedMs: result.totalElapsedMs ?? performance.now() - started };
}

async function main() {
  let options;
  try { options = parseDevWatchArgs(process.argv.slice(2)); }
  catch (error) { process.stderr.write(String(error && error.message || error) + '\n'); process.exitCode = 2; return; }
  if (options.help) { printUsage(); return; }
  if (options.command === 'status') {
    const snapshot = readRuntimeSnapshot(options.protectedPorts);
    const selection = selectDevInstance({ processes: snapshot.processes, devExe: options.devExe, protectedPortOwners: snapshot.protectedPortOwners, protectedPids: options.protectedPids });
    const pipe = options.pipePath.startsWith('\\\\.\\pipe\\') ? await defaultPipeProbe(options.pipePath) : false;
    process.stdout.write(JSON.stringify({ cargoBusy: cargoConflictProcesses(snapshot), protectedPids: options.protectedPids, protectedPorts: options.protectedPorts, protectedPortOwners: snapshot.protectedPortOwners, devSelection: selection, pipeReady: pipe, devExe: options.devExe, targetAssetsDir: options.targetAssetsDir, devtoolsPort: options.devtoolsPort }, null, 2) + '\n');
    return;
  }
  if (options.command === 'signal') {
    const result = await triggerHostReload(options);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (options.command === 'restart' || options.command === 'dev') {
    const result = await runRestart(options);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (!result.ok) { process.exitCode = 1; return; }
    if (options.command === 'restart') return;
    await runWatch(options);
    return;
  }
  await runWatch(options);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => { process.stderr.write((error && error.stack) || String(error)); process.exitCode = 1; });
}
