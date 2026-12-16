#!/usr/bin/env node
import { InframeRuntime } from './bridge.js';
import { serveInframeMcpStdio } from './mcp.js';
import type { PermissionMode } from './types.js';

const VALID_PERMISSION_MODES: readonly PermissionMode[] = ['read_only', 'confirm_writes', 'full_access'];

function parsePermissionMode(raw: string | undefined): PermissionMode {
  if (raw === undefined || raw.trim() === '') return 'confirm_writes';
  const normalized = raw.trim().toLowerCase();
  if ((VALID_PERMISSION_MODES as readonly string[]).includes(normalized)) {
    return normalized as PermissionMode;
  }
  throw new Error(
    `Invalid INFRAME_PERMISSION_MODE "${raw}"; expected one of ${VALID_PERMISSION_MODES.join(', ')}`,
  );
}

function logError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[inframe-mcp] ${message}\n`);
}

async function main(): Promise<void> {
  let permissionMode: PermissionMode;
  try {
    permissionMode = parsePermissionMode(process.env.INFRAME_PERMISSION_MODE);
  } catch (err) {
    logError(err);
    process.exitCode = 2;
    return;
  }

  const runtime = new InframeRuntime({ permissionMode });
  await runtime.start();

  // Headless stdio entry has no interactive host confirmation callback:
  // under confirm_writes (default) every inframe.act call fails closed unless the host
  // embeds the runtime and supplies onConfirmWrite directly.
  const handle = serveInframeMcpStdio(runtime, { onerror: logError });

  let shuttingDown = false;
  const shutdown = async (exitCode: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await handle.close();
      await runtime.stop();
    } catch (err) {
      logError(err);
      exitCode = exitCode === 0 ? 1 : exitCode;
    } finally {
      process.exit(exitCode);
    }
  };

  process.once('SIGINT', () => void shutdown(0));
  process.once('SIGTERM', () => void shutdown(0));
  process.once('uncaughtException', (err) => {
    logError(err);
    void shutdown(1);
  });
  process.once('unhandledRejection', (reason) => {
    logError(reason);
    void shutdown(1);
  });
}

await main();
