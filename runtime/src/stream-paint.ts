/**
 * Streaming incremental paint state machine (issue #40 §1).
 *
 * `inframe.paint` emits begin/delta/ready/cancelled. A delta is converted to
 * a normal PaintOp synchronously so the first visible fragment reaches the
 * layered surface in the same frame, without waiting for the whole model
 * output. Physical takeover (`input.nack`) cancels the open stream.
 */
import type { PaintOp, TimestampMs } from './types.js';

export type StreamPaintPhase = 'begin' | 'delta' | 'ready' | 'cancelled';

export interface StreamPaintCommand {
  readonly streamId: string;
  readonly phase: StreamPaintPhase;
  readonly op?: PaintOp;
  readonly tsMs?: TimestampMs;
}

export interface StreamPaintResult {
  readonly phase: StreamPaintPhase;
  readonly applied: readonly PaintOp[];
  readonly active: boolean;
  readonly reason?: string;
}

interface OpenStream {
  readonly startedAt: TimestampMs;
  deltas: number;
}

export class StreamPaintCoordinator {
  private readonly streams = new Map<string, OpenStream>();

  handle(command: StreamPaintCommand): StreamPaintResult {
    const now = command.tsMs ?? 0;
    switch (command.phase) {
      case 'begin':
        this.streams.set(command.streamId, { startedAt: now, deltas: 0 });
        return this.result(command.phase, command.streamId, []);
      case 'delta': {
        const stream = this.streams.get(command.streamId);
        if (!stream) return this.fail(command, 'STREAM_NOT_OPEN');
        if (!command.op) return this.fail(command, 'DELTA_REQUIRES_OP');
        stream.deltas += 1;
        // Synchronous return is the one-frame handoff to UpdateLayeredWindow.
        return this.result(command.phase, command.streamId, [command.op]);
      }
      case 'ready':
        if (!this.streams.delete(command.streamId)) return this.fail(command, 'STREAM_NOT_OPEN');
        return this.result(command.phase, command.streamId, []);
      case 'cancelled': {
        const existed = this.streams.delete(command.streamId);
        const removals: PaintOp[] = command.op && command.op.op === 'upsert'
          ? [{ op: 'remove', id: command.op.id }]
          : [];
        return {
          phase: 'cancelled',
          applied: removals,
          active: false,
          ...(existed ? {} : { reason: 'STREAM_NOT_OPEN' }),
        };
      }
    }
  }

  /** Converts an `input.nack` into immediate cancellation of every open stream. */
  cancelAll(reason: string): readonly StreamPaintResult[] {
    const cancelled = [...this.streams.keys()];
    return cancelled.map((streamId) => ({
      phase: 'cancelled' as const,
      applied: [],
      active: false,
      reason,
    })).map((result, index) => {
      this.streams.delete(cancelled[index]!);
      return result;
    });
  }

  activeStreams(): readonly string[] {
    return [...this.streams.keys()];
  }

  private result(phase: StreamPaintPhase, streamId: string, applied: readonly PaintOp[]): StreamPaintResult {
    return { phase, applied, active: this.streams.has(streamId) };
  }

  private fail(command: StreamPaintCommand, reason: string): StreamPaintResult {
    return { phase: command.phase, applied: [], active: false, reason };
  }
}
