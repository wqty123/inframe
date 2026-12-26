import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GazeSidecar, type GazeSidecarSample } from '../src/gaze-sidecar.js';

const PARTIAL_LINE = '{"type":"gaze","tsMs":111,"xNorm":0.5,"yNorm":0.5,"confidence":0.9';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${label}`);
    await wait(10);
  }
}

interface GazeSidecarInternals {
  buffer: string;
  discardingOversizedLine: boolean;
  killTimer: unknown;
  killTimerChild: unknown;
}

function internalsOf(sidecar: GazeSidecar): GazeSidecarInternals {
  return sidecar as unknown as GazeSidecarInternals;
}

/**
 * Fake sidecar whose behaviour is picked from mode.txt (rewritten between restarts).
 * `partial` writes half an NDJSON event without a newline and then exits only when
 * exit.flag exists. A stdin EOF waits 200ms so a replacement can be started first;
 * `oversized` writes an incomplete over-limit line; `ok` emits one complete gaze
 * event and stays alive until stdin ends.
 */
function writeFakeSidecar(dir: string): string {
  const scriptPath = join(dir, 'fake-sidecar.cjs');
  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const dir = __dirname;",
    "const mode = fs.readFileSync(path.join(dir, 'mode.txt'), 'utf8').trim();",
    "let exitDelay = 0;",
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  if (exitDelay > 0) setTimeout(() => process.exit(0), exitDelay);",
    "  else process.exit(0);",
    "});",
    "if (mode === 'partial') {",
    "  exitDelay = 200;",
    "  process.stdout.write('{\"type\":\"gaze\",\"tsMs\":111,\"xNorm\":0.5,\"yNorm\":0.5,\"confidence\":0.9');",
    "  const poll = setInterval(() => {",
    "    if (fs.existsSync(path.join(dir, 'exit.flag'))) { clearInterval(poll); process.exit(3); }",
    "  }, 10);",
    "} else if (mode === 'oversized') {",
    "  process.stdout.write('x'.repeat(1100000));",
    "  setInterval(() => {}, 1000);",
    "} else {",
    "  process.stdout.write(JSON.stringify({ type: 'gaze', tsMs: 222, xNorm: 0.25, yNorm: 0.75, confidence: 0.9 }) + '\\n');",
    "  setInterval(() => {}, 1000);",
    "}",
  ].join('\n');
  writeFileSync(scriptPath, script);
  return scriptPath;
}

describe('Round30 gaze sidecar stream reset across restarts', () => {
  it('drops a newline-less partial NDJSON line on exit so a restarted sidecar parses its first valid line cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-r30-partial-'));
    const scriptPath = writeFakeSidecar(dir);
    writeFileSync(join(dir, 'mode.txt'), 'partial');
    const samples: GazeSidecarSample[] = [];
    const errors: string[] = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: (sample) => samples.push(sample),
      onError: (message) => errors.push(message),
    });
    const internal = internalsOf(sidecar);
    try {
      sidecar.start();
      await waitFor(() => internal.buffer === PARTIAL_LINE, 'partial NDJSON line to be buffered');
      assert.equal(samples.length, 0, 'the half line must not be parsed yet');

      writeFileSync(join(dir, 'exit.flag'), '1');
      await waitFor(() => errors.some((message) => /exited with code 3/.test(message)), 'partial sidecar exit');
      assert.equal(sidecar.running, false);
      assert.equal(internal.buffer, '', 'exit must discard the partial NDJSON line');
      assert.equal(internal.discardingOversizedLine, false);
      assert.equal(internal.killTimer, null);

      writeFileSync(join(dir, 'mode.txt'), 'ok');
      sidecar.start();
      await waitFor(() => samples.length > 0, 'first valid NDJSON line after restart');
      assert.deepEqual(samples.map((sample) => sample.tsMs), [222], 'the first legal line must parse exactly once');
      assert.equal(samples[0]?.xNorm, 0.25);
      assert.equal(samples[0]?.yNorm, 0.75);
      assert.equal(sidecar.running, true);

      sidecar.stop();
      await waitFor(() => errors.some((message) => /exited with code 0/.test(message)), 'restarted sidecar exit');
      assert.equal(internal.killTimer, null, 'exit must clear the pending kill timer');
    } finally {
      sidecar.stop();
      await wait(20);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stop clears partial stdout and oversized-line discard state, and exit clears the pending kill timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-r30-stop-'));
    const scriptPath = writeFakeSidecar(dir);
    writeFileSync(join(dir, 'mode.txt'), 'oversized');
    const errors: string[] = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: () => {},
      onError: (message) => errors.push(message),
    });
    const internal = internalsOf(sidecar);
    try {
      sidecar.start();
      await waitFor(() => internal.discardingOversizedLine, 'oversized-line discard state');
      assert.equal(internal.buffer, '');
      assert.ok(errors.some((message) => /exceeded/.test(message)), 'expected an oversized-line error');

      sidecar.stop();
      assert.equal(sidecar.running, false);
      assert.equal(internal.buffer, '', 'stop must drop buffered stdout');
      assert.equal(internal.discardingOversizedLine, false, 'stop must clear the oversized-line discard state');
      assert.notEqual(internal.killTimer, null, 'stop must arm the delayed-kill fallback');
      assert.notEqual(internal.killTimerChild, null);

      await waitFor(() => errors.some((message) => /exited with code 0/.test(message)), 'stopped sidecar exit');
      assert.equal(internal.killTimer, null, 'exit must clear the pending kill timer');
      assert.equal(internal.killTimerChild, null);
    } finally {
      sidecar.stop();
      await wait(20);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a stopped child exiting after start() does not clear the restarted child slot or its parsed stream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-r30-stale-'));
    const scriptPath = writeFakeSidecar(dir);
    writeFileSync(join(dir, 'mode.txt'), 'partial');
    const samples: GazeSidecarSample[] = [];
    const errors: string[] = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: (sample) => samples.push(sample),
      onError: (message) => errors.push(message),
    });
    const internal = internalsOf(sidecar);
    try {
      sidecar.start();
      await waitFor(() => internal.buffer === PARTIAL_LINE, 'first child partial line');
      sidecar.stop();
      assert.notEqual(internal.killTimer, null);

      writeFileSync(join(dir, 'mode.txt'), 'ok');
      sidecar.start();
      await waitFor(() => samples.length > 0, 'valid sample from the restarted child');
      const restartedPid = sidecar.pid;

      await waitFor(() => errors.some((message) => /exited with code 0/.test(message)), 'stale child exit');
      assert.equal(sidecar.running, true, 'the stopped child exit must not clear the restarted child slot');
      assert.equal(sidecar.pid, restartedPid);
      assert.deepEqual(samples.map((sample) => sample.tsMs), [222]);

      sidecar.stop();
      await waitFor(
        () => errors.filter((message) => /exited with code 0/.test(message)).length >= 2,
        'restarted child exit',
      );
      assert.equal(internal.killTimer, null);
    } finally {
      sidecar.stop();
      await wait(20);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
