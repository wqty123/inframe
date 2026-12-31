import './env-compat.js';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  buildNewtypeAcpMcpStdioConfig,
  parseAcpAgentArgs,
  readCliOptionValue,
  startAcpHandoff,
  type AcpHandoff,
} from './acp.js';
import { startLayer1McpRuntime } from './layer1-mcp.js';
import { NewtypeSettingsStore } from './settings.js';
import { settingsEnvWithCliPermissionMode } from './settings-http.js';
import { openSqliteRecallLedger } from './ledger.js';
import { openSqliteSpatialLayerFS } from './spatial-layerfs.js';
import { openSqliteStoresInParallel } from './sqlite-startup.js';
import { openSqliteTransformCache, type SqliteTransformCache } from './transform-cache-sqlite.js';


export const SHUTDOWN_CLOSE_TIMEOUT_MS = 3_000;
export const SHUTDOWN_FORCE_EXIT_MS = 10_000;

export interface ShutdownHandoffLike {
  close(): Promise<void> | void;
}

export interface ShutdownControllerOptions {
  readonly acpHandoff?: ShutdownHandoffLike | null;
  readonly handle: ShutdownHandoffLike;
  /** Per-close bounded timeout (default SHUTDOWN_CLOSE_TIMEOUT_MS = 3s). */
  readonly closeTimeoutMs?: number;
  /** Optional last-resort process force-exit timer (default 10s). */
  readonly forceExitMs?: number;
  readonly exit?: (code: number) => void;
  readonly reportError?: (error: unknown) => void;
  readonly setTimer?: (handler: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface ShutdownController {
  shutdown(): Promise<void>;
  readonly promise: Promise<void> | null;
}

function normalizeShutdownTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

async function runBoundedShutdownStep(
  label: string,
  action: () => Promise<void> | void,
  timeoutMs: number,
  setTimer: (handler: () => void, ms: number) => unknown,
  clearTimer: (handle: unknown) => void,
  reportError: (error: unknown) => void,
): Promise<boolean> {
  let timer: unknown;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimer(() => resolve('timeout'), timeoutMs);
    const unref = (timer as { unref?: () => void } | null | undefined)?.unref;
    if (typeof unref === 'function') unref.call(timer);
  });
  let actionPromise: Promise<'ok' | 'failed'>;
  try {
    actionPromise = Promise.resolve(action()).then(
      () => 'ok' as const,
      (error) => { reportError(error); return 'failed' as const; },
    );
  } catch (error) {
    reportError(error);
    actionPromise = Promise.resolve('failed' as const);
  }
  let outcome: 'ok' | 'failed' | 'timeout';
  try {
    outcome = await Promise.race([actionPromise, timeout]);
  } finally {
    clearTimer(timer);
  }
  if (outcome === 'timeout') {
    reportError(new Error(`newtype shutdown: ${label} timed out after ${timeoutMs}ms`));
  }
  return outcome === 'ok';
}

export function createShutdownController(options: ShutdownControllerOptions): ShutdownController {
  const closeTimeoutMs = normalizeShutdownTimeout(options.closeTimeoutMs, SHUTDOWN_CLOSE_TIMEOUT_MS);
  const forceExitMs = normalizeShutdownTimeout(options.forceExitMs, SHUTDOWN_FORCE_EXIT_MS);
  const exit = options.exit ?? ((code: number): void => { process.exit(code); });
  const reportError = options.reportError ?? ((error: unknown): void => { console.error(error); });
  const setTimer = options.setTimer ?? ((handler: () => void, ms: number): unknown => setTimeout(handler, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as Parameters<typeof clearTimeout>[0]));
  const report = (error: unknown): void => {
    try { reportError(error); } catch { /* diagnostics must never break shutdown */ }
  };
  let shutdownPromise: Promise<void> | null = null;
  let finalized = false;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    let resolveShutdown!: () => void;
    const promise = new Promise<void>((resolve) => { resolveShutdown = resolve; });
    shutdownPromise = promise;

    const finalize = (code: number): void => {
      if (finalized) return;
      finalized = true;
      try { exit(code); } catch (error) { report(error); }
      resolveShutdown();
    };

    const run = async (): Promise<void> => {
      let forceExitTimer: unknown;
      let exitCode = 0;
      try {
        forceExitTimer = setTimer(() => {
          report(new Error('newtype shutdown timed out; forcing exit'));
          finalize(1);
        }, forceExitMs);
      } catch (error) {
        report(error);
        exitCode = 1;
      }
      try {
        if (options.acpHandoff) {
          const ok = await runBoundedShutdownStep(
            'acpHandoff.close',
            () => options.acpHandoff!.close(),
            closeTimeoutMs, setTimer, clearTimer, report,
          );
          if (!ok) exitCode = 1;
        }
        const ok = await runBoundedShutdownStep(
          'handle.close',
          () => options.handle.close(),
          closeTimeoutMs, setTimer, clearTimer, report,
        );
        if (!ok) exitCode = 1;
      } catch (error) {
        report(error);
        exitCode = 1;
      } finally {
        if (forceExitTimer !== undefined) clearTimer(forceExitTimer);
      }
      finalize(exitCode);
    };
    void run();
    return promise;
  };

  return { shutdown, get promise() { return shutdownPromise; } };
}

/** Optional launcher handoff: a bounded 100ms poll notices a stop request file. */
export function startShutdownFileWatcher(filePath: string, shutdown: () => void, pollMs = 100): { close(): void } {
  let closed = false;
  let triggered = false;
  const check = (): void => {
    if (closed || triggered) return;
    try {
      if (!existsSync(filePath)) return;
    } catch { return; }
    triggered = true; closed = true;
    clearInterval(timer);
    try { shutdown(); } catch { /* shutdown diagnostics are handled by the controller */ }
  };
  const timer = setInterval(check, Math.max(10, Math.floor(pollMs)));
  const unref = (timer as { unref?: () => void }).unref;
  if (typeof unref === 'function') unref.call(timer);
  check();
  return { close(): void { closed = true; clearInterval(timer); } };
}

function isMainModuleEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
function argValue(name: string): string | undefined {
  return readCliOptionValue(process.argv.slice(2), name);
}

const useStdio = process.argv.includes('--stdio');
// Round70: load the local settings source once; CLI/env still win at startup.
const cliPermissionMode = argValue('permission-mode');
const explicitPermissionMode = cliPermissionMode ?? process.env.NEWTYPE_PERMISSION_MODE;
if (explicitPermissionMode !== undefined && !['read_only', 'confirm_writes', 'full_access'].includes(explicitPermissionMode)) {
  throw new Error(`invalid permission mode: ${explicitPermissionMode}`);
}
// CLI --permission-mode is a startup-locked override: express it as the store's
// permission-mode env input (CLI still outranks env) so settings-page saves cannot
// hot-apply a file-sourced mode over the operator's explicit read_only choice.
const settingsStore = new NewtypeSettingsStore({
  env: settingsEnvWithCliPermissionMode(process.env, cliPermissionMode),
});

// On-demand settings page mode: start the loopback settings server and nothing
// else (no daemon client, no SQLite, no browser auto-open). Use --settings alone
// or together with --permission-mode to inspect/fix the local configuration.
if (process.argv.includes('--settings')) {
  const { startSettingsServer } = await import('./settings-server.js');
  const settingsPortText = argValue('settings-port') ?? '39272';
  const settingsPort = Number(settingsPortText);
  if (!Number.isInteger(settingsPort) || settingsPort < 0 || settingsPort > 65535) {
    throw new Error(`invalid settings port: ${settingsPortText}`);
  }
  const settingsServer = await startSettingsServer({ store: settingsStore, port: settingsPort });
  console.error(`newtype settings page (on-demand loopback): ${settingsServer.url}/settings`);
  await new Promise<void>((resolveStop) => {
    const stop = (): void => { void settingsServer.close().finally(resolveStop); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return;
}

const settingsAtStart = settingsStore.snapshot().settings;
const permissionModeText = explicitPermissionMode ?? settingsAtStart.permissionMode;
const permissionMode = permissionModeText as 'read_only' | 'confirm_writes' | 'full_access';
// Explicit --port / env still win; otherwise the unified JSON settings source
// supplies the last saved/selected MCP port (next startup applies it).
const portText = argValue('port') ?? process.env.NEWTYPE_MCP_PORT
  ?? String(settingsStore.snapshot().mcpPort);
const port = Number(portText);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`invalid MCP port: ${portText}`);
}

// #126 compatibility: explicit NEWTYPE_DATA_DIR (or its INFRAME_DATA_DIR alias)
// wins; otherwise keep using the legacy data directory if it already exists.
const explicitDataDir = process.env.NEWTYPE_DATA_DIR;
const newDataDir = path.join(homedir(), '.newtype');
const legacyDataDir = path.join(homedir(), '.inframe');
const dataDir = explicitDataDir
  ?? (!existsSync(newDataDir) && existsSync(legacyDataDir) ? legacyDataDir : newDataDir);
mkdirSync(dataDir, { recursive: true });
// Both stores are independent SQLite files: open them concurrently and close
// whichever handle did open if the other startup fails (no leaked handles).
const { ledger, spatialLayerFS } = await openSqliteStoresInParallel(
  () => openSqliteRecallLedger(path.join(dataDir, 'recall.sqlite')),
  () => openSqliteSpatialLayerFS(path.join(dataDir, 'spatial-layerfs.sqlite')),
);

// #342: durable transform_cache beside the other local SQLite stores. A cache
// failure is degraded (the runtime keeps its in-memory LRU) and never blocks
// startup; success is injected as the transform pipeline cache.
let transformCache: SqliteTransformCache | null = null;
try {
  transformCache = await openSqliteTransformCache(path.join(dataDir, 'transform-cache.sqlite'));
} catch (error) {
  console.error(`newtype transform_cache unavailable; using the in-memory cache: ${error instanceof Error ? error.message : String(error)}`);
  transformCache = null;
}

const handle = await startLayer1McpRuntime({
  transport: useStdio ? 'stdio' : 'http',
  settingsStore,
  runtime: {
    permissionMode,
    ledger,
    ownsLedger: true,
    spatialLayerFS,
    ownsSpatialLayerFS: true,
    // #342 Scenario E: production local CTranslate2 fast path; resolves
    // NEWTYPE_NMT_* env options and falls back deterministically when model/
    // worker is unavailable. NEWTYPE_NMT_ENABLED=0 turns the local provider off.
    localNmt: true,
    ...(transformCache !== null
      ? { transformTranslation: { cache: transformCache }, ownsTransformCache: true }
      : {}),
  },
  ...(useStdio ? {} : { port }),
}).catch((error) => {
  // A startup rejection after both stores opened (e.g. the MCP port is occupied)
  // must release the ledger/spatial SQLite handles before the process exits.
  // startLayer1McpRuntime already best-effort stopped an acquired runtime; close()
  // is idempotent, so these calls are safe in either failure position.
  try { ledger.close(); } catch { /* best-effort startup cleanup */ }
  try { spatialLayerFS.close(); } catch { /* best-effort startup cleanup */ }
  if (transformCache !== null) {
    try { transformCache.close(); } catch { /* best-effort startup cleanup */ }
  }
  throw error;
});

if (useStdio) {
  console.error('newtype Layer1 MCP runtime listening on stdio');
} else {
  console.error(`newtype Layer1 MCP runtime listening at ${handle.url}`);
  if (handle.settingsUrl) {
    console.error(`newtype settings page (on-demand loopback): ${handle.settingsUrl}`);
  }
}

// ACP agent Job Object wiring (issue #89 P2 / original #86): when the operator
// configures NEWTYPE_ACP_AGENT_COMMAND, the runtime drives that agent over ACP
// and adopts its process into the win-layer1 connection-scoped Job Object via
// layer1.trackProcess — daemon death kernel-collects the agent, zero orphans.
let acpHandoff: AcpHandoff | null = null;
const acpCommand = process.env.NEWTYPE_ACP_AGENT_COMMAND;
if (acpCommand) {
  try {
    const acpArgs = parseAcpAgentArgs(process.env.NEWTYPE_ACP_AGENT_ARGS);
    const acpCwd = process.env.NEWTYPE_ACP_AGENT_CWD ?? process.cwd();
    // Issue #117: in --stdio mode there is no HTTP endpoint to advertise, so give the
    // ACP agent its own newtype MCP server over stdio (it spawns layer1-mcp-main.js
    // --stdio against the same daemon) instead of silently passing an empty list.
    const acpMcpServers = useStdio
      ? [buildNewtypeAcpMcpStdioConfig({ permissionMode })]
      : [{ type: 'http' as const, name: 'newtype', url: handle.url ?? '', headers: [] }];
    acpHandoff = await startAcpHandoff({
      agent: {
        command: acpCommand,
        args: acpArgs,
        cwd: acpCwd,
        stderr: 'pipe',
      },
      session: {
        cwd: acpCwd,
        // The agent gets newtype's own perception/actuation tools as an MCP
        // server so the Sense-Focus-Agent-Act loop closes inside one process
        // tree.
        mcpServers: acpMcpServers,
      },
      trackProcess: (pid) => handle.client.trackProcess(pid),
    });
    console.error(`newtype ACP agent attached (session ${acpHandoff.sessionId})`);
  } catch (error) {
    console.error(`newtype ACP agent startup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Issue #108/#117: stdin emits both 'end' and 'close' and signals can arrive twice;
// all triggers share one shutdown Promise (idempotent) and each close hook is bounded
// by the 3s race timeout while the force-exit timer remains a last-resort safety net.
const shutdownController = createShutdownController({ acpHandoff, handle });
const shutdown = (): void => { void shutdownController.shutdown(); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// The PowerShell launcher writes this per-run file for an orderly stop that runs
// handle.close() instead of TerminateProcess. Optional/absent outside launcher mode.
const shutdownFile = process.env.INFRAME_SHUTDOWN_FILE?.trim();
if (shutdownFile) startShutdownFileWatcher(shutdownFile, shutdown, 100);

if (useStdio) {
  // Zombie prevention (issue #89 P0): in stdio mode the host owns our stdin
  // pipe — when the host exits or crashes, the pipe breaks and stdin emits
  // end/close. Without this the MCP server lingers as a zombie holding the
  // camera, SQLite and the daemon connection.
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.stdin.resume();
}
}

if (isMainModuleEntry()) {
  await main();
}
