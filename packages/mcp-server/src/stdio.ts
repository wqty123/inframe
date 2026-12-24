/**
 * Thin stdio glue: delegates framing, initialization, cancellation and
 * shutdown to the official SDK's `serveStdio` entry point.
 */
import { serveStdio as serveSdkStdio } from '@modelcontextprotocol/server/stdio';
import type { InframeMcpServer } from './server.js';

export type StdioServerHandle = {
  /** Tears the connection down and closes the pinned server instance. */
  close(): Promise<void>;
};

export type ServeStdioOptions = {
  /** Out-of-band error callback (reporting only; never written to the protocol stream). */
  readonly onerror?: (error: Error) => void;
};

/**
 * Serves an {@link InframeMcpServer} over MCP stdio (`stdin`/`stdout`) using
 * the SDK. `stdout` carries protocol frames only. Resolves immediately with a
 * handle; the SDK closes the connection when stdin reaches EOF.
 */
export function serveStdio(server: InframeMcpServer, options: ServeStdioOptions = {}): StdioServerHandle {
  const handle = serveSdkStdio(() => server.createSdkServer(), {
    legacy: 'serve',
    ...(options.onerror === undefined ? {} : { onerror: options.onerror }),
  });
  return {
    close: () => handle.close(),
  };
}
