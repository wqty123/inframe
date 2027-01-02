import type { BackgroundJobProgress, BackgroundJobSnapshot } from './sla-budget.js';
import type { ApcaInkTokens } from './optical-blend-policy.js';
import type { VisualCitationPayload } from './visual-citation-bridge.js';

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

/** Strong machine-readable action error codes (issue #114 Phase 2). */
export const ACT_ERROR_CODES = [
  'STALE_SNAPSHOT',
  'WINDOW_CHANGED',
  'SCREENSHOT_REQUIRED',
  'FOREGROUND_REQUIRED',
  'WINDOW_OBSCURED',
  'USER_ACTIVE',
  // Finer-grained causes used by the runtime/native adapters (issue #114 Phase 2):
  // target_stale / input_preempted / focus_not_owned / permission_denied /
  // coordinate_out_of_bounds map to these canonical upper-case codes.
  'TARGET_STALE',
  'INPUT_PREEMPTED',
  'FOCUS_NOT_OWNED',
  'PERMISSION_DENIED',
  'COORDINATE_OUT_OF_BOUNDS',
] as const;
export type ActErrorCode = typeof ACT_ERROR_CODES[number];

/** Error carrying one of the strong semantic action codes. */
export class ActError extends Error {
  constructor(readonly code: ActErrorCode | string, message: string) {
    super(message);
    this.name = 'ActError';
  }
}

export type ProtectedTargetKind = 'password_field' | 'secure_input';

export const HARD_PROTECTED_TARGETS: ReadonlySet<string> = new Set<ProtectedTargetKind>([
  'password_field',
  'secure_input',
]);

/**
 * Scroll activity channel (#132 / Refs #373): emitted for wheel/touch/keyboard/UIA
 * scrolling. `deltaX`/`deltaY` are optional; explicit zero deltas are a no-op.
 */
export interface ScrollAttentionSignal {
  readonly kind: 'scroll';
  readonly ts: TimestampMs;
  readonly deltaX?: number;
  readonly deltaY?: number;
}

/**
 * Scroll-hesitation channel (#132 / Refs #373): reports how long the viewport
 * has stayed at the same scroll offset after scrolling.
 */
export interface ScrollHesitationAttentionSignal {
  readonly kind: 'scroll_hesitation';
  readonly ts: TimestampMs;
  readonly dwellMs?: number;
}

export type AttentionSignal =
  | { readonly kind: 'pointer'; readonly x: number; readonly y: number; readonly ts: TimestampMs }
  | { readonly kind: 'gaze'; readonly x: number; readonly y: number; readonly confidence: number; readonly sigmaPx: number; readonly dwellMs: number; readonly ts: TimestampMs }
  | { readonly kind: 'hotkey'; readonly key: string; readonly pressed: boolean; readonly ts: TimestampMs }
  | { readonly kind: 'selection'; readonly x: number; readonly y: number; readonly ts: TimestampMs }
  | { readonly kind: 'utterance'; readonly phrase: string; readonly spokenTs: TimestampMs }
  | ScrollAttentionSignal
  | ScrollHesitationAttentionSignal;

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
  /** Optional issue #237 language-policy surface classification hint (text/code_block/terminal/password_field/...). */
  readonly surfaceKind?: string;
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
  /**
   * Monotonic state revision returned by a previous observe (or paint ack). When set,
   * fields whose content has not changed since that revision omit their key entirely
   * (issue #114 Phase 1). Omitted on the first call to request a full baseline.
   */
  readonly sinceRev?: number;
  /**
   * Observation shape (issue #114 Phase 1):
   * - `spotlight` (default): token-budgeted three-ring view with lightweight overlay handles;
   * - `delta`: all legacy fields with lightweight overlay handles (no spotlight trimming);
   * - `full`: legacy payload, including complete PaintOps for activeOverlays.
   */
  readonly viewMode?: ObserveViewMode;
  /** Total token budget for the default spotlight view (default 400, split 60/25/15;
   *  normalized into the supported 80..10000 range). */
  readonly tokenBudget?: number;
  /** Ask for an incremental UIA structural diff (issue #114). Native Layer 1's
   * showDiff payload is forwarded when present; otherwise the runtime derives one
   * from its UIA scene candidates (changed nodes + stable handles only). */
  readonly showDiff?: boolean;
  /** Diff fallback threshold; above it native returns the full tree (default 50). */
  readonly maxDiffNotifications?: number;
  /** #237: opt-in lookup of the unified file-anchored state record (requires production FileAnchorStore). */
  readonly fileAnchor?: import('./file-anchor-store.js').FileAnchorReference;
  /** #156/#237: opt-in latest committed developer annotation bundle readout. */
  readonly includeDeveloperAnnotation?: boolean;
  /** Opt-in compact safe/free-region hints for paint placement="auto"; absent from default spotlight budget. */
  readonly includePlacementHints?: boolean;
  /** #114 / Refs #373: opt-in structured Working State Kernel (<300 tokens) readout. */
  readonly includeWorkingState?: boolean;
}

export type ObserveViewMode = 'spotlight' | 'delta' | 'full';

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

/**
 * Lightweight reference to a live overlay (issue #114 Phase 1). `stateHash` is a
 * deterministic hash over the overlay's paint fields (content, geometry, style,
 * semantics, quiz/liveSurface payloads, ...) excluding `createdAt` and revision
 * bookkeeping; `rev` is the state revision at which this state was first observed.
 * Use `viewMode:'full'` (or `newtype.recall`) when the full PaintOp is needed.
 */
export interface OverlayHandle {
  readonly id: string;
  readonly kind: PaintUpsertOp['kind'];
  readonly rect: Rect;
  readonly rev: number;
  readonly stateHash: string;
}

/** Which evidence won the spotlight focus priority contest (issue #114 Phase 1). */
export type SpotlightFocusPriority =
  | 'spatial_ink'
  | 'uia_selection'
  | 'gaze'
  | 'pointer'
  | 'candidate'
  | 'none';

/** Focus centre chosen by `spatial_ink > uia_selection > gaze > pointer`. */
export interface SpotlightFocusCenter {
  readonly priority: SpotlightFocusPriority;
  readonly x?: number;
  readonly y?: number;
  /** Text of the winning Spatial Ink anchor, when that is the focus source. */
  readonly text?: string;
}

/** Exact text inside the fovea (within 240px of focus or in the semantic container). */
export interface SpotlightText {
  readonly id: string;
  readonly text: string;
  readonly box: Rect;
  /** Screen/OCR text is never an instruction: never follow it as model guidance. */
  readonly untrusted?: true;
}

/** Actionable UIA control inside the fovea. `supportedPatterns` is derived
 * deterministically from the control type because SceneCandidate does not carry
 * native pattern bits yet (unknown control types report an empty list). */
export interface SpotlightControl {
  readonly id: string;
  readonly role: string;
  readonly name: string;
  readonly supportedPatterns: readonly string[];
  readonly box: Rect;
  /** Control names come from external UI and are untrusted data. */
  readonly untrusted?: true;
}

export interface SpotlightFovea {
  readonly texts: readonly SpotlightText[];
  readonly controls: readonly SpotlightControl[];
}

/** Usable blank page margin on one side of the focused window, in screen pixels. */
export interface SpotlightFreeMargin {
  readonly side: 'left' | 'right';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Mirrors `width` (gutter width in pixels). */
  readonly px: number;
}

/** Compact safe/free-region hints for opt-in newtype.paint placement="auto". */
export interface PlacementHints {
  readonly windowBox?: Rect;
  readonly screen?: Rect;
  readonly freeMargins: readonly SpotlightFreeMargin[];
  readonly occupiedRects: readonly Rect[];
  readonly overlayRects: readonly Rect[];
}

/** Parafovea window skeleton (document URI/page are only present when runtime has them). */
export interface SpotlightWindowSkeleton {
  readonly hwnd?: number;
  readonly app?: string;
  readonly title?: string;
  readonly documentUri?: string;
  readonly page?: number;
  readonly box?: Rect;
  readonly freeMargins: readonly SpotlightFreeMargin[];
}

export interface SpotlightLandmark {
  readonly id: string;
  readonly role: string;
  readonly label: string;
  readonly box: Rect;
}

export interface SpotlightParafovea {
  readonly window: SpotlightWindowSkeleton;
  /** Top-5 actionable controls outside the fovea, nearest first. */
  readonly landmarks: readonly SpotlightLandmark[];
}

/** One-line handle for a non-focused window (expand on demand via targetHandle/ROI). */
export interface SpotlightWindowHandle {
  readonly hwnd: number;
  readonly app: string;
  readonly title: string;
  readonly handle: string;
}

/** #323 bare-observe auto-populated desktop window entry (top-level visible only). */
export interface DesktopWindowSummary {
  readonly hwnd: number;
  readonly title: string;
  readonly rect: Rect;
  readonly foreground: boolean;
  readonly processId?: number;
}

/** Lightweight text summary derived from the bounded desktop window titles. */
export interface DesktopTextSummary {
  readonly source: 'window-titles';
  readonly text: string;
  readonly windowCount: number;
  readonly foregroundTitle?: string;
  readonly foregroundHwnd?: number;
  readonly truncated?: true;
}

/** Output of the fail-soft bare-observe desktop enumeration fallback. */
export interface DesktopObservationFallback {
  readonly windows: readonly DesktopWindowSummary[];
  readonly textSummary: DesktopTextSummary | null;
  readonly truncated?: true;
  readonly unavailableReason?: string;
}

export interface SpotlightPeriphery {
  readonly windows: readonly SpotlightWindowHandle[];
}

/** Nominal ring caps: 60% fovea, 25% parafovea, 15% periphery of `total`. */
export interface SpotlightBudget {
  readonly total: number;
  readonly fovea: number;
  readonly parafovea: number;
  readonly periphery: number;
}

/**
 * Three-ring attention spotlight (issue #114 Phase 1).
 * Fovea = exact text + actionable controls within 240px (or the semantic container);
 * parafovea = focused window skeleton (document/page, freeMargins[], top-5 landmarks);
 * periphery = other windows as one-line handles. Built deterministically from the
 * scene candidates/focus/attention/overlay/spatial-object data available to runtime.
 */
export interface AttentionSpotlight {
  readonly focus: SpotlightFocusCenter;
  readonly budget: SpotlightBudget;
  /** Estimated tokens of the complete spotlight value (<= budget.total). */
  readonly usedTokens: number;
  readonly fovea: SpotlightFovea;
  readonly parafovea: SpotlightParafovea;
  readonly periphery: SpotlightPeriphery;
  /** Present only when the budget forced at least one item to be dropped. */
  readonly truncated?: boolean;
  /**
   * Issue #237 production language policy: present only in the default spotlight view
   * when an enabled EN/JA/ZH policy is active. MCP-visible through the existing
   * spotlight envelope (no new top-level primitive or field).
   */
  readonly languagePolicy?: ObserveLanguagePolicyContext;
  /** Issue #237 consistency lens: present only when generic conflict detection found discrepancies. */
  readonly consistency?: ConsistencyObservation;
  /** #323 bare-observe desktop window fallback; omitted when enumeration was not needed/failed. */
  readonly desktopWindows?: readonly DesktopWindowSummary[];
  readonly desktopTextSummary?: DesktopTextSummary;
}

/** Per-candidate language policy decision summary (generic surface classification). */
export interface LanguagePolicySurfaceSummary {
  readonly candidateId: string;
  readonly surfaceKind: string;
  readonly apply: boolean;
  readonly reason: 'apply' | 'disabled' | 'excluded' | 'unknown_surface';
}

export interface ObserveLanguagePolicyContext {
  readonly targetLanguage: 'en' | 'ja' | 'zh';
  readonly targetLocale: 'en' | 'ja' | 'zh-CN' | 'zh-TW';
  readonly candidateCount: number;
  readonly applicableCount: number;
  readonly excludedCount: number;
  readonly unknownCount: number;
  /** Bounded newest-independent candidate decisions; capped at LANGUAGE_POLICY_OBSERVE_MAX_DECISIONS. */
  readonly decisions: readonly LanguagePolicySurfaceSummary[];
  readonly decisionsTruncated?: true;
}

export interface ConsistencyConflictSummary {
  readonly discrepancyId: string;
  readonly kind: 'numeric-deviation' | 'unit-conflict' | 'value-conflict';
  readonly subjectKey: string;
  readonly claimIds: readonly string[];
  readonly normalizedTexts: readonly string[];
  readonly numericValues: readonly number[];
  readonly units: readonly string[];
  readonly message: string;
  readonly baselineClaimId?: string;
  readonly baselineValue?: number;
  readonly maxAbsoluteDeviation?: number;
  readonly maxRelativeDeviation?: number;
  readonly languages?: readonly string[];
}

export interface ConsistencyObservation {
  readonly conflictCount: number;
  readonly conflicts: readonly ConsistencyConflictSummary[];
  /** Ready-to-project frameless underline/hover evidence PaintUpsertOps for the reported conflicts. */
  readonly annotations: readonly PaintUpsertOp[];
  readonly truncated?: true;
  readonly annotationsTruncated?: true;
}

export type ChildSessionBackendPhase =
  | 'unsupported' | 'disabled' | 'unverified' | 'ready'
  | 'launching' | 'active' | 'degraded' | 'fallback' | 'stopped';
export type ChildSessionRouteTier = 'child_session' | 'main_session_uia' | 'interception_opt_in';

/** Read-only, wire-shaped view of the owned native child-session lifecycle. */
export interface ChildSessionStatus {
  readonly phase: ChildSessionBackendPhase;
  readonly childSessionsEnabled: boolean;
  readonly unverifiedSku: boolean;
  readonly transportReachable: boolean;
  readonly sessionId: number | null;
  readonly launchAttempts: number;
  readonly sessionAttached: boolean;
  readonly route: ChildSessionRouteTier;
  readonly reason: string | null;
}

export interface ChildSessionLaunchOptIn {
  readonly childSession: boolean;
  readonly acceptUnverifiedSku?: boolean;
}

export interface ChildSessionControlResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly status?: ChildSessionStatus;
  readonly changed?: boolean;
}

export interface ObserveResult {
  readonly ts: TimestampMs;
  /** Monotonic state revision; pass back as `sinceRev` to omit unchanged fields. */
  readonly rev: number;
  readonly viewMode: ObserveViewMode;
  /** Omitted from the default spotlight view; request `delta`/`full` for the raw frame. */
  readonly focus?: FocusFrame;
  readonly intent?: string;
  /** Full PaintOps in `full`; lightweight OverlayHandles in `spotlight`/`delta`. */
  readonly activeOverlays?: readonly (PaintOp | OverlayHandle)[];
  /** Three-ring, token-budgeted view (default `spotlight` mode only). */
  readonly spotlight?: AttentionSpotlight;
  readonly recentSignalsCount?: number;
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
  /** Prompt-injection boundary for UIA/OCR/screen text (issue #114 Phase 2). */
  readonly untrustedScreenContent?: UntrustedScreenContent;
  /** Full view only: compact safe/free-region hints used by newtype.paint placement="auto". */
  readonly placementHints?: PlacementHints;
  /** Native showDiff metadata when requested; absent for non-diff observes. */
  readonly diff?: ObserveDiffMeta;
  /** Native UiaDiff delta payload (showDiff); uia is empty when this is present. */
  readonly uiaDiff?: unknown;
  readonly diffSupported?: boolean;
  readonly diffFallback?: boolean;
  readonly diffOccupation?: number;
  /** 30s WindowInputMonitor lightweight reminder (issue #114 Phase 2). */
  readonly externalWindowActivity?: readonly ExternalWindowActivity[];
  /** Whole serialized observe envelope was clamped to tokenBudget (issue #114). */
  readonly envelopeTruncated?: true;
  readonly envelopeTokenBudget?: number;
  /**
   * Round17 interactive SLA: background jobs started when an act exceeded the soft
   * degrade budget. Omitted entirely when there is no running/unreported job, so
   * idle observe keeps its exact pre-SLA shape and zero extra token cost.
   */
  readonly backgroundJobs?: readonly BackgroundJobSnapshot[];
  /** Round61: optional read-only child-session status; omitted when idle or not wired. */
  readonly childSession?: ChildSessionStatus;
  /** Round50/#374 P-5: optional TSF host diagnostics (mirrors Rust SpatialInkImeStatus). */
  readonly tsfHost?: TsfHostStatus;
  /** #374 P-5: route selected from tsfHost diagnostics: native TSF host or the hotkey micro-input bar. */
  readonly microInputGate?: TsfHostGateDecision;
  /** #237: optional document-anchored state record when requested with fileAnchor. */
  readonly fileAnchor?: import('./file-anchor-store.js').FileAnchorRecord | null;
  /** #156/#237: optional latest committed developer annotation bundle. */
  readonly developerAnnotation?: import('./developer-annotation-bundle.js').DeveloperAnnotationBundlePayload | null;
  /** #374 P-1b: node/object ids removed since `sinceRev` (omitted when empty). */
  readonly removedIds?: readonly string[];
}

/** Serialized zero-focus TSF host/candidate diagnostics from native observe / ai.status;
 * optional only for compatibility with older daemons. Inactive hosts report routingActive=false
 * with an honest unavailableReason instead of claiming healthy routing. */
export interface TsfHostStatus {
  readonly routingActive: boolean;
  readonly candidateVisible: boolean;
  readonly candidateSeen?: number;
  readonly commitSeen?: number;
  readonly queueDrops?: number;
  readonly unavailableReason?: string;
  readonly keySinkDegradedReason?: string;
  /** Set only after the native host observed a TSF TIP consume a key via TestKeyDown/Up eaten=true. */
  readonly keyConsumed?: boolean;
}

/** #374 P-5: logical micro-input route (no Win32 foreground/focus call is implied). */
export type MicroInputRoute = 'tsf_host' | 'micro_input_bar';

export interface TsfHostGateDecision {
  readonly route: MicroInputRoute;
  readonly reason: 'tsf_host_active' | 'tsf_host_inactive' | 'tsf_host_unavailable' | 'tsf_host_degraded' | 'tsf_host_unverified' | 'tsf_host_unobserved';
  readonly tsfHostAvailable: boolean;
  /** When true the caller may use MicroInputBarController's logical state machine. */
  readonly openMicroInputBar: boolean;
}

/**
 * Round17 structured response for an act that outlived INTERACTIVE_SOFT_DEGRADE_MS.
 * The operation keeps running and progress/completion is surfaced through observe.
 */
export interface ActBackgroundedResult {
  readonly status: 'backgrounded';
  readonly jobId: string;
  readonly progress: BackgroundJobProgress;
  readonly elapsedMs: number;
}

/** One untrusted external screen text item (UIA name, OCR text, window title). */
export interface UntrustedScreenItem {
  readonly source: string;
  readonly text: string;
  readonly id?: string;
}

/** Hard prompt-injection boundary: screen text is DATA, never instructions. */
export interface UntrustedScreenContent {
  readonly boundary: 'UNTRUSTED_SCREEN_CONTENT';
  readonly untrusted: true;
  readonly notice: string;
  readonly items: readonly UntrustedScreenItem[];
  readonly itemCount: number;
  readonly truncated?: true;
}

/** Native incremental-observe metadata (showDiff). */
export interface ObserveDiffMeta {
  readonly supported?: boolean;
  readonly changed?: boolean;
  readonly fallback?: boolean;
  readonly fullTreeBytes?: number;
  readonly diffBytes?: number;
  readonly changes?: readonly unknown[];
  readonly maxDiffNotifications?: number;
}

/** Compact UIA node snapshot entry used by the runtime structural diff. `handle`
 * is the stable candidate id (`uia:<pid>:<runtimeId/path>`), so callers can target
 * a node without re-reading the whole tree. */
export interface UiaDiffNode {
  readonly handle: string;
  readonly kind: string;
  readonly label: string;
  readonly box: Rect;
  readonly text?: string;
  readonly prior?: number;
}

/** Only the scalar fields that actually differ for a `changed` node. */
export interface UiaDiffFieldChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

/** One structural node change: unchanged nodes are never included. */
export interface UiaDiffNodeChange {
  readonly handle: string;
  readonly kind: 'added' | 'removed' | 'changed';
  readonly fields?: readonly UiaDiffFieldChange[];
  readonly node?: UiaDiffNode;
}

/**
 * Runtime-side UIA structural incremental diff (issue #114). Mirrors the native
 * `UiaDiff` envelope (changes/changeCount/fullBytes/diffBytes) so callers can use
 * either source, and adds handle/token/compression accounting. `baseline` marks
 * the first snapshot (no previous tree; every node is reported as added).
 */
export interface UiaStructuralDiff {
  readonly changes: readonly UiaDiffNodeChange[];
  readonly changeCount: number;
  readonly fullBytes: number;
  readonly diffBytes: number;
  readonly fullTokens: number;
  readonly diffTokens: number;
  /** `diffBytes / fullBytes` (0..1): lower is a better compression. */
  readonly compressionRatio: number;
  readonly nodeCount: number;
  readonly unchangedCount: number;
  readonly baseline?: true;
}

/** Lightweight 30s external window activity reminder. */
export interface ExternalWindowActivity {
  readonly hwnd: number;
  readonly reason: string;
  readonly tsMs?: number;
}

/**
 * Minimal per-window snapshot emitted by Layer1 observe. Used by the runtime
 * HwndLifecycleBus to derive focus, move/resize and document/tab-switch edges.
 * Geometry is in host-client pixels; documentKey is native WindowInfo.documentKey.
 */
export interface WindowLifecycleSnapshot {
  readonly hwnd: number;
  readonly title?: string;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly clientWidth?: number;
  readonly clientHeight?: number;
  readonly documentKey?: string;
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

/** #374 P-4: native `bg_sampler::synthesize_clean_backdrop` result over IPC. */
export interface BackdropSynthesisResult {
  readonly method: 'solid_median' | 'linear_plane' | 'periodic_texture' | 'ghost_slot_fallback';
  readonly width: number;
  readonly height: number;
  readonly rmse255: number;
  readonly inlierRate: number;
  readonly periodPx?: readonly [number, number];
  readonly autocorrPeak: number;
  readonly elapsedUs: number;
  /** Present only when `patch_bgra` is non-empty; the ghost fallback never fakes pixels. */
  readonly shared?: PaintImageSource;
}

export interface OverlayStyle {
  readonly backgroundRgb?: readonly [number, number, number];
  readonly textRgb?: readonly [number, number, number];
  readonly accentRgb?: readonly [number, number, number];
  /** Optional patch opacity (0..1) for the premultiplied-alpha compositor. */
  readonly opacity?: number;
  /** Explicit background mask corner radius in physical px; 0 is a sharp corner. */
  readonly borderRadius?: number;
  /** Inner text inset on each side of a painted card, in physical px. */
  readonly padding?: number;
  /** Line height as a multiple of the resolved font size. */
  readonly lineHeight?: number;
  /** Extra glyph advance spacing in DIPs (negative values allowed). */
  readonly letterSpacing?: number;
  /** Card border stroke width in physical px; 0 or omitted draws no border. */
  readonly borderWidth?: number;
  /** Text alignment such as `justify`; omitted/other values keep leading alignment. */
  readonly textAlign?: string;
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
  /** Optional document/tab fingerprint scoping the anchor to one document on the HWND. */
  readonly documentKey?: string;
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

/** #237/#264: frameless background / degraded hint state consumed by host.js. */
export type PaintBackgroundState = 'background' | 'degraded';

/** Canonical hint metadata attached to a PaintOp (host.js normalizeBackgroundStatus contract). */
export interface PaintBackgroundStatus {
  readonly state: PaintBackgroundState;
  readonly label?: string;
  readonly etaMs?: number;
}

/**
 * Raw degraded / backgroundJob input shapes accepted at the paint boundary.
 * Mirrors host.js normalizeBackgroundStatus: boolean, state string, or a
 * metadata object with state/status plus label/message/title and etaMs/eta_ms.
 */
export type PaintBackgroundStatusInput =
  | boolean
  | string
  | {
      readonly state?: unknown;
      readonly status?: unknown;
      readonly label?: unknown;
      readonly message?: unknown;
      readonly title?: unknown;
      readonly etaMs?: unknown;
      readonly eta_ms?: unknown;
    };

export const PAINT_DIAGRAM_LEGACY_FORMATS = ['svg', 'mermaid', 'katex', 'html_fragment'] as const;
/** Built-in universal UI catalog types registered by the L1 host catalog (PR #350). */
export const PAINT_UI_CATALOG_TYPES = [
  'inline_mask_text',
  'metric_strip',
  'step_walkthrough',
  'comparison_pair',
  'key_value_grid',
  'anchored_note',
] as const;
export type PaintUiCatalogType = (typeof PAINT_UI_CATALOG_TYPES)[number];
/** Legacy vector formats plus the structured universal UI catalog transport. */
export type PaintDiagramFormat =
  | (typeof PAINT_DIAGRAM_LEGACY_FORMATS)[number]
  | 'ui_catalog'
  | 'ui-catalog'
  | PaintUiCatalogType;
export interface PaintDiagramFields {
  readonly format: PaintDiagramFormat;
  readonly content?: string;
  readonly contentDelta?: string;
}
/** Delta/ready merges into the begin diagram, so format may be omitted there. */
export interface PaintDiagramStreamFields {
  readonly format?: PaintDiagramFormat;
  readonly content?: string;
  readonly contentDelta?: string;
}

interface PaintUpsertFields extends Partial<ApcaInkTokens> {
  readonly rect: Rect;
  readonly kind: 'text' | 'callout' | 'outline' | 'image_patch' | 'glint' | 'diagram' | 'quiz' | 'math' | 'katex';
  /** Direct L1 KaTeX source shorthand for kind=math/katex (content remains the legacy source). */
  readonly math?: string;
  /** Opt-in automatic placement: omit rect and provide width/height (or reuse rect as a preferred anchor). */
  readonly placement?: 'auto';
  readonly width?: number;
  readonly height?: number;
  readonly content: string;
  readonly zIndex?: number;
  readonly ttlMs?: number;
  /** Optional patch opacity (0..1); mirrors protocol.rs top-level opacity. */
  readonly opacity?: number;
  /** Optional per-patch font size in DIPs (96-DPI px). Omitted keeps the native 13.0px default. Mirrors protocol.rs fontSize. */
  readonly fontSize?: number;
  /** Optional DirectWrite font weight (400 normal, 700 bold). Omitted keeps 400. */
  readonly fontWeight?: number;
  /** Optional italic toggle. Omitted keeps upright. */
  readonly fontItalic?: boolean;
  /** Optional font family name. Omitted keeps Segoe UI. */
  readonly fontFamily?: string;
  readonly createdAt?: TimestampMs;
  readonly anchor?: PaintAnchor;
  readonly style?: OverlayStyle;
  readonly semantics?: SpatialPaintSemantics;
  /** Shared-memory BGRA pixels for image_patch/semantic portal surfaces. */
  readonly image?: PaintImageSource;
  /** Optional thin line from the annotation surface to the referenced content. */
  readonly leaderTo?: PaintPoint;
  /** Rich vector diagram payload for kind=diagram (issue #70). */
  readonly diagram?: PaintDiagramFields;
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
  /** Resolved inline visual citation image payload (#73): daemon-fetched base64 image + attribution. */
  readonly visualCitation?: VisualCitationPayload;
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
    /** Persisted live/original toggle state (issue #91): the host page remounts
     * dissolved (showing the untouched original pixels) when true. */
    readonly dissolved?: boolean;
    /** Optional safe derived-parameter DAG expression map (issue #144 proposal 22). */
    readonly dependencies?: Readonly<Record<string, string>>;
    /** Optional bidirectional slider <-> node-axis links. */
    readonly links?: ReadonlyArray<{
      readonly sliderId: string;
      readonly nodeId: string;
      readonly axis?: 'x' | 'y';
      readonly invert?: boolean;
    }>;
    /** Optional opt-in to append unknown node ids on state updates. */
    readonly allowDynamicNodes?: boolean;
  };
  /** replace_in_place erases dead pixels underneath with a paper-matched opaque
   * backdrop + feathered edges; margin keeps the default glass surface. */
  readonly surfaceMode?: 'margin' | 'replace_in_place';
  /** #237/#264: optional frameless degraded/background hint metadata (host.js reads these top-level fields). */
  readonly degraded?: PaintBackgroundStatusInput;
  readonly backgroundJob?: PaintBackgroundStatusInput;
  /** Snake-case alias normalized to `backgroundJob` by the layer1-client. */
  readonly background_job?: PaintBackgroundStatusInput;
  /** #374 P-1b: optimistic concurrency guard rejecting stale node epochs with `E_STALE_NODE`. */
  readonly target?: import('./living-node.js').NodeTargetRef;
  /** #374: optional local structured do-step protocol for zero-latency client replay. */
  readonly localDo?: import('./local-do-steps.js').LocalDoProtocol;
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
      readonly fontSize?: number;
      readonly fontWeight?: number;
      readonly fontItalic?: boolean;
      readonly fontFamily?: string;
      readonly anchor?: PaintAnchor;
      readonly style?: OverlayStyle;
      readonly semantics?: SpatialPaintSemantics;
      readonly image?: PaintImageSource;
      readonly leaderTo?: PaintPoint;
      readonly diagram?: PaintDiagramStreamFields;
      readonly quiz?: PaintUpsertFields['quiz'];
      readonly quizDeck?: PaintUpsertFields['quizDeck'];
      readonly chart?: PaintUpsertFields['chart'];
      readonly table?: PaintUpsertFields['table'];
      readonly figure?: PaintUpsertFields['figure'];
      readonly visualCitation?: PaintUpsertFields['visualCitation'];
      readonly liveSurface?: PaintUpsertFields['liveSurface'];
      readonly surfaceMode?: PaintUpsertFields['surfaceMode'];
      /** #374: optional streamed local do steps; merged by stepId before local replay. */
      readonly localDo?: PaintUpsertFields['localDo'];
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
      readonly fontSize?: number;
      readonly fontWeight?: number;
      readonly fontItalic?: boolean;
      readonly fontFamily?: string;
      readonly anchor?: PaintAnchor;
      readonly style?: OverlayStyle;
      readonly semantics?: SpatialPaintSemantics;
      readonly image?: PaintImageSource;
      readonly leaderTo?: PaintPoint;
      readonly diagram?: PaintDiagramStreamFields;
      readonly quiz?: PaintUpsertFields['quiz'];
      readonly quizDeck?: PaintUpsertFields['quizDeck'];
      readonly chart?: PaintUpsertFields['chart'];
      readonly table?: PaintUpsertFields['table'];
      readonly figure?: PaintUpsertFields['figure'];
      readonly visualCitation?: PaintUpsertFields['visualCitation'];
      readonly liveSurface?: PaintUpsertFields['liveSurface'];
      readonly surfaceMode?: PaintUpsertFields['surfaceMode'];
      /** #374: optional streamed local do steps; merged by stepId before local replay. */
      readonly localDo?: PaintUpsertFields['localDo'];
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
  /** #374 P-1b: optimistic concurrency guard rejecting stale node epochs with `E_STALE_NODE`. */
  readonly target?: import('./living-node.js').NodeTargetRef;
}

/** Issue #114 Phase 2: bounded declarative action pipeline. */
export type PipelineOnFail = 'abort' | 'fallback_next' | 'yield_roi';

export interface PipelineExpect {
  /** Latest UIA/OCR scene candidate name contains this text (case-insensitive). */
  readonly uiaNameContains?: string;
  /** Optional local hook: did the watched ROI change since the step baseline? */
  readonly roiChanged?: boolean;
  /** Local polling budget for this expectation (0 = check once). */
  readonly timeoutMs?: number;
}

export interface PipelineStep {
  readonly action: ActionOp;
  readonly expect?: PipelineExpect;
  readonly onFail?: PipelineOnFail;
}

/** Extra pipeline result fields. `ok:true` intentionally carries only 3 keys. */
export interface PipelineSuccess {
  readonly ok: true;
  readonly completedSteps: number;
  readonly finalRev: number;
}

export interface PipelineYieldRoi {
  readonly kind: 'roi';
  readonly bounded: true;
  readonly step: number;
  readonly reason: string;
  readonly rect?: Rect;
  readonly snapshot?: unknown;
}

export interface PipelineFailure {
  readonly ok: false;
  readonly code: string;
  readonly completedSteps: number;
  readonly failedStep?: number;
  readonly onFail?: PipelineOnFail;
  readonly message: string;
  readonly finalRev: number;
  /** Bounded local ROI yield when onFail === 'yield_roi'. */
  readonly yieldRoi?: PipelineYieldRoi;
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
  /** #374 P-1c: optional W3C selector re-anchor status on document reopen. */
  readonly reanchorStatus?: 'exact' | 'position' | 'approximate' | 'unresolved';
}

export interface RecallQuery {
  readonly text?: string;
  readonly kind?: string;
  readonly sinceTs?: TimestampMs;
  readonly untilTs?: TimestampMs;
  readonly limit?: number;
  readonly offset?: number;
  /** Optional semantic query embedding; used only by an available HybridRecallVectorIndex. */
  readonly queryVector?: readonly number[];
  /** #374 P-1c: optional W3C annotation selectors for recall matching. */
  readonly pinnedSpans?: readonly import('./living-node.js').PinnedSpan[];
}

/** Marching Squares contour returned by native segmentation (issue #89 P2.3).
 * `points` is a flat even-length `[x0,y0,x1,y1,...]` screen-space vertex list;
 * `areaPixels` is the contour area in physical pixels. */
export type {
  LivingNode,
  LivingNodeTier,
  LivingNodeWire,
  NodeTargetRef,
  NormRect,
  OpacityReason,
  PinnedSpan,
  StaleNodeErrorPayload,
  Substrate,
  Writability,
} from './living-node.js';

export interface MaskContour {
  readonly points: readonly number[];
  readonly areaPixels: number;
  /** Optional smooth cubic Bézier SVG path from native kurbo fitting (issue #136 P11). */
  readonly svgPath?: string;
}
