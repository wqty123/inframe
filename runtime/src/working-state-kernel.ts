import { estimateTokens } from './attention.js';

/**
 * Issue #114 / Refs #373: `<300 tokens` structured Working State Kernel.
 *
 * Complements durable `RecallLedger` history with a compact, deterministically
 * bounded active-task state summary (goal, focused surface/document, pinned
 * semantic entities, pending actions, and recent outcomes) guaranteed to stay
 * strictly below 300 estimated tokens (`<= 299`).
 */
export const WORKING_STATE_KERNEL_MAX_TOKENS = 300;
const WORKING_STATE_STRICT_BUDGET = WORKING_STATE_KERNEL_MAX_TOKENS - 1; // <= 299 (< 300)
const MAX_PINNED_ENTITIES = 8;
const MAX_PENDING_ACTIONS = 4;
const MAX_RECENT_OUTCOMES = 6;
const MAX_GOAL_CHARS = 240;
const MAX_LABEL_CHARS = 96;

export interface WorkingStateSurface {
  readonly hwnd: number;
  readonly title?: string;
  readonly documentKey?: string;
  readonly substrate?: string;
}

export interface WorkingStateEntity {
  readonly id: string;
  readonly label: string;
  readonly substrate?: string;
  readonly nodeId?: string;
}

export interface WorkingStatePendingAction {
  readonly id: string;
  readonly kind: string;
  readonly summary: string;
}

export interface WorkingStateOutcome {
  readonly ts: number;
  readonly kind: string;
  readonly ok: boolean;
  readonly summary: string;
}

export interface WorkingStateSnapshot {
  readonly rev: number;
  readonly updatedTs: number;
  readonly activeGoal: string | null;
  readonly focusedSurface: WorkingStateSurface | null;
  readonly pinnedEntities: readonly WorkingStateEntity[];
  readonly pendingActions: readonly WorkingStatePendingAction[];
  readonly recentOutcomes: readonly WorkingStateOutcome[];
  readonly usedTokens: number;
}

function clampText(value: string, maxChars: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export class WorkingStateKernel {
  private rev = 0;
  private updatedTs = 0;
  private activeGoal: string | null = null;
  private focusedSurface: WorkingStateSurface | null = null;
  private readonly pinned = new Map<string, WorkingStateEntity>();
  private pending: WorkingStatePendingAction[] = [];
  private outcomes: WorkingStateOutcome[] = [];

  get revision(): number {
    return this.rev;
  }

  isEmpty(): boolean {
    return (
      this.activeGoal === null
      && this.focusedSurface === null
      && this.pinned.size === 0
      && this.pending.length === 0
      && this.outcomes.length === 0
    );
  }

  setGoal(goal: string | null, nowTs = Date.now()): WorkingStateSnapshot {
    const normalized = goal === null ? null : clampText(goal, MAX_GOAL_CHARS) || null;
    if (normalized !== this.activeGoal) {
      this.activeGoal = normalized;
      this.bump(nowTs);
    }
    return this.snapshot();
  }

  noteSurface(surface: WorkingStateSurface | null, nowTs = Date.now()): WorkingStateSnapshot {
    const normalized: WorkingStateSurface | null = surface === null
      ? null
      : {
          hwnd: surface.hwnd,
          ...(surface.title ? { title: clampText(surface.title, MAX_LABEL_CHARS) } : {}),
          ...(surface.documentKey ? { documentKey: clampText(surface.documentKey, 64) } : {}),
          ...(surface.substrate ? { substrate: clampText(surface.substrate, 24) } : {}),
        };
    const changed = JSON.stringify(normalized) !== JSON.stringify(this.focusedSurface);
    if (changed) {
      this.focusedSurface = normalized;
      this.bump(nowTs);
    }
    return this.snapshot();
  }

  pinEntity(entity: WorkingStateEntity, nowTs = Date.now()): WorkingStateSnapshot {
    const id = clampText(entity.id, 64);
    if (!id) return this.snapshot();
    this.pinned.delete(id);
    this.pinned.set(id, {
      id,
      label: clampText(entity.label, MAX_LABEL_CHARS),
      ...(entity.substrate ? { substrate: clampText(entity.substrate, 24) } : {}),
      ...(entity.nodeId ? { nodeId: clampText(entity.nodeId, 64) } : {}),
    });
    while (this.pinned.size > MAX_PINNED_ENTITIES) {
      const oldest = this.pinned.keys().next().value;
      if (oldest === undefined) break;
      this.pinned.delete(oldest);
    }
    this.bump(nowTs);
    return this.snapshot();
  }

  unpinEntity(id: string, nowTs = Date.now()): WorkingStateSnapshot {
    if (this.pinned.delete(id.trim())) {
      this.bump(nowTs);
    }
    return this.snapshot();
  }

  setPendingActions(actions: readonly WorkingStatePendingAction[], nowTs = Date.now()): WorkingStateSnapshot {
    this.pending = actions.slice(0, MAX_PENDING_ACTIONS).map((action) => ({
      id: clampText(action.id, 64),
      kind: clampText(action.kind, 48),
      summary: clampText(action.summary, MAX_LABEL_CHARS),
    }));
    this.bump(nowTs);
    return this.snapshot();
  }

  recordOutcome(outcome: WorkingStateOutcome, nowTs = outcome.ts): WorkingStateSnapshot {
    this.outcomes.push({
      ts: outcome.ts,
      kind: clampText(outcome.kind, 48),
      ok: outcome.ok,
      summary: clampText(outcome.summary, MAX_LABEL_CHARS),
    });
    while (this.outcomes.length > MAX_RECENT_OUTCOMES) {
      this.outcomes.shift();
    }
    this.bump(nowTs);
    return this.snapshot();
  }

  clear(): void {
    this.rev = 0;
    this.updatedTs = 0;
    this.activeGoal = null;
    this.focusedSurface = null;
    this.pinned.clear();
    this.pending = [];
    this.outcomes = [];
  }

  snapshot(): WorkingStateSnapshot {
    let goal = this.activeGoal;
    let surface = this.focusedSurface;
    const pinned = [...this.pinned.values()];
    const pending = [...this.pending];
    const outcomes = [...this.outcomes];

    const build = (usedTokens: number): WorkingStateSnapshot => ({
      rev: this.rev,
      updatedTs: this.updatedTs,
      activeGoal: goal,
      focusedSurface: surface,
      pinnedEntities: pinned,
      pendingActions: pending,
      recentOutcomes: outcomes,
      usedTokens,
    });

    let tokens = estimateTokens(build(299));
    while (tokens > WORKING_STATE_STRICT_BUDGET) {
      if (outcomes.length > 0) {
        outcomes.shift();
      } else if (pinned.length > 0) {
        pinned.shift();
      } else if (pending.length > 0) {
        pending.pop();
      } else if (surface?.title) {
        const { title: _t, ...rest } = surface;
        surface = rest;
      } else if (goal && goal.length > 24) {
        goal = clampText(goal, Math.max(24, Math.floor(goal.length * 0.6)));
      } else {
        goal = null;
        surface = null;
        break;
      }
      tokens = estimateTokens(build(299));
    }
    const finalSnap = build(tokens);
    const verified = estimateTokens(finalSnap);
    return verified === tokens ? finalSnap : build(verified);
  }

  private bump(nowTs: number): void {
    this.rev += 1;
    this.updatedTs = nowTs;
  }
}
