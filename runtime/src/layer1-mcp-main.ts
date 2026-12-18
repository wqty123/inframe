import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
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

const shutdown = (): void => {
  void handle.close().then(() => process.exit(0), (error) => {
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
