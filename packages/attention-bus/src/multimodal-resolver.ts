import type {
  BoundingBox,
  CandidateFusionScore,
  GazeAttentionEvidence,
  IntentActivationChannel,
  MultimodalEvidence,
  MultimodalTargetResolution,
  NormalizedIntentCommand,
  PointerAttentionEvidence,
  SpatialOrderAxis,
  SpatialReferringConstraint,
  VisualEntityCandidate
} from '@inframe/core-types';

export interface MultimodalResolverConfig {
  readonly pointerWeight?: number;
  readonly gazeWeight?: number;
  readonly spatialWeight?: number;
  readonly minResolvedProbability?: number;
  readonly minTopTwoMargin?: number;
  readonly defaultGazeSigmaPx?: number;
  readonly pointerFalloffSigmaPx?: number;
}

const EPS = 1e-4;

function boxCenter(box: BoundingBox): { cx: number; cy: number } {
  return {
    cx: box.x + box.width / 2,
    cy: box.y + box.height / 2
  };
}

function distanceToBox(px: number, py: number, box: BoundingBox): number {
  const dx = Math.max(box.x - px, 0, px - (box.x + box.width));
  const dy = Math.max(box.y - py, 0, py - (box.y + box.height));
  return Math.hypot(dx, dy);
}

function gaussian(dist: number, sigma: number): number {
  const s = Math.max(sigma, 1);
  return Math.exp(-0.5 * (dist / s) * (dist / s));
}

function compareAlongAxis(
  axis: SpatialOrderAxis,
  a: { cx: number; cy: number },
  b: { cx: number; cy: number }
): number {
  switch (axis) {
    case 'left_to_right':
      return a.cx - b.cx;
    case 'right_to_left':
      return b.cx - a.cx;
    case 'top_to_bottom':
      return a.cy - b.cy;
    case 'bottom_to_top':
      return b.cy - a.cy;
    default:
      return 0;
  }
}

function computePointerLikelihood(
  candidate: VisualEntityCandidate,
  pointer: PointerAttentionEvidence,
  sigmaPx: number
): number {
  const dist = distanceToBox(pointer.x, pointer.y, candidate.box);
  const spatial = dist === 0 ? 1.0 : gaussian(dist, sigmaPx);
  const velocity = pointer.velocityPxPerSec ?? 0;
  const passThroughPenalty = velocity > 900 && pointer.dwellMs < 80 ? 0.35 : 1.0;
  return Math.max(EPS, spatial * passThroughPenalty + (1 - passThroughPenalty) * 0.25);
}

function computeGazeLikelihood(
  candidate: VisualEntityCandidate,
  gaze: GazeAttentionEvidence,
  defaultSigmaPx: number
): number {
  const sigma = gaze.sigmaPx ?? defaultSigmaPx;
  const dist = distanceToBox(gaze.x, gaze.y, candidate.box);
  const { cx, cy } = boxCenter(candidate.box);
  const centerDist = Math.hypot(gaze.x - cx, gaze.y - cy);
  const raw = 0.65 * gaussian(dist, sigma) + 0.35 * gaussian(centerDist, sigma * 1.4);
  const conf = Math.min(1, Math.max(0.1, gaze.confidence));
  return Math.max(EPS, conf * raw + (1 - conf) * 0.2);
}

function computeSpatialLikelihoodMap(
  candidates: readonly VisualEntityCandidate[],
  spatial: SpatialReferringConstraint
): Map<string, number> {
  const scores = new Map<string, number>();

  const filtered = candidates.filter((c) => {
    if (spatial.kindFilter && c.kind !== spatial.kindFilter) return false;
    if (spatial.attributeHints && spatial.attributeHints.length > 0) {
      const attrs = new Set((c.attributes ?? []).map((a) => a.toLowerCase()));
      const hasAll = spatial.attributeHints.every((h) => attrs.has(h.toLowerCase()));
      if (!hasAll) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    for (const c of candidates) scores.set(c.id, EPS);
    return scores;
  }

  const filteredIds = new Set(filtered.map((c) => c.id));
  for (const c of candidates) {
    if (!filteredIds.has(c.id)) scores.set(c.id, 0.02);
  }

  if (spatial.axis && spatial.ordinal !== undefined && spatial.ordinal >= 1) {
    const axis = spatial.axis;
    const sorted = [...filtered].sort((a, b) => {
      const ca = boxCenter(a.box);
      const cb = boxCenter(b.box);
      return compareAlongAxis(axis, ca, cb);
    });

    sorted.forEach((c, idx) => {
      const rank = idx + 1;
      const rankDiff = Math.abs(rank - spatial.ordinal!);
      const score = rankDiff === 0 ? 1.0 : rankDiff === 1 ? 0.15 : 0.02;
      scores.set(c.id, score);
    });
  } else {
    for (const c of filtered) {
      scores.set(c.id, 1.0);
    }
  }

  return scores;
}

/**
 * Fuses pointer hover, eye-tracking gaze, and spatial referring language over a shared
 * Visual Scene Graph using weighted Bayesian likelihoods.
 */
export class MultimodalDeicticResolver {
  private readonly pointerWeight: number;
  private readonly gazeWeight: number;
  private readonly spatialWeight: number;
  private readonly minResolvedProbability: number;
  private readonly minTopTwoMargin: number;
  private readonly defaultGazeSigmaPx: number;
  private readonly pointerFalloffSigmaPx: number;

  constructor(config: MultimodalResolverConfig = {}) {
    this.pointerWeight = config.pointerWeight ?? 1.4;
    this.gazeWeight = config.gazeWeight ?? 1.1;
    this.spatialWeight = config.spatialWeight ?? 1.6;
    this.minResolvedProbability = config.minResolvedProbability ?? 0.65;
    this.minTopTwoMargin = config.minTopTwoMargin ?? 0.15;
    this.defaultGazeSigmaPx = config.defaultGazeSigmaPx ?? 75;
    this.pointerFalloffSigmaPx = config.pointerFalloffSigmaPx ?? 28;
  }

  resolve(
    candidates: readonly VisualEntityCandidate[],
    evidence: MultimodalEvidence
  ): MultimodalTargetResolution {
    const activeModalities: ('pointer' | 'gaze' | 'spatial_language')[] = [];
    if (evidence.pointer) activeModalities.push('pointer');
    if (evidence.gaze) activeModalities.push('gaze');
    if (evidence.spatial) activeModalities.push('spatial_language');

    if (candidates.length === 0 || activeModalities.length === 0) {
      return {
        status: 'no_match',
        partLabel: evidence.spatial?.partLabel,
        confidence: 0,
        entropy: 0,
        rankedCandidates: [],
        activeModalities
      };
    }

    const spatialMap = evidence.spatial
      ? computeSpatialLikelihoodMap(candidates, evidence.spatial)
      : undefined;

    const unnormalized: Array<{
      candidate: VisualEntityCandidate;
      score: number;
      pointerLikelihood: number;
      gazeLikelihood: number;
      spatialLikelihood: number;
    }> = [];

    let total = 0;
    for (const candidate of candidates) {
      const prior = Math.max(EPS, candidate.prior ?? 1 / candidates.length);
      const pLik = evidence.pointer
        ? computePointerLikelihood(candidate, evidence.pointer, this.pointerFalloffSigmaPx)
        : 1;
      const gLik = evidence.gaze
        ? computeGazeLikelihood(candidate, evidence.gaze, this.defaultGazeSigmaPx)
        : 1;
      const sLik = spatialMap ? (spatialMap.get(candidate.id) ?? EPS) : 1;

      const effectivePtrWeight =
        evidence.pointer && (evidence.pointer.velocityPxPerSec ?? 0) > 900 && evidence.pointer.dwellMs < 80
          ? this.pointerWeight * 0.3
          : this.pointerWeight;

      const combined =
        prior *
        (evidence.pointer ? Math.pow(pLik, effectivePtrWeight) : 1) *
        (evidence.gaze ? Math.pow(gLik, this.gazeWeight) : 1) *
        (evidence.spatial ? Math.pow(sLik, this.spatialWeight) : 1);

      total += combined;
      unnormalized.push({
        candidate,
        score: combined,
        pointerLikelihood: pLik,
        gazeLikelihood: gLik,
        spatialLikelihood: sLik
      });
    }

    const rankedCandidates: CandidateFusionScore[] = unnormalized
      .map((item) => ({
        candidate: item.candidate,
        probability: total > 0 ? item.score / total : 0,
        pointerLikelihood: item.pointerLikelihood,
        gazeLikelihood: item.gazeLikelihood,
        spatialLikelihood: item.spatialLikelihood
      }))
      .sort((a, b) => b.probability - a.probability);

    let entropy = 0;
    for (const item of rankedCandidates) {
      if (item.probability > 0) {
        entropy -= item.probability * Math.log2(item.probability);
      }
    }

    const top1 = rankedCandidates[0];
    const top2 = rankedCandidates[1];
    const margin = top1 ? top1.probability - (top2?.probability ?? 0) : 0;

    if (!top1 || top1.probability < 0.25) {
      return {
        status: 'no_match',
        partLabel: evidence.spatial?.partLabel,
        confidence: top1?.probability ?? 0,
        entropy,
        rankedCandidates,
        activeModalities
      };
    }

    const isResolved =
      rankedCandidates.length === 1 ||
      (top1.probability >= this.minResolvedProbability && margin >= this.minTopTwoMargin);

    return {
      status: isResolved ? 'resolved' : 'ambiguous_top_k',
      resolvedTarget: isResolved ? top1.candidate : undefined,
      partLabel: evidence.spatial?.partLabel,
      confidence: top1.probability,
      entropy,
      rankedCandidates,
      activeModalities
    };
  }
}

export function normalizeOrthogonalCommand(params: {
  commandId: string;
  rawUtterance: string;
  activationChannel: IntentActivationChannel;
  candidates: readonly VisualEntityCandidate[];
  evidence: MultimodalEvidence;
  resolver?: MultimodalDeicticResolver;
  timestampMs?: number;
}): NormalizedIntentCommand {
  const resolver = params.resolver ?? new MultimodalDeicticResolver();
  const targetResolution = resolver.resolve(params.candidates, params.evidence);
  return {
    commandId: params.commandId,
    rawUtterance: params.rawUtterance,
    activationChannel: params.activationChannel,
    targetResolution,
    timestampMs: params.timestampMs ?? Date.now()
  };
}
