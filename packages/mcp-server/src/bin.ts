#!/usr/bin/env node
/**
 * inframe-mcp — standalone MCP server entry point.
 *
 * Transports:
 * - `stdio` (default): newline-delimited JSON-RPC on stdin/stdout; stdout is
 *   reserved for protocol frames, every diagnostic goes to stderr.
 * - `http`: loopback Streamable HTTP endpoint (`POST/GET/DELETE /mcp`).
 *
 * Usage:
 *
 *   inframe-mcp [--permission-mode read_only|confirm_writes|full_access]
 *               [--transport stdio|http] [--host 127.0.0.1] [--port 8765]
 *
 * The permission mode may also come from INFRAME_MCP_PERMISSION_MODE and
 * fails safe to `read_only`. The six core tools are listed as placeholders and
 * answer `HOST_BRIDGE_NOT_ATTACHED` until an in-host runtime replaces their
 * handlers.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { InframeMcpServer, registerCoreToolStubs } from './server.js';
import { serveStdio } from './stdio.js';
import { createMcpHttpServer, DEFAULT_MCP_HTTP_PORT, isLoopbackHost } from './http.js';
import { MCP_PERMISSION_MODES, parsePermissionMode, type McpPermissionMode } from './tools.js';

const USAGE = `Usage: inframe-mcp [options]

Options:
  --permission-mode <mode>   read_only | confirm_writes | full_access (default: read_only,
                             or INFRAME_MCP_PERMISSION_MODE when set)
  --transport <kind>         stdio | http (default: stdio)
  --host <host>              loopback bind address for http transport (default: 127.0.0.1)
  --port <port>              TCP port for http transport, 0 = ephemeral (default: ${DEFAULT_MCP_HTTP_PORT})
  -h, --help                 show this help and exit

Protocol: MCP over stdio (newline-delimited JSON-RPC 2.0) or Streamable HTTP
(POST /mcp, JSON responses, Mcp-Session-Id sessions). Logs go to stderr.`;

export type McpTransport = 'stdio' | 'http';

export type ParsedCliArgs = {
  readonly help: boolean;
  readonly permissionMode: McpPermissionMode;
  readonly transport: McpTransport;
  readonly host: string;
  readonly port: number;
};

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`INVALID_PORT: ${raw}`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`INVALID_PORT: ${raw}`);
  return port;
}

export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParsedCliArgs {
  let rawMode: string | undefined = env.INFRAME_MCP_PERMISSION_MODE;
  let help = false;
  let transport: McpTransport = 'stdio';
  let host = '127.0.0.1';
  let port = DEFAULT_MCP_HTTP_PORT;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--permission-mode') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('MISSING_PERMISSION_MODE_VALUE');
      rawMode = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--permission-mode=')) {
      rawMode = arg.slice('--permission-mode='.length);
      continue;
    }
    if (arg === '--transport') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('MISSING_TRANSPORT_VALUE');
      transport = parseTransport(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--transport=')) {
      transport = parseTransport(arg.slice('--transport='.length));
      continue;
    }
    if (arg === '--host') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('MISSING_HOST_VALUE');
      host = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
      continue;
    }
    if (arg === '--port') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('MISSING_PORT_VALUE');
      port = parsePort(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length));
      continue;
    }
    throw new Error(`UNKNOWN_ARGUMENT: ${arg}`);
  }

  if (!isLoopbackHost(host)) {
    throw new Error(`NON_LOOPBACK_HOST_NOT_ALLOWED: ${host} (use 127.0.0.1, localhost or ::1)`);
  }

  return { help, permissionMode: parsePermissionMode(rawMode), transport, host, port };
}

function parseTransport(raw: string): McpTransport {
  const value = raw.trim().toLowerCase();
  if (value === 'stdio' || value === 'http') return value;
  throw new Error(`INVALID_TRANSPORT: ${raw} (expected stdio or http)`);
}

function buildServer(parsed: ParsedCliArgs): InframeMcpServer {
  const server = new InframeMcpServer({
    permissionMode: parsed.permissionMode,
    serverInfo: { name: 'inframe', version: readVersion() },
    instructions:
      'inframe is a Layer 1 screen companion. Tools are scoped to the host runtime that spawned this process; standalone calls return HOST_BRIDGE_NOT_ATTACHED.',
    logger: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
  registerCoreToolStubs(server);
  return server;
}

function main(): void {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[inframe-mcp] ${message}\n`);
    if (message.startsWith('INVALID_PERMISSION_MODE')) {
      process.stderr.write(`[inframe-mcp] modes: ${MCP_PERMISSION_MODES.join(', ')}\n`);
    }
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  // The standalone CLI has no host confirmation handler, so `confirm_writes`
  // stays fail-closed: write tools are listed and allowed by the mode but
  // denied at call time with INFRAME_CONFIRMATION_UNAVAILABLE.
  if (parsed.permissionMode === 'confirm_writes') {
    process.stderr.write(
      '[inframe-mcp] warning: permissionMode=confirm_writes requires a host confirmWrite handler; ' +
        'this standalone process has none, so write tool calls will be denied (INFRAME_CONFIRMATION_UNAVAILABLE)\n',
    );
  }

  const server = buildServer(parsed);

  if (parsed.transport === 'http') {
    void createMcpHttpServer(server, {
      host: parsed.host,
      port: parsed.port,
      logger: (line) => {
        process.stderr.write(`${line}\n`);
      },
    })
      .then((handle) => {
        process.stderr.write(
          `[inframe-mcp] serving MCP over Streamable HTTP at ${handle.url} (permissionMode=${parsed.permissionMode})\n`,
        );
        const shutdown = (): void => {
          void handle.close().then(() => {
            process.stderr.write('[inframe-mcp] HTTP server closed, exiting cleanly\n');
            process.exit(0);
          });
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[inframe-mcp] failed to start HTTP transport: ${message}\n`);
        process.exitCode = 2;
      });
    return;
  }

  process.stderr.write(`[inframe-mcp] serving MCP over stdio (permissionMode=${parsed.permissionMode})\n`);
  void serveStdio(server, { input: process.stdin, output: process.stdout, error: process.stderr }).then(() => {
    process.stderr.write('[inframe-mcp] stdin closed, exiting cleanly\n');
  });
}

// Only run when executed as a program (not when imported by tests).
const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  main();
}
