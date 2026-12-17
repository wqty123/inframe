import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eyetraxPythonAvailable, probeEyetraxPython } from '../src/layer1-mcp.js';

test('EyeTrax python probe prefers a repo-adjacent venv path', () => {
  const root = mkdtempSync(join(tmpdir(), 'inframe-python-probe-'));
  try {
    const cwd = join(root, 'repo', 'runtime');
    const venvBin = process.platform === 'win32'
      ? join(root, 'eyetrax-venv', 'Scripts')
      : join(root, 'eyetrax-venv', 'bin');
    mkdirSync(venvBin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const python = join(venvBin, process.platform === 'win32' ? 'python.exe' : 'python');
    writeFileSync(python, '');
    assert.equal(probeEyetraxPython(cwd), python);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EyeTrax python probe returns a bare PATH command instead of a fake filesystem path', () => {
  const root = mkdtempSync(join(tmpdir(), 'inframe-python-probe-empty-'));
  try {
    const probed = probeEyetraxPython(root);
    assert.equal(/[\\/]/.test(probed), false, `expected bare command, got ${probed}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EyeTrax python availability separates explicit paths from PATH commands', () => {
  assert.equal(eyetraxPythonAvailable(process.execPath), true);
  assert.equal(eyetraxPythonAvailable(join(tmpdir(), 'definitely-missing-inframe-python')), false);
});
