#!/usr/bin/env node
/**
 * inframe-mcp — standalone stdio MCP server entry point.
 *
 * stdout is reserved for newline-delimited JSON-RPC frames; every diagnostic
 * goes to stderr. Usage:
 *
 *   inframe-mcp [--permission-mode read_only|confirm_writes|full_access]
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
import { MCP_PERMISSION_MODES, parsePermissionMode, type McpPermissionMode } from './tools.js';

const USAGE = `Usage: inframe-mcp [options]

Options:
  --permission-mode <mode>   read_only | confirm_writes | full_access (default: read_only,
                             or INFRAME_MCP_PERMISSION_MODE when set)
  -h, --help                 show this help and exit

Protocol: MCP over stdio (newline-delimited JSON-RPC 2.0). Logs go to stderr.`;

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

export type ParsedCliArgs = {
  readonly help: boolean;
  readonly permissionMode: McpPermissionMode;
};

export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParsedCliArgs {
  let rawMode: string | undefined = env.INFRAME_MCP_PERMISSION_MODE;
  let help = false;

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
    throw new Error(`UNKNOWN_ARGUMENT: ${arg}`);
  }

  return { help, permissionMode: parsePermissionMode(rawMode) };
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
