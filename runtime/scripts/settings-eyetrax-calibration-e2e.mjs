#!/usr/bin/env node
/** Real Edge 159 headless UI verification of the EyeTrax 9-point calibration card. */
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
let browserArg = process.env.WEB_MV3_E2E_BROWSER || '';
let timeoutMs = 30000;
let keepTemp = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--browser') browserArg = args[++i] || '';
  else if (args[i] === '--timeout-ms') timeoutMs = Number(args[++i]);
  else if (args[i] === '--keep-temp') keepTemp = true;
  else throw new Error('unknown argument ' + args[i]);
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } }
function resolveBrowser() {
  const candidates = [browserArg, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error('no Edge/Chrome browser found');
}
async function waitFor(predicate, deadlineMs, label) {
  const deadline = Date.now() + deadlineMs; let last = null;
  for (;;) { try { const v = await predicate(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() >= deadline) throw new Error('timeout waiting for ' + label + (last ? ': ' + last.message : ''));
    await sleep(100);
  }
}
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.emit('close', null, 'SIGTERM'); return true; };
  return child;
}
class CdpClient {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.ws = null; this.nextId = 0; this.pending = new Map(); this.onEvent = null; }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('CDP open timeout')), 5000); this.ws.onopen = () => { clearTimeout(t); res(); }; this.ws.onerror = () => rej(new Error('CDP websocket error')); });
    this.ws.onmessage = (event) => {
      let m; try { m = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')); } catch { return; }
      if (typeof m.id !== 'number') { if (typeof this.onEvent === 'function') this.onEvent(m); return; }
      const p = this.pending.get(m.id); if (!p) return; this.pending.delete(m.id);
      if (m.error) p.reject(new Error('CDP ' + p.method + ': ' + JSON.stringify(m.error))); else p.resolve(m.result);
    };
  }
  send(method, params = {}, timeout = 8000) {
    const id = ++this.nextId; return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('CDP timeout ' + method)); }, timeout);
      this.pending.set(id, { method, resolve: (v) => { clearTimeout(t); res(v); }, reject: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws && this.ws.close(); } catch { /* ignore */ } }
}
let server = null; let browser = null; let client = null; let tempDir = ''; let profileDir = ''; let dialogEvents = []; let summary = null; let failure = null; let cleanup = null;
try {
  const storeMod = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'settings.js')).href);
  const serverMod = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'settings-server.js')).href);
  const eyeMod = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'eyetrax-calibration.js')).href);
  assert.equal(typeof serverMod.startSettingsServer, 'function');
  assert.equal(typeof eyeMod.createEyetraxCalibrationService, 'function');
  tempDir = mkdtempSync(join(tmpdir(), 'newtype-eyetrax-settings-e2e-'));
  profileDir = mkdtempSync(join(tmpdir(), 'newtype-eyetrax-edge-profile-'));
  const modelPath = join(tempDir, 'model path', 'eyetrax-model.pkl');
  const settingsPath = join(tempDir, 'settings.json');
  const store = new storeMod.NewtypeSettingsStore({ filePath: settingsPath, env: {} });
  let child = null; let spawnCalls = 0;
  const service = eyeMod.createEyetraxCalibrationService({
    env: { ...process.env, NEWTYPE_EYETRAX_MODEL: modelPath }, home: tempDir,
    probePython: async () => '/fake eyetrax python',
    spawnProcess: () => {
      spawnCalls += 1; child = fakeChild();
      setTimeout(() => child.emit('spawn'), 25);
      setTimeout(() => { mkdirSync(dirname(modelPath), { recursive: true }); writeFileSync(modelPath, 'calibrated weights'); child.stdout.write('EYETRAX_CALIBRATION_SAVED ' + modelPath + '\n'); child.emit('close', 0, null); }, 900);
      return child;
    },
  });
  server = await serverMod.startSettingsServer({ store, port: 0, eyetraxCalibration: service });
  const settingsUrl = server.url + '/settings';
  const settingsApiBefore = await (await fetch(server.url + '/api/settings')).json();
  assert.equal(settingsApiBefore.eyetraxCalibration.model.path, modelPath);
  assert.equal(settingsApiBefore.eyetraxCalibration.model.exists, false);
  const browserPath = resolveBrowser();
  browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir, '--remote-debugging-port=0', '--window-size=1280,900', settingsUrl], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let browserStderr = ''; browser.stderr.on('data', (c) => { browserStderr = (browserStderr + c.toString()).slice(-8000); });
  let debugPort = 0;
  await waitFor(() => { if (browser.exitCode !== null) throw new Error('browser exited ' + browser.exitCode + ': ' + browserStderr); const f = join(profileDir, 'DevToolsActivePort'); if (!existsSync(f)) return false; const l = readFileSync(f, 'utf8').trim().split(/\r?\n/); if (!/^[0-9]+$/.test(l[0] || '')) return false; debugPort = Number(l[0]); return true; }, timeoutMs, 'DevToolsActivePort');
  let target = null;
  await waitFor(async () => { try { const list = await (await fetch('http://127.0.0.1:' + debugPort + '/json/list')).json(); target = list.find((t) => t.type === 'page' && t.url.includes('/settings')) || null; return !!target; } catch { return false; } }, timeoutMs, 'settings page target');
  client = new CdpClient(target.webSocketDebuggerUrl); await client.connect(); client.onEvent = (m) => { if (m && m.method === 'Page.javascriptDialogOpening') { dialogEvents.push(m.params || {}); } }; await client.send('Page.enable');
  const evaluate = async (expr) => { const r = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result ? r.result.value : undefined; };
  await waitFor(async () => String(await evaluate('document.getElementById("save-state") ? document.getElementById("save-state").textContent : ""')).includes('设置已读取'), timeoutMs, 'settings loaded');
  const audit = async () => JSON.parse(await evaluate(`JSON.stringify((() => {
    const text = (id) => (document.getElementById(id) || {}).textContent || '';
    const btn = document.getElementById('eyetrax-calibrate'); const br = btn ? btn.getBoundingClientRect() : null;
    return { heading: text('eyetrax-calibration-heading'), modelState: text('eyetrax-model-state'), updated: text('eyetrax-model-updated'), modelPath: text('eyetrax-model-path'), modelHint: text('eyetrax-model-hint'), runState: text('eyetrax-run-state'), runText: text('eyetrax-calibration-status'), button: { exists: !!btn, text: btn ? btn.textContent.trim() : '', visible: !!br && br.width > 0 && br.height > 0, disabled: btn ? btn.disabled : null }, dialogCount: document.querySelectorAll('dialog,[role="dialog"],[aria-modal="true"],iframe').length, userAgent: navigator.userAgent };
  })())`));
  const initial = await audit();
  assert.match(initial.heading, /EyeTrax 9 点眼动校准/);
  assert.match(initial.button.text, /EyeTrax 9 点眼动校准/);
  assert.equal(initial.button.exists, true); assert.equal(initial.button.visible, true); assert.equal(initial.button.disabled, false);
  assert.match(initial.modelState, /缺失/); assert.equal(initial.updated, '—');
  assert.ok(initial.modelPath.includes(modelPath));
  assert.ok(initial.modelHint.includes(modelPath) && initial.modelHint.includes('NEWTYPE_EYETRAX_MODEL'));
  assert.equal(initial.runState, '空闲'); assert.equal(initial.dialogCount, 0); assert.equal(dialogEvents.length, 0);
  assert.match(initial.userAgent, /Edg\/159\./);
  await evaluate('document.getElementById("eyetrax-calibrate").click(); true');
  await waitFor(async () => (await audit()).runState.includes('运行中'), 5000, 'calibration running state');
  const running = await audit();
  assert.equal(running.button.disabled, true); assert.match(running.runText, /运行中|启动/); assert.equal(spawnCalls, 1);
  await waitFor(async () => (await audit()).modelState.includes('已找到'), 12000, 'calibration success and live model status');
  const done = await audit();
  assert.equal(done.runState, '完成'); assert.equal(done.button.disabled, false); assert.notEqual(done.updated, '—');
  assert.equal(done.dialogCount, 0); assert.equal(dialogEvents.length, 0);
  const apiAfter = await (await fetch(server.url + '/api/settings')).json();
  assert.equal(apiAfter.eyetraxCalibration.model.exists, true); assert.equal(apiAfter.eyetraxCalibration.run.state, 'succeeded');
  summary = { ok: true, browser: browserPath, userAgent: initial.userAgent, settingsUrl, modelPath, spawnCalls, initial, running, done, apiAfter: { model: apiAfter.eyetraxCalibration.model, run: apiAfter.eyetraxCalibration.run } };
  console.log('settings EyeTrax UI initial: ' + JSON.stringify(initial));
  console.log('settings EyeTrax UI running: ' + JSON.stringify({ runState: running.runState, disabled: running.button.disabled }));
  console.log('settings EyeTrax UI done: ' + JSON.stringify({ runState: done.runState, modelState: done.modelState, updated: done.updated, path: done.modelPath, disabled: done.button.disabled }));
} catch (error) { failure = error; } finally {
  try { if (client) client.close(); } catch { /* ignore */ }
  if (browser && pidAlive(browser.pid)) {
    try { spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    const exitDeadline = Date.now() + 8000;
    while (Date.now() < exitDeadline && pidAlive(browser.pid)) await sleep(100);
  }
  await sleep(200);
  let serverClosed = false; try { if (server) { await server.close(); serverClosed = true; } } catch { /* ignore */ }
  let removed = false; try { if (!keepTemp && tempDir) rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); removed = keepTemp || !existsSync(tempDir); } catch { /* ignore */ }
  let profileRemoved = false; try { if (!keepTemp && profileDir) rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); profileRemoved = keepTemp || !existsSync(profileDir); } catch { /* ignore */ }
  cleanup = { serverClosed, tempRemoved: removed, profileRemoved, browserExited: !browser || !pidAlive(browser.pid), keepTemp };
}
console.log('cleanup: ' + JSON.stringify(cleanup));
if (summary) console.log('EYETRAX_CALIBRATION_SETTINGS_E2E_RESULT=' + JSON.stringify(summary));
if (failure) throw failure;
assert.equal(cleanup.browserExited, true); assert.equal(cleanup.serverClosed, true);
assert.equal(cleanup.tempRemoved, true); assert.equal(cleanup.profileRemoved, true);
