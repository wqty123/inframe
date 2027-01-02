import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startShutdownFileWatcher } from '../src/layer1-mcp-main.js';

function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(resolve(dir, 'scripts', 'start-newtype.ps1'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('repo root not found');
    dir = parent;
  }
}
const ROOT = repoRoot();
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('#323 launcher shutdown file watcher triggers shutdown once and stops on close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-shutdown-watch-'));
  const file = join(dir, 'shutdown.request');
  let calls = 0;
  const watcher = startShutdownFileWatcher(file, () => { calls += 1; }, 10);
  try {
    await sleep(40); assert.equal(calls, 0, 'no trigger while file is absent');
    writeFileSync(file, 'stop'); await sleep(120); assert.equal(calls, 1, 'file triggers orderly shutdown');
    await sleep(60); assert.equal(calls, 1, 'watcher fires once');
  } finally { watcher.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('#323 launcher shutdown watcher close prevents late trigger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-shutdown-watch-'));
  const file = join(dir, 'shutdown.request');
  let calls = 0;
  const watcher = startShutdownFileWatcher(file, () => { calls += 1; }, 10);
  try { watcher.close(); writeFileSync(file, 'stop'); await sleep(80); assert.equal(calls, 0); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#323 one-click installer/launcher contracts: hidden process launch, preflight, status, stop, open-settings and uninstall', () => {
  for (const file of ['scripts/start-newtype.ps1','scripts/start-newtype.cmd','scripts/install-newtype.ps1','scripts/install-newtype.cmd','scripts/lib/newtype-common.ps1','scripts/test-launcher.ps1']) assert.ok(existsSync(resolve(ROOT, file)), file);
  const common = read('scripts/lib/newtype-common.ps1');
  for (const token of ['Node22Plus','RuntimeBuild','DaemonExe','HostIndex','WebView2Loader','WebView2Runtime','developer.microsoft.com/microsoft-edge/webview2','runtime/dist','l1-host','WebView2Loader.dll','newtype-layer1-v2','/settings']) assert.ok(common.includes(token), token);
  const start = read('scripts/start-newtype.ps1');
  for (const token of ['ValidateSet(\'start\',\'stop\',\'status\',\'open-settings\')','-WindowStyle Hidden','Start-Process -FilePath $paths.DaemonExe','Start-Process -FilePath $nodeCmd.Source','Test-NewtypeNamedPipe','Test-NewtypeSettingsHealth','INFRAME_SHUTDOWN_FILE','Send-Layer1Shutdown','layer1.shutdown','Wait-ProcessExit','no daemon/runtime process or pipe remains','already running']) assert.ok(start.includes(token), token);
  assert.ok(start.includes('http://127.0.0.1:$McpPort/settings'), 'settings URL follows the runtime MCP port');
  for (const token of ['layer1FocusProxyEnabled', 'layer1FocusProxyProbe', 'native-layer1-launch-env.mjs', 'Set-NewtypeLayer1FocusProxyLaunchEnv', 'Restore-NewtypeLayer1FocusProxyLaunchEnv']) assert.ok(start.includes(token), token);
  for (const token of ['function Set-NewtypeLayer1FocusProxyLaunchEnv', 'function Restore-NewtypeLayer1FocusProxyLaunchEnv', 'NEWTYPE_TSF_FOCUS_PROXY', 'NEWTYPE_TSF_FOCUS_PROXY_BARE', 'SetEnvironmentVariable']) assert.ok(common.includes(token), token);
  assert.equal(start.includes('39272'), false, 'launcher must not use the standalone --settings port');
  assert.equal(start.includes('cmd.exe /k'), false, 'launcher must not spawn persistent console');
  const install = read('scripts/install-newtype.ps1');
  for (const token of ['npm ci --ignore-scripts','npm run build','[switch]$Uninstall','[switch]$DesktopShortcut','[switch]$NoStartMenuShortcut','[switch]$PurgeData','[switch]$DryRun','New-NewtypeShortcut','WScript.Shell','Newtype.lnk','Uninstall Newtype.lnk']) assert.ok(install.includes(token), token);
  const startCmd = read('scripts/start-newtype.cmd'); const installCmd = read('scripts/install-newtype.cmd');
  for (const flag of ['--status','--stop','--open-settings','--dry-run']) assert.ok(startCmd.includes(flag), flag);
  for (const flag of ['--uninstall','--desktop-shortcut','--dry-run','--purge-data','--force-build']) assert.ok(installCmd.includes(flag), flag);
  assert.match(startCmd, /powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File/);
});

test('#323 CI hygiene: only .github/workflows is the workflow truth source', () => {
  assert.equal(existsSync(resolve(ROOT, 'docs', 'ci')), false, 'docs/ci duplicate workflows were removed');
  assert.deepEqual(readdirSync(resolve(ROOT, '.github', 'workflows')), ['ci.yml']);
  assert.ok(read('.github/workflows/ci.yml').includes('Runtime build & tests (Node 22)'));
  assert.equal(read('native/win-layer1/deny.toml').includes('docs/ci'), false, 'deny comment points at canonical workflow');
  const docsDir = resolve(ROOT, 'docs');
  for (const entry of readdirSync(docsDir)) {
    if (!entry.endsWith('.md')) continue;
    const src = read(join('docs', entry));
    assert.equal(/docs\/ci\/|github-actions-ci\.yml|v2-ci\.yml/.test(src), false, entry + ' has stale CI path');
  }
});

test('#323 PowerShell launcher offline unit tests pass', { skip: process.platform !== 'win32' }, () => {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve(ROOT, 'scripts', 'test-launcher.ps1')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, 0, (result.stdout ?? '') + '\n' + (result.stderr ?? ''));
  assert.match(result.stdout, /All launcher PowerShell tests passed/);
});
