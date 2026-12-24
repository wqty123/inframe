export type TimestampMs = number;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ScreenSize {
  readonly width: number;
  readonly height: number;
  /** Virtual-desktop origin offsets: monitors left/above the primary live at negative coordinates. */
  readonly originX?: number;
  readonly originY?: number;
}

export type PermissionMode = 'read_only' | 'confirm_writes' | 'full_access';

export type ProtectedTargetKind = 'password_field' | 'secure_input';

export const HARD_PROTECTED_TARGETS: ReadonlySet<string> = new Set<ProtectedTargetKind>([
  'password_field',
  'secure_input',
]);

export type AttentionSignal =
  | { readonly kind: 'pointer'; readonly x: number; readonly y: number; readonly ts: TimestampMs }
  | { readonly kind: 'gaze'; readonly x: number; readonly y: number; readonly confidence: number; readonly sigmaPx: number; readonly dwellMs: number; readonly ts: TimestampMs }
  | { readonly kind: 'hotkey'; readonly key: string; readonly pressed: boolean; readonly ts: TimestampMs }
  | { readonly kind: 'selection'; readonly x: number; readonly y: number; readonly ts: TimestampMs }
  | { readonly kind: 'utterance'; readonly phrase: string; readonly spokenTs: TimestampMs };

export interface ExternalGazeSample {
  readonly tsMs: TimestampMs;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly confidence: number;
  readonly sourceSigmaPx?: number;
}

export interface Fixation {
  readonly cx: number;
  readonly cy: number;
  readonly startTs: TimestampMs;
  readonly endTs: TimestampMs;
  readonly durationMs: number;
  readonly confidence: number;
}

export interface DeicticRef {
  readonly phrase: string;
  readonly spokenTs: TimestampMs;
  readonly targetPoint: Point;
  readonly fixation?: Fixation;
}

export interface SceneCandidate {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly box: Rect;
  readonly text?: string;
  readonly prior?: number;
}

export interface FocusFrame {
  readonly ts: TimestampMs;
  readonly pointer: Point | null;
  readonly selection: Point | null;
  readonly gaze: { readonly x: number; readonly y: number; readonly confidence: number; readonly sigmaPx: number; readonly dwellMs: number } | null;
  readonly resolvedCandidate: SceneCandidate | null;
  readonly deicticRefs: readonly DeicticRef[];
}

export interface ObserveRequest {
  readonly intent?: string;
  readonly spokenTs?: TimestampMs;
  readonly candidates?: readonly SceneCandidate[];
  readonly includeRecentMs?: number;
  /** Optional local long-poll budget for a new native voice trigger/transcript. */
  readonly waitForVoiceMs?: number;
  /**
   * Incremental observe watermark. When set, per-round collections (voice events, input
   * nacks, latency traces, spatial objects, newly created overlays) are filtered to entries
   * at/after this timestamp so multi-round model context stays constant-size.
   */
  readonly sinceTs?: number;
  /** Set false to omit the full active overlay set (pull it on demand instead). */
  readonly includeOverlays?: boolean;
  /** Set false to omit the spatial object graph (use ROI/speculative context instead). */
  readonly includeSpatialObjects?: boolean;
  /** Opt-in full workspace entries; default returns lightweight per-workspace summaries only. */
  readonly includeWorkspaces?: boolean;
}

export interface VisualSample {
  readonly rect: Rect;
  readonly marginPx: number;
  readonly backgroundRgb: readonly [number, number, number];
  readonly marginRgb: readonly [number, number, number];
  readonly contrast: number;
  readonly marginWhitespaceRatio: number;
}

export interface UiEvent {
  readonly cardId: string;
  readonly action: 'quiz_submit' | 'quiz_next' | 'quiz_prev' | 'hint_expand'
    | 'chart_select' | 'chart_param_change' | 'table_sort' | 'table_edit'
    | 'chip_expand' | 'dismiss' | 'component_moved' | string;
  readonly selectedIds?: readonly string[];
  readonly latencyMs?: number;
  /** Structured payload for rich interactions — issue #96 spatialInkPrompt carries
   * `{ anchors: [{id,text,x,y,tsMs}], submitTrigger, submittedAtMs }`. A drag/drop emits
   * `action: 'component_moved'` with a `ComponentMovedData` payload (issue #99). */
  readonly data?: unknown;
  /** Wire-level event name for host-posted component events (for example
   * `liveSurface.state` / `liveSurface.dissolved`); native usually mirrors it
   * into `action` and carries the rest in `data`. */
  readonly event?: string;
  readonly id?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly nodes?: readonly unknown[];
  readonly dissolved?: boolean;
  readonly tsMs: number;
}

export interface VoiceEvent {
  readonly text: string;
  readonly kind: 'deictic' | 'transcript' | string;
  readonly startMs: TimestampMs;
  readonly endMs: TimestampMs;
  readonly isFinal: boolean;
  readonly emittedTsMs?: TimestampMs;
  readonly endToEmitMs?: number;
  readonly vadEndToEmitMs?: number;
}

export interface InputNackEvent {
  readonly seq: number;
  readonly tsMs: number;
  readonly kind: 'mouse' | 'key' | 'esc' | 'target_invalid' | string;
  readonly reason: string;
}

export interface GazePronounBinding {
  readonly pronoun: '$1' | '$2' | '$3';
  readonly candidateId: string;
  readonly label: string;
  readonly box: Rect;
  readonly lastGazeTs: TimestampMs;
  readonly sampleCount: number;
}

export interface CognitiveBlockageState {
  readonly detected: boolean;
  readonly regressionSaccades: number;
  readonly dwellMs: number;
  readonly hint: string;
  readonly expiresTs: TimestampMs;
}

export interface SpeculativeLocalContext {
  readonly source: 'local_zero_token';
  readonly roi: Rect;
  readonly warmedTs: TimestampMs;
  readonly gaze: Point;
  readonly candidates: readonly SceneCandidate[];
  readonly ocrWords: readonly { readonly text: string; readonly rect: Rect }[];
  readonly visualSamples: readonly VisualSample[];
  readonly latencyMs?: number;
}

export interface ObserveResult {
  readonly ts: TimestampMs;
  readonly focus: FocusFrame;
  readonly intent?: string;
  readonly activeOverlays: readonly PaintOp[];
  readonly recentSignalsCount: number;
  readonly inputNacks?: readonly InputNackEvent[];
  readonly uiEvents?: readonly UiEvent[];
  readonly voiceEvents?: readonly VoiceEvent[];
  readonly latestUtterance?: VoiceEvent;
  readonly latencyTraces?: readonly import('./trace.js').LatencyTrace[];
  readonly spatialObjects?: readonly unknown[];
  readonly visualSamples?: readonly VisualSample[];
  readonly spatialWorkspaces?: readonly unknown[];
  readonly gazePronouns?: readonly GazePronounBinding[];
  readonly cognitiveBlockage?: CognitiveBlockageState;
  readonly speculativeContext?: SpeculativeLocalContext;
}

/** Zero-copy BGRA image source published by native Layer 1 shared memory. */
export interface PaintImageSource {
  readonly name: string;
  readonly sizeBytes: number;
  readonly headerBytes: number;
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly format: 'bgra8';
  readonly frameSeq: number;
}

export interface OverlayStyle {
  readonly backgroundRgb?: readonly [number, number, number];
  readonly textRgb?: readonly [number, number, number];
  readonly accentRgb?: readonly [number, number, number];
  /** Optional patch opacity (0..1) for the premultiplied-alpha compositor. */
  readonly opacity?: number;
}

export interface AnchoredRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Thin callout leader endpoint. For anchored paint this uses the same host-client coordinate space as the anchor; otherwise it is an absolute physical-screen point. */
export interface PaintPoint {
  readonly x: number;
  readonly y: number;
}

/** Host-window surface binding for spatial overlays. Rect units are client pixels by default, or 0..1 normalized client ratios. */
export interface PaintAnchor {
  readonly hwnd: number;
  readonly rect: AnchoredRect;
  readonly coordinateSpace?: 'clientPixels' | 'clientNormalized';
  readonly scrollXRatio?: number;
  readonly scrollYRatio?: number;
  /** Stable semantic host identity used by Spatial LayerFS; native Win32 ignores this runtime-only field. */
  readonly hostKey?: string;
  /** Optional content fingerprint for immutable host identity (file/page hash). */
  readonly documentHash?: string;
}

/**
 * `UiEvent.data` payload of a `component_moved` interaction (issue #99), written by the
 * L1 host page after a drag and enriched by the native overlay once it has applied the
 * move. `dx`/`dy` are physical screen-pixel deltas, `rect` is the new physical screen
 * rect and `anchor` is the already-shifted native anchor (null when unanchored). The
 * native anchor wire shape omits runtime-only `hostKey`/`documentHash`; runtime merges
 * those back from the patch's previous anchor and never drops its scroll ratios.
 */
export interface ComponentMovedData {
  readonly event?: string;
  readonly id?: string;
  readonly dx?: number;
  readonly dy?: number;
  readonly rect?: Rect;
  readonly anchor?: PaintAnchor | null;
  readonly devicePixelRatio?: number;
}

export interface SpatialPaintSemantics {
  readonly role: 'annotation' | 'portal' | 'live_surface' | 'hint';
  readonly sourceHostKey?: string;
  readonly targetHostKey?: string;
  readonly sourceObjectId?: string;
  /** Last known screen-space source slice for live semantic portal refresh. */
  readonly sourceRect?: Rect;
  readonly interaction?: 'drag' | 'slider' | 'reorder' | 'inspect';
  readonly parameters?: Readonly<Record<string, number | string | boolean>>;
}

interface PaintUpsertFields {
  readonly rect: Rect;
  readonly kind: 'text' | 'callout' | 'outline' | 'image_patch' | 'glint' | 'diagram' | 'quiz';
  readonly content: string;
  readonly zIndex?: number;
  readonly ttlMs?: number;
  /** Optional patch opacity (0..1); mirrors protocol.rs top-level opacity. */
  readonly opacity?: number;
  readonly createdAt?: TimestampMs;
  readonly anchor?: PaintAnchor;
  readonly style?: OverlayStyle;
  readonly semantics?: SpatialPaintSemantics;
  /** Shared-memory BGRA pixels for image_patch/semantic portal surfaces. */
  readonly image?: PaintImageSource;
  /** Optional thin line from the annotation surface to the referenced content. */
  readonly leaderTo?: PaintPoint;
  /** Rich vector diagram payload for kind=diagram (issue #70). */
  readonly diagram?: {
    readonly format: 'svg' | 'mermaid' | 'katex' | 'html_fragment';
    readonly content?: string;
    readonly contentDelta?: string;
  };
  /** Interactive quiz payload for kind=quiz; answers flow back through uiEvents. */
  readonly quiz?: {
    readonly question: string;
    readonly options: ReadonlyArray<{ readonly id: string; readonly label: string }>;
    readonly multiSelect?: boolean;
    readonly instantFeedback?: boolean;
    readonly correctIds?: readonly string[];
    readonly hint?: string;
    readonly explanation?: string;
  };
  /** Multi-question deck rendered by the L1 host page (issue #73). */
  readonly quizDeck?: {
    readonly questions: ReadonlyArray<NonNullable<PaintUpsertFields['quiz']>>;
    readonly currentIndex?: number;
  };
  /** Interactive bar/line chart (issue #73). */
  readonly chart?: {
    readonly chartType: 'bar' | 'line';
    readonly series: ReadonlyArray<{ readonly label: string; readonly values: readonly number[] }>;
    readonly xLabel?: string;
    readonly yLabel?: string;
    readonly xCategories?: readonly string[];
    readonly sourceLabel?: string;
  };
  /** Operable table (issue #73). */
  readonly table?: {
    readonly columns: readonly string[];
    readonly rows: ReadonlyArray<readonly string[]>;
    readonly sortable?: boolean;
    readonly editable?: boolean;
  };
  /** Figure with caption / optical blend (issue #73). */
  readonly figure?: {
    readonly format: string;
    readonly content: string;
    readonly caption?: string;
    readonly opticalBlend?: boolean;
  };
  /** Live Surface (issue #91): parametric curve + sliders / draggable nodes,
   * recomputed locally in the L1 host at display refresh — zero LLM round trips. */
  readonly liveSurface?: {
    readonly sliders?: ReadonlyArray<{
      readonly id: string;
      readonly label?: string;
      readonly min?: number;
      readonly max?: number;
      readonly step?: number;
      readonly value?: number;
    }>;
    readonly expression?: string;
    readonly xRange?: readonly [number, number];
    readonly nodes?: ReadonlyArray<{
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly label?: string;
    }>;
  };
  /** replace_in_place erases dead pixels underneath with a paper-matched opaque
   * backdrop + feathered edges; margin keeps the default glass surface. */
  readonly surfaceMode?: 'margin' | 'replace_in_place';
}

export type PaintUpsertOp = {
  readonly op: 'upsert';
  readonly id: string;
} & PaintUpsertFields;

export type PaintOp =
  | PaintUpsertOp
  | {
      readonly op: 'remove';
      readonly id: string;
    }
  | {
      readonly op: 'clear_all';
    }
  /** Begin a streaming paint surface. `streamId` is also the overlay patch id. */
  | ({
      readonly op: 'begin';
      readonly streamId: string;
    } & PaintUpsertFields)
  /** Append or replace content incrementally; deltas are visible immediately. */
  | {
      readonly op: 'delta';
      readonly streamId: string;
      readonly rect?: Rect;
      readonly kind?: PaintUpsertFields['kind'];
      readonly content?: string;
      readonly contentDelta?: string;
      readonly zIndex?: number;
      readonly ttlMs?: number;
      readonly opacity?: number;
      readonly anchor?: PaintAnchor;
      readonly style?: OverlayStyle;
      readonly semantics?: SpatialPaintSemantics;
      readonly image?: PaintImageSource;
      readonly leaderTo?: PaintPoint;
      readonly diagram?: PaintUpsertFields['diagram'];
      readonly quiz?: PaintUpsertFields['quiz'];
      readonly quizDeck?: PaintUpsertFields['quizDeck'];
      readonly chart?: PaintUpsertFields['chart'];
      readonly table?: PaintUpsertFields['table'];
      readonly figure?: PaintUpsertFields['figure'];
      readonly liveSurface?: PaintUpsertFields['liveSurface'];
      readonly surfaceMode?: PaintUpsertFields['surfaceMode'];
    }
  /** Mark a stream complete. TTL freshness starts at ready time when ttlMs is present. */
  | {
      readonly op: 'ready';
      readonly streamId: string;
      readonly rect?: Rect;
      readonly kind?: PaintUpsertFields['kind'];
      readonly content?: string;
      readonly contentDelta?: string;
      readonly zIndex?: number;
      readonly ttlMs?: number;
      readonly opacity?: number;
      readonly anchor?: PaintAnchor;
      readonly style?: OverlayStyle;
      readonly semantics?: SpatialPaintSemantics;
      readonly image?: PaintImageSource;
      readonly leaderTo?: PaintPoint;
      readonly diagram?: PaintUpsertFields['diagram'];
      readonly quiz?: PaintUpsertFields['quiz'];
      readonly quizDeck?: PaintUpsertFields['quizDeck'];
      readonly chart?: PaintUpsertFields['chart'];
      readonly table?: PaintUpsertFields['table'];
      readonly figure?: PaintUpsertFields['figure'];
      readonly liveSurface?: PaintUpsertFields['liveSurface'];
      readonly surfaceMode?: PaintUpsertFields['surfaceMode'];
    }
  /** Cancel and remove an in-progress stream without committing it to spatial memory. */
  | {
      readonly op: 'cancelled';
      readonly streamId: string;
    };

export interface ActionOp {
  readonly id: string;
  readonly kind: string;
  readonly summary: string;
  readonly targetKind?: string;
  readonly irreversible?: boolean;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ReversibleAction {
  readonly op: ActionOp;
  prepare(): Promise<void> | void;
  preview?(): Promise<void> | void;
  commit(): Promise<void> | void;
  rollback(): Promise<void> | void;
}

export interface ConfirmWriteContext {
  readonly op: ActionOp;
  readonly reason: string;
}

export type ConfirmWriteHandler = (ctx: ConfirmWriteContext) => Promise<boolean> | boolean;

export interface RecallEntry {
  readonly id: number;
  readonly ts: TimestampMs;
  readonly kind: string;
  readonly text: string;
  readonly region?: Rect;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RecallQuery {
  readonly text?: string;
  readonly kind?: string;
  readonly sinceTs?: TimestampMs;
  readonly untilTs?: TimestampMs;
  readonly limit?: number;
  readonly offset?: number;
}
