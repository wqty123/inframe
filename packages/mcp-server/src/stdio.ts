import { createInterface } from 'node:readline';
import type { InframeMcpServer } from './server.js';

export type StdioStreams = {
  /** Usually `process.stdin`. */
  readonly input: NodeJS.ReadableStream;
  /** Usually `process.stdout`; receives JSON-RPC frames only. */
  readonly output: NodeJS.WritableStream;
  /** Diagnostic sink (never the protocol stream). Receives unhandled write errors. */
  readonly error?: NodeJS.WritableStream;
};

/**
 * Serves an {@link InframeMcpServer} over newline-delimited JSON-RPC on the
 * given streams. Blank lines are ignored, `\r\n` is accepted, and a malformed
 * line produces a parse-error frame instead of terminating the loop.
 *
 * Resolves once the input stream has ended **and** every in-flight request
 * has written its response.
 */
export function serveStdio(server: InframeMcpServer, streams: StdioStreams): Promise<void> {
  const { input, output, error } = streams;
  return new Promise<void>((resolve) => {
    const rl = createInterface({ input, crlfDelay: Infinity, terminal: false });
    const pending = new Set<Promise<void>>();
    let inputClosed = false;

    const maybeFinish = (): void => {
      if (inputClosed && pending.size === 0) resolve();
    };

    rl.on('line', (rawLine: string) => {
      const line = rawLine.trim();
      if (line.length === 0) return;

      const task: Promise<void> = server
        .handleLine(line)
        .then((frame) => {
          if (frame !== null) output.write(frame);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
          error?.write(`[inframe-mcp] unhandled error while serving a line: ${message}\n`);
        })
        .finally(() => {
          pending.delete(task);
          maybeFinish();
        });

      pending.add(task);
    });

    rl.on('close', () => {
      inputClosed = true;
      maybeFinish();
    });
  });
}
