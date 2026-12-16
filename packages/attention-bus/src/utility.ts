export type AttentionalFocusState =
  | 'deep_focus'
  | 'reading_dwell'
  | 'hesitating_regress'
  | 'idle_browsing';

export type PresentationStyle =
  | 'ambient_blank_space' // lowest interruption cost: fades out autonomously
  | 'subtle_dot'          // minimal spatial recall dot
  | 'inline_prompt';      // higher interruption cost: requires dismissal

export type FocusDistribution = Record<AttentionalFocusState, number>;

const DEFAULT_COST_MATRIX: Record<PresentationStyle, Record<AttentionalFocusState, number>> = {
  subtle_dot: {
    deep_focus: 0.08,
    reading_dwell: 0.05,
    hesitating_regress: 0.02,
    idle_browsing: 0.01,
  },
  ambient_blank_space: {
    deep_focus: 0.45,
    reading_dwell: 0.2,
    hesitating_regress: 0.08,
    idle_browsing: 0.05,
  },
  inline_prompt: {
    deep_focus: 0.95,
    reading_dwell: 0.7,
    hesitating_regress: 0.35,
    idle_browsing: 0.2,
  },
};

/**
 * Horvitz Attention-Sensitive Alerting utility model:
 * ECA(A_i) = sum_j C_a(A_i, F_j) * P(F_j | E_a)
 * NEVA = EVTA - ECA(A_i)
 */
export function computeExpectedCostOfAlerting(
  style: PresentationStyle,
  focusDist: FocusDistribution,
): number {
  const row = DEFAULT_COST_MATRIX[style];
  let eca = 0;
  for (const state of Object.keys(row) as AttentionalFocusState[]) {
    eca += row[state] * (focusDist[state] ?? 0);
  }
  return Number(eca.toFixed(4));
}

export function evaluateProactiveUtility(params: {
  expectedValueOfAlert: number; // EVTA in [0, 1]
  style: PresentationStyle;
  focusDist: FocusDistribution;
  minMargin?: number;
}): { eca: number; neva: number; shouldTrigger: boolean } {
  const eca = computeExpectedCostOfAlerting(params.style, params.focusDist);
  const neva = Number((params.expectedValueOfAlert - eca).toFixed(4));
  const threshold = params.minMargin ?? 0.05;
  return {
    eca,
    neva,
    shouldTrigger: neva > threshold,
  };
}
