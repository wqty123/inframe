import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function scriptsDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = resolve(dir, 'native', 'win-layer1', 'scripts', 'pipe_client.py');
    try { readFileSync(candidate); return dirname(candidate); } catch { /* walk up */ }
    const parent = dirname(dir);
    if (parent === dir) throw new Error('native acceptance scripts not found');
    dir = parent;
  }
}
const SCRIPTS = scriptsDir();
const read = (name: string): string => readFileSync(resolve(SCRIPTS, name), 'utf8');

test('#323 acceptance harness: Python validators always exit non-zero when pass is false', () => {
  const python = [
    'validate-visual-blending.py', 'validate-anchor-region.py', 'validate-foreground-switch.py',
    'validate-target-nack.py', 'validate-adaptive-paint-mcp.py', 'validate-auto-reopen-restore-mcp.py',
    'validate-spatial-editing-mcp.py', 'validate-spatial-restore-mcp.py',
  ];
  for (const name of python) {
    const src = read(name);
    assert.ok(src.includes('else 1'), `${name} missing false-pass nonzero exit`);
    assert.ok(src.includes("result.get('pass')"), `${name} missing pass gate`);
    assert.match(src, /(?:SystemExit\(|return 0 if )/, `${name} must propagate the exit status`);
  }
  for (const name of ['bench-ipc.mjs', 'validate-shared-memory.mjs']) {
    assert.equal(read(name).includes('process.exitCode = output.pass ? 0 : 1;'), true, `${name} missing numeric exitCode`);
  }
});

test('#323 pipe client is shared and context-managed, no copy-pasted Pipe implementation remains', () => {
  for (const name of ['validate-visual-blending.py', 'validate-anchor-region.py', 'validate-foreground-switch.py', 'validate-target-nack.py', 'validate-adaptive-paint-mcp.py', 'validate-auto-reopen-restore-mcp.py', 'validate-zero-app-presence.py']) {
    const src = read(name);
    assert.equal(/from pipe_client import\s+/.test(src), true, `${name} must use shared pipe_client`);
  }
  for (const name of ['validate-visual-blending.py', 'validate-anchor-region.py', 'validate-foreground-switch.py', 'validate-target-nack.py', 'validate-adaptive-paint-mcp.py', 'validate-auto-reopen-restore-mcp.py', 'validate-spatial-editing-mcp.py', 'validate-spatial-restore-mcp.py', 'validate-zero-app-presence.py']) {
    const src = read(name);
    assert.equal(src.includes('CreateFileW'), false, `${name} reimplments CreateFileW`);
    assert.equal(src.includes('PeekNamedPipe('), false, `${name} reimplements PeekNamedPipe`);
  }
  const shared = read('pipe_client.py');
  assert.match(shared, /def __enter__\(self\)/); assert.match(shared, /def __exit__\(self, \*exc_info\)/);
  assert.match(shared, /def close\(self\)/); assert.match(shared, /PeekNamedPipe\.argtypes/);
  assert.match(shared, /def _read_available\(self, timeout: float\)/);
  assert.match(shared, /time\.monotonic\(\)/); assert.match(shared, /def rpc\(/);
});

test('#323 run-acceptance gate/lock and eyetrax calibration contracts remain present', () => {
  const run = read('run-acceptance.py');
  const mainAt = run.indexOf('def main():');
  const gateAt = run.indexOf('enforce_idle_gate(sys.argv)', mainAt);
  const lockAt = run.indexOf('acquire_suite_lock()', mainAt);
  const suiteAt = run.indexOf('_run_suite(report_path)', mainAt);
  assert.ok(mainAt >= 0 && gateAt > mainAt && gateAt < lockAt && lockAt < suiteAt, 'main must gate -> lock -> run');
  assert.ok(run.includes('os.O_CREAT | os.O_EXCL | os.O_WRONLY'));
  assert.ok(run.includes('& 0xFFFFFFFF'));
  const cal = read('eyetrax_calibrate.py');
  for (const token of ['pause_camera', 'resume_camera', 'time.monotonic()', 'virtual_screen_geometry', 'sidecar.close()']) {
    assert.ok(cal.includes(token), `calibration missing ${token}`);
  }
  assert.equal(cal.includes('time.time()'), false, 'calibration must not use wall-clock for timeouts');
});

test('#323 visual-blending and l1-host gates match the frameless contracts, bench P95 limits are current', () => {
  const visual = read('validate-visual-blending.py');
  assert.equal(visual.includes('--l1-panel-rgb'), false);
  assert.equal(visual.includes('opaque_surface'), false);
  for (const token of ['WCAG_MIN_CONTRAST', 'transparentRatio', 'glyphPixels', 'textRgb']) assert.ok(visual.includes(token), token);
  const host = read('validate-l1-host.py');
  for (const token of ['liveSurface', 'surfaceMode', 'spatialInk', 'spatialInkPrompt', 'liveSurface.state', 'liveSurface.dissolved']) assert.ok(host.includes(token), token);
  const bench = read('bench-ipc.mjs');
  assert.match(bench, /THRESHOLDS_MS\s*=\s*\{\s*observe:\s*10,\s*paint:\s*5,\s*recall:\s*5\s*\}/);
  for (const token of ['observeP95Within10ms', 'paintP95Within5ms', 'recallP95Within5ms', 'observeP95', 'paintP95', 'recallP95']) assert.ok(bench.includes(token), token);
  assert.match(bench, /paintP95\.clear <= THRESHOLDS_MS\.paint/, 'paint clear must also meet the <=5ms P95 gate');
});
