import type {
  ISceneGraphProvider,
  SceneGraphSnapshot,
  SceneQueryContext,
  VisualEntityCandidate
} from '@inframe/core-types';

export interface CompositeSceneResult {
  readonly candidates: readonly VisualEntityCandidate[];
  readonly snapshots: readonly SceneGraphSnapshot[];
}

/**
 * Queries all matching ISceneGraphProvider backends in priority order
 * (e.g. DOM/UIA structured elements first, pixel segmentation fallback/augmentation)
 * and merges candidates without duplicating identical IDs.
 */
export class CompositeSceneGraphProvider {
  private readonly providers: ISceneGraphProvider[];

  constructor(providers: readonly ISceneGraphProvider[] = []) {
    this.providers = [...providers].sort((a, b) => b.priority - a.priority);
  }

  register(provider: ISceneGraphProvider): void {
    this.providers.push(provider);
    this.providers.sort((a, b) => b.priority - a.priority);
  }

  async collect(ctx: SceneQueryContext): Promise<CompositeSceneResult> {
    const active = this.providers.filter((p) => p.supports(ctx));
    const snapshots = await Promise.all(active.map((p) => p.extractCandidates(ctx)));

    const seenIds = new Set<string>();
    const merged: VisualEntityCandidate[] = [];
    for (const snap of snapshots) {
      for (const candidate of snap.candidates) {
        if (!seenIds.has(candidate.id)) {
          seenIds.add(candidate.id);
          merged.push(candidate);
        }
      }
    }

    return { candidates: merged, snapshots };
  }
}
