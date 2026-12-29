import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  buildInframeAcpMcpStdioConfig,
  parseAcpAgentArgs,
  readCliOptionValue,
  startAcpHandoff,
  type AcpHandoff,
} from './acp.js';
import { startLayer1McpRuntime } from './layer1-mcp.js';
import { InframeSettingsStore } from './settings.js';
import { settingsEnvWithCliPermissionMode } from './settings-http.js';
import { openSqliteRecallLedger } from './ledger.js';
import { openSqliteSpatialLayerFS } from './spatial-layerfs.js';
import { openSqliteStoresInParallel } from './sqlite-startup.js';

function argValue(name: string): string | undefined {
  return readCliOptionValue(process.argv.slice(2), name);
}

const useStdio = process.argv.includes('--stdio');
// Round70: load the local settings source once; CLI/env still win at startup.
const cliPermissionMode = argValue('permission-mode');
const explicitPermissionMode = cliPermissionMode ?? process.env.INFRAME_PERMISSION_MODE;
if (explicitPermissionMode !== undefined && !['read_only', 'confirm_writes', 'full_access'].includes(explicitPermissionMode)) {
  throw new Error(`invalid permission mode: ${explicitPermissionMode}`);
}
// CLI --permission-mode is a startup-locked override: express it as the store's
// permission-mode env input (CLI still outranks env) so settings-page saves cannot
// hot-apply a file-sourced mode over the operator's explicit read_only choice.
const settingsStore = new InframeSettingsStore({
  env: settingsEnvWithCliPermissionMode(process.env, cliPermissionMode),
});
const settingsAtStart = settingsStore.snapshot().settings;
const permissionModeText = explicitPermissionMode ?? settingsAtStart.permissionMode;
const permissionMode = permissionModeText as 'read_only' | 'confirm_writes' | 'full_access';
const portText = argValue('port') ?? process.env.INFRAME_MCP_PORT ?? String(settingsAtStart.httpPort);
const port = Number(portText);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`invalid MCP port: ${portText}`);
}

const dataDir = process.env.INFRAME_DATA_DIR ?? path.join(homedir(), '.inframe');
mkdirSync(dataDir, { recursive: true });
// Both stores are independent SQLite files: open them concurrently and close
// whichever handle did open if the other startup fails (no leaked handles).
const { ledger, spatialLayerFS } = await openSqliteStoresInParallel(
  () => openSqliteRecallLedger(path.join(dataDir, 'recall.sqlite')),
  () => openSqliteSpatialLayerFS(path.join(dataDir, 'spatial-layerfs.sqlite')),
);

const handle = await startLayer1McpRuntime({
  transport: useStdio ? 'stdio' : 'http',
  settingsStore,
  runtime: {
    permissionMode,
    ledger,
    ownsLedger: true,
    spatialLayerFS,
    ownsSpatialLayerFS: true,
  },
  ...(useStdio ? {} : { port }),
}).catch((error) => {
  // A startup rejection after both stores opened (e.g. the MCP port is occupied)
  // must release the ledger/spatial SQLite handles before the process exits.
  // startLayer1McpRuntime already best-effort stopped an acquired runtime; close()
  // is idempotent, so these calls are safe in either failure position.
  try { ledger.close(); } catch { /* best-effort startup cleanup */ }
  try { spatialLayerFS.close(); } catch { /* best-effort startup cleanup */ }
  throw error;
});

if (useStdio) {
  console.error('inframe Layer1 MCP runtime listening on stdio');
} else {
  console.error(`inframe Layer1 MCP runtime listening at ${handle.url}`);
  if (handle.settingsUrl) {
    console.error(`inframe settings page (on-demand loopback): ${handle.settingsUrl}`);
  }
}

// ACP agent Job Object wiring (issue #89 P2 / original #86): when the operator
// configures INFRAME_ACP_AGENT_COMMAND, the runtime drives that agent over ACP
// and adopts its process into the win-layer1 connection-scoped Job Object via
// layer1.trackProcess — daemon death kernel-collects the agent, zero orphans.
let acpHandoff: AcpHandoff | null = null;
const acpCommand = process.env.INFRAME_ACP_AGENT_COMMAND;
if (acpCommand) {
  try {
    const acpArgs = parseAcpAgentArgs(process.env.INFRAME_ACP_AGENT_ARGS);
    const acpCwd = process.env.INFRAME_ACP_AGENT_CWD ?? process.cwd();
    // Issue #117: in --stdio mode there is no HTTP endpoint to advertise, so give the
    // ACP agent its own inframe MCP server over stdio (it spawns layer1-mcp-main.js
    // --stdio against the same daemon) instead of silently passing an empty list.
    const acpMcpServers = useStdio
      ? [buildInframeAcpMcpStdioConfig({ permissionMode })]
      : [{ type: 'http' as const, name: 'inframe', url: handle.url ?? '', headers: [] }];
    acpHandoff = await startAcpHandoff({
      agent: {
        command: acpCommand,
        args: acpArgs,
        cwd: acpCwd,
        stderr: 'pipe',
      },
      session: {
        cwd: acpCwd,
        // The agent gets inframe's own perception/actuation tools as an MCP
        // server so the Sense-Focus-Agent-Act loop closes inside one process
        // tree.
        mcpServers: acpMcpServers,
      },
      trackProcess: (pid) => handle.client.trackProcess(pid),
    });
    console.error(`inframe ACP agent attached (session ${acpHandoff.sessionId})`);
  } catch (error) {
    console.error(`inframe ACP agent startup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Issue #108/#117: stdin emits both 'end' and 'close' and signals can arrive twice;
// without an idempotent lock every trigger re-entered close() concurrently. The force
// timer guarantees the process still exits if a close step wedges (hung socket/agent).
const SHUTDOWN_FORCE_EXIT_MS = 10_000;
let shutdownPromise: Promise<void> | null = null;
const shutdown = (): void => {
  if (shutdownPromise) return;
  const forceExit = setTimeout(() => {
    console.error('inframe shutdown timed out; forcing exit');
    process.exit(1);
  }, SHUTDOWN_FORCE_EXIT_MS);
  shutdownPromise = (acpHandoff ? acpHandoff.close().catch(() => {}) : Promise.resolve())
    .then(() => handle.close())
    .then(() => {
      clearTimeout(forceExit);
      process.exit(0);
    }, (error) => {
      clearTimeout(forceExit);
      console.error(error);
      process.exit(1);
    });
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

if (useStdio) {
  // Zombie prevention (issue #89 P0): in stdio mode the host owns our stdin
  // pipe — when the host exits or crashes, the pipe breaks and stdin emits
  // end/close. Without this the MCP server lingers as a zombie holding the
  // camera, SQLite and the daemon connection.
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.stdin.resume();
}
