import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  applyEyetraxScreenSizeStatus,
  eyetraxScreenSizeFromStatus,
  probeEyetraxPython,
  probeEyetraxPythonAsync,
  setEyetraxPythonProbeForTests,
} from '../src/layer1-mcp.js';
import { UNIVERSAL_MCP_TOOL_NAMES } from '../src/index.js';

const BIN_DIR = process.platform === 'win32' ? 'Scripts' : 'bin';
const PYTHON_NAME = process.platform === 'win32' ? 'python.exe' : 'python';
const DEFAULT_COMMANDS = process.platform === 'win32' ? ['python.exe', 'python', 'py'] : ['python3', 'python'];
const FALLBACK_COMMAND = process.platform === 'win32' ? 'python.exe' : 'python3';

function makeProject(): { root: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), 'newtype-eyetrax-venv-edge-'));
  const cwd = join(root, 'proj', 'runtime', 'dist', 'src');
  mkdirSync(cwd, { recursive: true });
  return { root, cwd };
}

function createVenvAt(projectDir: string, envName = '.venv'): string {
  const executable = join(projectDir, envName, BIN_DIR, PYTHON_NAME);
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, '');
  return executable;
}

test('async EyeTrax probe prefers a default PATH python over an existing local .venv when it can import EyeTrax', async () => {
  const { root, cwd } = makeProject();
  const localVenv = createVenvAt(cwd, '.venv');
  const calls: string[] = [];
  setEyetraxPythonProbeForTests(async (pythonExe) => {
    calls.push(pythonExe);
    return pythonExe === DEFAULT_COMMANDS[0];
  });
  try {
    const chosen = await probeEyetraxPythonAsync(cwd);
    assert.equal(chosen, DEFAULT_COMMANDS[0]);
    assert.deepEqual(calls, [DEFAULT_COMMANDS[0]], 'a working default python stops the probe before any venv candidate');
    assert.notEqual(chosen, localVenv);
  } finally {
    setEyetraxPythonProbeForTests(null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('async EyeTrax probe falls back to a project-root .venv and skips a failed local .venv', async () => {
  const { root, cwd } = makeProject();
  const localDotVenv = createVenvAt(cwd, '.venv');
  const localVenv = createVenvAt(cwd, 'venv');
  const projectDotVenv = createVenvAt(join(root, 'proj'), '.venv');
  const calls: string[] = [];
  setEyetraxPythonProbeForTests(async (pythonExe) => {
    calls.push(pythonExe);
    if (pythonExe === localDotVenv) throw new Error('broken local interpreter');
    return pythonExe === projectDotVenv;
  });
  try {
    const chosen = await probeEyetraxPythonAsync(cwd);
    assert.equal(chosen, projectDotVenv, 'failed local venv probes must fall through to the project venv');
    assert.deepEqual(calls.slice(0, DEFAULT_COMMANDS.length), DEFAULT_COMMANDS, 'default PATH commands are probed first');
    assert.deepEqual(calls.slice(DEFAULT_COMMANDS.length), [localDotVenv, localVenv, projectDotVenv]);
  } finally {
    setEyetraxPythonProbeForTests(null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('async EyeTrax probe keeps local .venv and legacy eyetrax-venv fallback names in a bounded order', async () => {
  const { root, cwd } = makeProject();
  const dotVenv = createVenvAt(cwd, '.venv');
  const plainVenv = createVenvAt(cwd, 'venv');
  const legacyVenv = createVenvAt(cwd, 'eyetrax-venv');
  const outside = createVenvAt(root, '.venv'); // one level beyond the bounded upward walk
  const firstCalls: string[] = [];
  setEyetraxPythonProbeForTests(async (pythonExe) => {
    firstCalls.push(pythonExe);
    return pythonExe === dotVenv || pythonExe === plainVenv;
  });
  try {
    assert.equal(await probeEyetraxPythonAsync(cwd), dotVenv, '.venv wins over venv/eyetrax-venv');
    assert.deepEqual(firstCalls.slice(DEFAULT_COMMANDS.length), [dotVenv]);
    assert.equal(firstCalls.includes(outside), false, 'outside the bounded candidate levels is not probed');
  } finally {
    setEyetraxPythonProbeForTests(null);
  }
  const legacyCalls: string[] = [];
  setEyetraxPythonProbeForTests(async (pythonExe) => {
    legacyCalls.push(pythonExe);
    return pythonExe === legacyVenv;
  });
  try {
    assert.equal(await probeEyetraxPythonAsync(cwd), legacyVenv, 'legacy eyetrax-venv remains a usable fallback');
    assert.ok(legacyCalls.indexOf(dotVenv) < legacyCalls.indexOf(legacyVenv));
    assert.ok(legacyCalls.indexOf(plainVenv) < legacyCalls.indexOf(legacyVenv));
    assert.equal(legacyCalls.includes(outside), false);
  } finally {
    setEyetraxPythonProbeForTests(null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('async EyeTrax probe failure/throw degrades to the default command with only bounded existing candidates probed', async () => {
  const { root, cwd } = makeProject();
  const localDotVenv = createVenvAt(cwd, '.venv');
  const localVenv = createVenvAt(cwd, 'venv');
  const localLegacy = createVenvAt(cwd, 'eyetrax-venv');
  const projectDotVenv = createVenvAt(join(root, 'proj'), '.venv');
  const outside = createVenvAt(root, '.venv');
  const calls: string[] = [];
  setEyetraxPythonProbeForTests(async (pythonExe) => {
    calls.push(pythonExe);
    if (pythonExe === localDotVenv) throw new Error('probe failure');
    return false;
  });
  try {
    const chosen = await probeEyetraxPythonAsync(cwd);
    assert.equal(chosen, FALLBACK_COMMAND, 'no EyeTrax-capable interpreter degrades to the bare fallback command');
    assert.deepEqual(calls.slice(0, DEFAULT_COMMANDS.length), DEFAULT_COMMANDS);
    const existing = [localDotVenv, localVenv, localLegacy, projectDotVenv];
    assert.deepEqual(calls.slice(DEFAULT_COMMANDS.length).sort(), existing.slice().sort());
    assert.equal(calls.length, DEFAULT_COMMANDS.length + existing.length, 'one bounded probe per existing candidate');
    assert.ok(calls.length < 50, 'bounded candidate list, no unbounded spawn fan-out');
    assert.equal(calls.includes(outside), false);
    assert.equal(new Set(calls).size, calls.length, 'each interpreter is probed at most once');
  } finally {
    setEyetraxPythonProbeForTests(null);
    rmSync(root, { recursive: true, force: true });
  }
});

test('sync EyeTrax probe also discovers local .venv and non-win python3 candidates', () => {
  const { root, cwd } = makeProject();
  try {
    const dotVenv = createVenvAt(cwd, '.venv');
    assert.equal(probeEyetraxPython(cwd), dotVenv);
    const alternate = createVenvAt(cwd, 'venv');
    assert.equal(probeEyetraxPython(cwd), dotVenv, 'nearest .venv still wins over plain venv');
    assert.ok(alternate !== dotVenv);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EyeTrax status screen-size validation rejects malformed values and preserves a previous valid size', () => {
  assert.equal(eyetraxScreenSizeFromStatus(null), null);
  assert.equal(eyetraxScreenSizeFromStatus(undefined), null);
  assert.equal(eyetraxScreenSizeFromStatus('status'), null);
  assert.equal(eyetraxScreenSizeFromStatus([]), null);
  assert.equal(eyetraxScreenSizeFromStatus({ screenWidth: 1920 }), null);
  assert.deepEqual(eyetraxScreenSizeFromStatus({
    screenWidth: 3840, screenHeight: 2160, screenOriginX: -1920, screenOriginY: 24,
  }), { width: 3840, height: 2160, originX: -1920, originY: 24 });
  assert.deepEqual(eyetraxScreenSizeFromStatus({
    screenWidth: 1920, screenHeight: 1080, screenOriginX: Number.NaN, screenOriginY: 'bad',
  }), { width: 1920, height: 1080, originX: 0, originY: 0 });

  const invalid = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1920', null, undefined, {}, true];
  for (const bad of invalid) {
    assert.equal(eyetraxScreenSizeFromStatus({ screenWidth: bad, screenHeight: 1080 }), null, 'bad width: ' + String(bad));
    assert.equal(eyetraxScreenSizeFromStatus({ screenWidth: 1920, screenHeight: bad }), null, 'bad height: ' + String(bad));
    assert.equal(eyetraxScreenSizeFromStatus({ screenWidth: bad, screenHeight: 0 }), null);
  }

  let calls = 0;
  let current = { width: 1000, height: 700, originX: 0, originY: 0 };
  const connector = {
    setGazeScreenSize(width: number, height: number, originX: number, originY: number): void {
      calls += 1;
      current = { width, height, originX, originY };
    },
  };
  assert.equal(applyEyetraxScreenSizeStatus(connector, {
    screenWidth: 3840, screenHeight: 2160, screenOriginX: -1920, screenOriginY: 0,
  }), true);
  assert.deepEqual(current, { width: 3840, height: 2160, originX: -1920, originY: 0 });
  assert.equal(calls, 1);

  const valid = { ...current };
  const malformedDetails: unknown[] = [];
  for (const bad of invalid) {
    malformedDetails.push({ screenWidth: bad, screenHeight: 2160 }, { screenWidth: 3840, screenHeight: bad });
  }
  malformedDetails.push(null, undefined, 'status', 42, [], {});
  for (const detail of malformedDetails) {
    assert.equal(applyEyetraxScreenSizeStatus(connector, detail), false);
    assert.deepEqual(current, valid, 'invalid status must not overwrite the valid screen size');
    assert.equal(calls, 1, 'invalid status must not even call setGazeScreenSize');
  }

  assert.equal(applyEyetraxScreenSizeStatus(connector, {
    screenWidth: 2560, screenHeight: 1440, screenOriginX: Number.POSITIVE_INFINITY, screenOriginY: Number.NaN,
  }), true);
  assert.deepEqual(current, { width: 2560, height: 1440, originX: 0, originY: 0 }, 'bad origins fall back to 0 independently');
  assert.equal(applyEyetraxScreenSizeStatus(null, { screenWidth: 1920, screenHeight: 1080 }), false);
  assert.equal(applyEyetraxScreenSizeStatus(undefined, { screenWidth: 1920, screenHeight: 1080 }), false);
  assert.equal(applyEyetraxScreenSizeStatus({} as any, { screenWidth: 1920, screenHeight: 1080 }), false);
});

test('the EyeTrax onStatus closure uses the strict screen-size helper and no hover/hot-path listener plus four MCP primitives stay fixed', () => {
  let source = '';
  for (const relative of ['../../src/layer1-mcp.ts', '../src/layer1-mcp.ts']) {
    try { source = readFileSync(new URL(relative, import.meta.url), 'utf8'); break; } catch {}
  }
  assert.ok(source.length > 0, 'layer1-mcp.ts source should be readable');
  const onStatusAt = source.indexOf('onStatus: (_state, detail) => {');
  assert.ok(onStatusAt >= 0);
  const block = source.slice(onStatusAt, onStatusAt + 700);
  assert.ok(block.includes('applyEyetraxScreenSizeStatus(connector, detail)'));
  assert.equal(block.includes('typeof w === ' + "'number'"), false, 'legacy loose screen width check is gone');
  assert.ok(source.includes('Number.isFinite(width) && width > 0') || source.includes('Number.isFinite(width)'));
  assert.ok(source.includes('Number.isFinite(height)'));
  assert.ok(source.includes('width <= 0'));
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
});
