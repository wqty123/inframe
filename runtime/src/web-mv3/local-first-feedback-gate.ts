/**
 * #374 perceptual local-first feedback gate.
 *
 * Pure latency aggregation/budgeting for runtime/scripts/web-mv3-local-first-
 * feedback-benchmark.mjs. Latency samples are event-to-next-animation-frame
 * milliseconds measured in real Edge 159 headless; there is no remote LLM in
 * any measured path. Percentiles use the repository's linear-interpolation
 * convention (bench-observe-tail.mjs).
 */
export const LOCAL_FIRST_FEEDBACK_GATE_PROTOCOL = 'newtype.local-first-feedback-gate.v1' as const;
export const LOCAL_FIRST_FEEDBACK_ACTIONS = [
  'strokeStart',
  'circleHitHighlight',
  'idiomorphInPlace',
  'scrollClear',
] as const;
export type LocalFirstFeedbackAction = typeof LOCAL_FIRST_FEEDBACK_ACTIONS[number];

export interface LocalFirstFeedbackBudget {
  readonly p95Ms: number;
  readonly maxMs: number;
}

/** A 60 Hz display frame: 16.7 ms is the true scheduler floor, not 16.0. */
export const LOCAL_FIRST_FEEDBACK_ONE_FRAME_BUDGET_MS = 16.7;

/**
 * Hard perceptual budgets for local-only feedback. strokeStart and the
 * in-place Idiomorph update target one 60 Hz display frame (16.7 ms, not a
 * rounded-down 16.0); circle-hit includes the
 * local polygon hit-test + DOM highlight and scroll-clear includes the scroll
 * event + removal, so both get the 50 ms interactive ceiling. No path waits
 * for a model turn or network request.
 */
export const LOCAL_FIRST_FEEDBACK_BUDGETS: Readonly<Record<LocalFirstFeedbackAction, LocalFirstFeedbackBudget>> = {
  strokeStart: { p95Ms: LOCAL_FIRST_FEEDBACK_ONE_FRAME_BUDGET_MS, maxMs: 50 },
  circleHitHighlight: { p95Ms: 50, maxMs: 50 },
  idiomorphInPlace: { p95Ms: LOCAL_FIRST_FEEDBACK_ONE_FRAME_BUDGET_MS, maxMs: 50 },
  scrollClear: { p95Ms: 50, maxMs: 50 },
};

export const LOCAL_FIRST_FEEDBACK_MIN_SAMPLES = 8;

export interface LocalFirstFeedbackActionSummary {
  readonly action: LocalFirstFeedbackAction;
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly budgetP95Ms: number;
  readonly budgetMaxMs: number;
  readonly pass: boolean;
}

export interface LocalFirstFeedbackGateResult {
  readonly protocol: typeof LOCAL_FIRST_FEEDBACK_GATE_PROTOCOL;
  readonly pass: boolean;
  readonly budgets: typeof LOCAL_FIRST_FEEDBACK_BUDGETS;
  readonly minSamples: number;
  readonly actions: Readonly<Record<LocalFirstFeedbackAction, LocalFirstFeedbackActionSummary>>;
  readonly failures: readonly string[];
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Linear interpolation over a sorted numeric list (same convention as bench-observe-tail). */
export function localFirstFeedbackPercentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) throw new Error('percentile requires at least one sample');
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new Error('percentile fraction must be in [0,1]');
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const atLower = sorted[lower] as number;
  if (lower === upper) return atLower;
  const atUpper = sorted[upper] as number;
  return atLower + (atUpper - atLower) * (position - lower);
}

function summary(
  action: LocalFirstFeedbackAction,
  values: readonly number[] | undefined,
  budget: LocalFirstFeedbackBudget,
): LocalFirstFeedbackActionSummary {
  const samples = (values ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (samples.length === 0) {
    return {
      action, count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0,
      budgetP95Ms: budget.p95Ms, budgetMaxMs: budget.maxMs, pass: false,
    };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = round(localFirstFeedbackPercentile(sorted, 0.5));
  const p95 = round(localFirstFeedbackPercentile(sorted, 0.95));
  const max = round(sorted[sorted.length - 1] ?? 0);
  return {
    action,
    count: samples.length,
    p50Ms: p50,
    p95Ms: p95,
    maxMs: max,
    budgetP95Ms: budget.p95Ms,
    budgetMaxMs: budget.maxMs,
    pass: samples.length >= LOCAL_FIRST_FEEDBACK_MIN_SAMPLES && p95 <= budget.p95Ms && max <= budget.maxMs,
  };
}

export function evaluateLocalFirstFeedbackGate(
  samples: Partial<Record<LocalFirstFeedbackAction, readonly number[]>>,
  budgets: Readonly<Record<LocalFirstFeedbackAction, LocalFirstFeedbackBudget>> = LOCAL_FIRST_FEEDBACK_BUDGETS,
): LocalFirstFeedbackGateResult {
  const actions = {} as Record<LocalFirstFeedbackAction, LocalFirstFeedbackActionSummary>;
  const failures: string[] = [];
  for (const action of LOCAL_FIRST_FEEDBACK_ACTIONS) {
    const item = summary(action, samples[action], budgets[action]);
    actions[action] = item;
    if (item.count < LOCAL_FIRST_FEEDBACK_MIN_SAMPLES) {
      failures.push(action + ': insufficient samples (' + item.count + ' < ' + LOCAL_FIRST_FEEDBACK_MIN_SAMPLES + ')');
    }
    if (item.count >= LOCAL_FIRST_FEEDBACK_MIN_SAMPLES && item.p95Ms > item.budgetP95Ms) {
      failures.push(action + ': p95 ' + item.p95Ms + 'ms > ' + item.budgetP95Ms + 'ms');
    }
    if (item.count >= LOCAL_FIRST_FEEDBACK_MIN_SAMPLES && item.maxMs > item.budgetMaxMs) {
      failures.push(action + ': max ' + item.maxMs + 'ms > ' + item.budgetMaxMs + 'ms');
    }
  }
  return {
    protocol: LOCAL_FIRST_FEEDBACK_GATE_PROTOCOL,
    pass: failures.length === 0,
    budgets,
    minSamples: LOCAL_FIRST_FEEDBACK_MIN_SAMPLES,
    actions,
    failures,
  };
}
