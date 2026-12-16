import type { BoundingBox, VisualEntityCandidate, VisualEntityKind } from './multimodal.js';

export type SceneProviderSource = 'dom_a11y' | 'win_uia' | 'pixel_segmentation' | 'ocr_layout';

export interface SceneQueryContext {
  readonly appId: string;
  readonly windowHandle?: string;
  readonly viewport: BoundingBox;
  readonly focusPoint?: { readonly x: number; readonly y: number };
  readonly requestedKinds?: readonly VisualEntityKind[];
}

export interface SceneGraphSnapshot {
  readonly source: SceneProviderSource;
  readonly capturedAtMonotonicMs: number;
  readonly candidates: readonly VisualEntityCandidate[];
  /** Optional mapping from screen coordinates back to underlying source/asset coordinates */
  readonly assetTransform?: {
    readonly assetPath: string;
    readonly scaleX: number;
    readonly scaleY: number;
    readonly offsetX: number;
    readonly offsetY: number;
  };
}

/**
 * Unified visual scene graph provider implemented by DOM adapters, Win32 UIA,
 * and open-vocabulary pixel segmentation backends.
 */
export interface ISceneGraphProvider {
  readonly id: string;
  readonly source: SceneProviderSource;
  readonly priority: number;
  supports(ctx: SceneQueryContext): boolean;
  extractCandidates(ctx: SceneQueryContext): Promise<SceneGraphSnapshot>;
}

export type ActionLifecycleState =
  | 'prepared'
  | 'previewing'
  | 'committed'
  | 'rolled_back'
  | 'failed';

export interface ReversibleActionMetadata {
  readonly actionId: string;
  readonly kind:
    | 'dom_text_replace'
    | 'dwrite_shadow_replace'
    | 'wallpaper_replace'
    | 'desktop_icon_move'
    | 'overlay_frame'
    | 'policy_apply';
  readonly description: string;
  readonly sessionId: string;
  readonly anchorFingerprint?: string;
}

/**
 * Unified reversible transaction contract so DOM edits, DirectWrite hooks,
 * wallpaper replacements, and desktop icon moves share one atomic rollback path.
 */
export interface IReversibleAction {
  readonly metadata: ReversibleActionMetadata;
  prepare(): Promise<void>;
  preview?(): Promise<void>;
  commit(): Promise<Record<string, unknown>>;
  rollback(): Promise<void>;
}

export interface TransactionRecord {
  readonly actionId: string;
  readonly metadata: ReversibleActionMetadata;
  readonly state: ActionLifecycleState;
  readonly updatedAtMs: number;
  readonly error?: string;
}

export interface RollbackReport {
  readonly totalAttempted: number;
  readonly succeededIds: readonly string[];
  readonly failed: readonly { readonly actionId: string; readonly error: string }[];
}
