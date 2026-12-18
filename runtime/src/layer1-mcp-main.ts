import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { startAcpHandoff, type AcpHandoff } from './acp.js';
import { startLayer1McpRuntime } from './layer1-mcp.js';
import { openSqliteRecallLedger } from './ledger.js';
import { openSqliteSpatialLayerFS } from './spatial-layerfs.js';

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const useStdio = process.argv.includes('--stdio');
const permissionModeText = argValue('permission-mode') ?? process.env.INFRAME_PERMISSION_MODE ?? 'confirm_writes';
if (!['read_only', 'confirm_writes', 'full_access'].includes(permissionModeText)) {
  throw new Error(`invalid permission mode: ${permissionModeText}`);
}
const permissionMode = permissionModeText as 'read_only' | 'confirm_writes' | 'full_access';
const portText = argValue('port') ?? process.env.INFRAME_MCP_PORT;
const port = portText ? Number(portText) : 39271;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`invalid MCP port: ${portText}`);
}

const dataDir = process.env.INFRAME_DATA_DIR ?? path.join(homedir(), '.inframe');
mkdirSync(dataDir, { recursive: true });
const ledger = await openSqliteRecallLedger(path.join(dataDir, 'recall.sqlite'));
const spatialLayerFS = await openSqliteSpatialLayerFS(path.join(dataDir, 'spatial-layerfs.sqlite'));

const handle = await startLayer1McpRuntime({
  transport: useStdio ? 'stdio' : 'http',
  ...(process.env.INFRAME_REFLEX_INK === '0' ? { reflexInk: false } : {}),
  ...(process.env.INFRAME_GAZE === '0' ? { gaze: false } : {}),
  runtime: {
    permissionMode,
    ledger,
    ownsLedger: true,
    spatialLayerFS,
    ownsSpatialLayerFS: true,
  },
  ...(useStdio ? {} : { port }),
});

if (useStdio) {
  console.error('inframe Layer1 MCP runtime listening on stdio');
} else {
  console.error(`inframe Layer1 MCP runtime listening at ${handle.url}`);
}

// ACP agent Job Object wiring (issue #89 P2 / original #86): when the operator
// configures INFRAME_ACP_AGENT_COMMAND, the runtime drives that agent over ACP
// and adopts its process into the win-layer1 connection-scoped Job Object via
// layer1.trackProcess — daemon death kernel-collects the agent, zero orphans.
let acpHandoff: AcpHandoff | null = null;
const acpCommand = process.env.INFRAME_ACP_AGENT_COMMAND;
if (acpCommand) {
  try {
    const acpArgs = (process.env.INFRAME_ACP_AGENT_ARGS ?? '')
      .split(' ')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    const acpCwd = process.env.INFRAME_ACP_AGENT_CWD ?? process.cwd();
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
        mcpServers: useStdio
          ? []
          : [{ type: "http", name: "inframe", url: handle.url ?? "", headers: [] }],
      },
      trackProcess: (pid) => handle.client.trackProcess(pid),
    });
    console.error(`inframe ACP agent attached (session ${acpHandoff.sessionId})`);
  } catch (error) {
    console.error(`inframe ACP agent startup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const shutdown = (): void => {
  void (acpHandoff ? acpHandoff.close().catch(() => {}) : Promise.resolve())
    .then(() => handle.close())
    .then(() => process.exit(0), (error) => {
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
