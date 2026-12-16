export interface BoundingBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type VisualEntityKind =
  | 'person'
  | 'desktop_icon'
  | 'ui_control'
  | 'text_block'
  | 'chart'
  | 'image_region'
  | 'unknown';

export interface VisualEntityCandidate {
  readonly id: string;
  readonly kind: VisualEntityKind;
  readonly label?: string;
  readonly box: BoundingBox;
  readonly attributes?: readonly string[];
  readonly nativeRef?: string;
  readonly prior?: number;
}

export type SpatialOrderAxis =
  | 'left_to_right'
  | 'right_to_left'
  | 'top_to_bottom'
  | 'bottom_to_top';

export interface SpatialReferringConstraint {
  readonly kindFilter?: VisualEntityKind;
  readonly axis?: SpatialOrderAxis;
  /** 1-based ordinal index along `axis` (e.g. "从左往右第三个" => ordinal: 3) */
  readonly ordinal?: number;
  readonly attributeHints?: readonly string[];
  /** Optional part-level sub-target inside the resolved entity (e.g. "衣服") */
  readonly partLabel?: string;
}

export interface PointerAttentionEvidence {
  readonly x: number;
  readonly y: number;
  readonly dwellMs: number;
  /** Lower weight if pointer is moving rapidly (pass-through) */
  readonly velocityPxPerSec?: number;
}

export interface GazeAttentionEvidence {
  readonly x: number;
  readonly y: number;
  readonly dwellMs: number;
  /** 0..1 calibrated confidence from eye-tracking pipeline */
  readonly confidence: number;
  /** Spatial uncertainty radius in screen px (e.g. ~75px webcam, ~20px Tobii) */
  readonly sigmaPx?: number;
}

export interface MultimodalEvidence {
  readonly pointer?: PointerAttentionEvidence;
  readonly gaze?: GazeAttentionEvidence;
  readonly spatial?: SpatialReferringConstraint;
}

export interface CandidateFusionScore {
  readonly candidate: VisualEntityCandidate;
  readonly probability: number;
  readonly pointerLikelihood: number;
  readonly gazeLikelihood: number;
  readonly spatialLikelihood: number;
}

export interface MultimodalTargetResolution {
  readonly status: 'resolved' | 'ambiguous_top_k' | 'no_match';
  readonly resolvedTarget?: VisualEntityCandidate;
  readonly partLabel?: string;
  readonly confidence: number;
  readonly entropy: number;
  readonly rankedCandidates: readonly CandidateFusionScore[];
  readonly activeModalities: readonly ('pointer' | 'gaze' | 'spatial_language')[];
}

export type IntentActivationChannel =
  | 'hotkey_text'
  | 'voice_only'
  | 'voice_with_gaze'
  | 'pointer_gesture';

export interface NormalizedIntentCommand {
  readonly commandId: string;
  readonly rawUtterance: string;
  readonly activationChannel: IntentActivationChannel;
  readonly targetResolution: MultimodalTargetResolution;
  readonly timestampMs: number;
}

export type OsAssetKind = 'desktop_wallpaper' | 'desktop_icon_layout';

export interface OsAssetRollbackRecord {
  readonly ledgerEntryId: string;
  readonly assetKind: OsAssetKind;
  readonly previousPathOrState: string;
  readonly appliedPathOrState: string;
  readonly createdAtMs: number;
}
