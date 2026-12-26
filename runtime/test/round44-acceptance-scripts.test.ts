import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InframeRuntime } from '../src/index.js';

/** Same repo-root rule as round29: walk up from this test file, never process.cwd(). */
function repoRootFromTestFile(): string {
  const testDir = dirname(fileURLToPath(import.meta.url));
  let dir = testDir;
  for (;;) {
    if (existsSync(resolve(dir, 'native', 'win-layer1', 'scripts', 'validate-zero-app-presence.py'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`validation scripts not found above ${testDir}`);
    dir = parent;
  }
}

const scriptsDir = resolve(repoRootFromTestFile(), 'native', 'win-layer1', 'scripts');

test('round44 MCP validators request the full observe view wherever they require full-view fields', () => {
  for (const name of ['validate-latency-trace-mcp.py', 'validate-spatial-editing-mcp.py']) {
    const source = readFileSync(resolve(scriptsDir, name), 'utf8');
    const observeCalls = [...source.matchAll(/tool\(\s*['"]inframe\.observe['"]\s*,\s*\{([^}]*)\}/g)];
    assert.ok(observeCalls.length > 0, `${name} has no inframe.observe call`);
    for (const call of observeCalls) {
      assert.match(call[1] ?? '', /['"]viewMode['"]\s*:\s*['"]full['"]/, `${name} relies on full-view fields without viewMode=full`);
    }
  }
});

test('round44 zero-app-presence accepts a top-level WebView2 window only under the strict proxy style contract', () => {
  const source = readFileSync(resolve(scriptsDir, 'validate-zero-app-presence.py'), 'utf8');
  // The old blanket prohibition cannot be satisfied by WebView2 visual hosting; it
  // must be replaced by (not simply removed in favour of) the per-property gate.
  assert.equal(source.includes("'l1_no_top_level_webview_window'"), false);
  assert.match(source, /'l1_no_unexpected_top_level_webview_window'/);
  for (const check of [
    'l1_webview2_proxy_required_ex_style',
    'l1_webview2_proxy_no_appwindow',
    'l1_webview2_proxy_no_shell_chrome',
    'l1_webview2_proxy_not_taskbar_alt_tab_eligible',
  ]) {
    assert.ok(source.includes(`'${check}'`), `missing check ${check}`);
  }
  assert.match(source, /WS_EX_NOACTIVATE\s*\|\s*WS_EX_TOOLWINDOW\s*\|\s*WS_EX_NOREDIRECTIONBITMAP\s*\|\s*WS_EX_LAYERED/);
  assert.match(source, /processName[^\n]*== WEBVIEW2_PROXY_PROCESS|processName.*WEBVIEW2_PROXY_PROCESS/);
  assert.match(source, /is_webview2_composition_proxy/);
  assert.match(source, /webview2_proxy_style_failures/);
});

test('round44 full observe exposes the raw spatialObjects and latencyTraces that spotlight omits', async () => {
  const runtime = new InframeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  try {
    runtime.paint({
      op: 'upsert',
      id: 'round44-full-view',
      kind: 'callout',
      content: 'full view contract',
      rect: { x: 10, y: 10, width: 100, height: 40 },
      ttlMs: 60_000,
    }, 1_000);
    runtime.traces.beginCapture(1, 10, 1, 1_000);
    const full = runtime.observe({ viewMode: 'full' }, 1_001);
    assert.equal(full.viewMode, 'full');
    assert.ok((full.spatialObjects ?? []).some((object) =>
      (object as { objectId?: string }).objectId === 'overlay:round44-full-view'));
    assert.ok((full.latencyTraces ?? []).length > 0);
    assert.ok(Array.isArray(full.activeOverlays));
    const spotlight = runtime.observe({}, 1_002);
    assert.equal(spotlight.viewMode, 'spotlight');
    assert.equal(spotlight.spatialObjects, undefined);
    assert.equal(spotlight.latencyTraces, undefined);
  } finally {
    await runtime.stop();
  }
});
