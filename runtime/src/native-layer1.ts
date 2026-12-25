import { connect as connectNet } from 'node:net';
import type { Duplex } from 'node:stream';
import type { InframeRuntime, RuntimeActionDriver } from './bridge.js';
import type { ActionOp, InputNackEvent, MaskContour, PaintOp, Rect, ReversibleAction, SceneCandidate } from './types.js';
import { ExternalGazeStreamAdapter } from './attention.js';
import { mask8BoundsFromSharedPayload, mask8RleFromSharedPayload, openValidatedWindowsSharedMemory } from './shared-memory.js';

export const LAYER1_PIPE_NAME = '\\\\.\\pipe\\inframe-layer1-v2';

export interface NativeCaptureFrameMeta {
  readonly frameSeq: number;
  readonly timestampQpcUs: number;
  readonly width: number;
  readonly height: number;
  readonly dirtyRects: readonly Rect[];
}

export interface NativeOcrWord {
  readonly text: string;
  readonly rect: Rect;
}

export interface NativeUiaNode {
  readonly name: string;
  readonly automationId: string;
  readonly className: string;
  readonly controlType: string;
  readonly processId: number;
  readonly nativeWindowHandle?: number;
  readonly runtimeId?: readonly number[];
  readonly rect: Rect;
  readonly enabled: boolean;
  readonly offscreen: boolean;
  readonly children: readonly NativeUiaNode[];
}

export interface NativeHotkeyEvent {
  readonly key: string;
  readonly pressed: boolean;
  readonly tsMs: number;
}

export interface NativeVisualSampleRequest {
  readonly rect: Rect;
  readonly marginPx?: number;
}

export interface NativeObserveRequest {
  readonly includeUia?: boolean;
  readonly includeOcr?: boolean;
  readonly includeCaptureMeta?: boolean;
  readonly uiaDepth?: number;
  readonly maxUiaNodes?: number;
  readonly visualSamples?: readonly NativeVisualSampleRequest[];
  readonly roi?: Rect;
  readonly waitEventsMs?: number;
  /** Issue #114 Phase 2: incremental UIA diff request. */
  readonly showDiff?: boolean;
  readonly maxDiffNotifications?: number;
}

/** Single-flight result of native `layer1.inputGap` quiet-window check. */
export interface NativeInputGapResult {
  readonly status: 'READY' | 'USER_ACTIVE' | 'TIMEOUT' | string;
  readonly ready: boolean;
  readonly quietForMs: number;
  readonly maxWaitMs: number;
  readonly waitedMs: number;
  readonly sequence: number;
  readonly lastInputAgeMs: number;
}

export interface NativeGazeSample {
  readonly tsMs: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly confidence: number;
  readonly sigmaPx: number;
  /** Uncalibrated eye-feature coordinates used only for guided affine calibration. */
  readonly rawEyeXNorm?: number;
  readonly rawEyeYNorm?: number;
}

export interface NativeAsrWordEvent {
  readonly text: string;
  readonly kind?: 'deictic' | 'transcript' | string;
  readonly startMs: number;
  readonly endMs: number;
  readonly isFinal: boolean;
  readonly emittedTsMs?: number;
  /** Signed local decode overhead; negative means streaming emission led nominal word end. */
  readonly endToEmitMs?: number;
  readonly vadEndToEmitMs?: number;
}

export interface NativeAiStatus {
  readonly onnxLoaded: boolean;
  readonly asrEnabled: boolean;
  readonly asrRunning: boolean;
  readonly visionEnabled: boolean;
  readonly bufferedAsrEvents: number;
  readonly lastAsrTsMs?: number;
  readonly lastOnnxError?: string;
  readonly lastAsrError?: string;
  readonly lastVisionError?: string;
}

export interface NativeGazeCalibration {
  readonly a: number;
  readonly b: number;
  readonly tx: number;
  readonly c: number;
  readonly d: number;
  readonly ty: number;
}

export interface NativeGazeCalibrationPoint {
  readonly eyeXNorm: number;
  readonly eyeYNorm: number;
  readonly screenXNorm: number;
  readonly screenYNorm: number;
}

export interface NativeSegmentationMaskRle {
  readonly width: number;
  readonly height: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly threshold: number;
  readonly predictedIou: number;
  readonly counts: readonly number[];
  readonly foregroundPixels: number;
}

/**
 * `layer1.ai.segment` result (issue #89 P2.3): the legacy mask plus the validated
 * Marching Squares halo contours. `contours` is optional on the RPC contract so
 * mask-only providers and older fakes remain assignable; callers default to [].
 */
export interface NativeTightBbox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface NativeSegmentPointResult extends NativeSegmentationMaskRle {
  readonly contours?: readonly MaskContour[];
  readonly tightBbox?: NativeTightBbox;
}

/** `layer1.ai.segmentShared` result: zero-copy mask descriptor + vector halo contours. */
export interface NativeSegmentPointSharedResult {
  readonly shared: NativeSharedMemoryDescriptor;
  readonly predictedIou: number;
  readonly foregroundPixels: number;
  readonly bounds?: Rect;
  readonly contours?: readonly MaskContour[];
  readonly tightBbox?: NativeTightBbox;
}

/**
 * Issue #149 low-resolution contour-only result (`contoursOnly: true`): screen-space
 * contours with svgPath + conservative screen bounds, with no full-resolution mask.
 * `layer1.ai.segment` and `layer1.ai.segmentShared` both return this shape in that mode.
 */
export interface NativeLowResSegmentResult {
  readonly contours?: readonly MaskContour[];
  readonly tightBbox?: NativeTightBbox;
  readonly bounds?: Rect;
  readonly predictedIou: number;
  readonly foregroundPixels: number;
  readonly threshold: number;
  readonly lowResWidth: number;
  readonly lowResHeight: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly originX: number;
  readonly originY: number;
}

export interface NativeDesktopElement {
  readonly label: string;
  readonly score: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeVisualSample {
  readonly rect: Rect;
  readonly marginPx: number;
  readonly backgroundRgb: readonly [number, number, number];
  readonly marginRgb: readonly [number, number, number];
  readonly contrast: number;
  readonly marginWhitespaceRatio: number;
}

export interface NativeSharedMemoryDescriptor {
  readonly name: string;
  readonly sizeBytes: number;
  readonly headerBytes: number;
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly format: string;
  readonly frameSeq: number;
}

export interface NativePointerSample {
  readonly x: number;
  readonly y: number;
  readonly tsMs: number;
  readonly leftDown?: boolean;
}

export interface NativeTextSelectionInfo {
  readonly text: string;
  /** Screen-space `[x, y, w, h]` per UIA text range (issue #75 upgrade B). */
  readonly rects?: ReadonlyArray<readonly [number, number, number, number]>;
  readonly tsMs: number;
}

export interface NativeObserveResult {
  readonly tsMs: number;
  readonly capture?: NativeCaptureFrameMeta;
  readonly ocrWords: readonly NativeOcrWord[];
  readonly uia: readonly NativeUiaNode[];
  readonly hotkeyEvents: readonly NativeHotkeyEvent[];
  readonly visualSamples?: readonly NativeVisualSample[];
  /** Legacy daemon gaze queue — always empty since issue #65 moved gaze to the EyeTrax sidecar. */
  readonly gazeSamples?: readonly NativeGazeSample[];
  readonly asrWordEvents: readonly NativeAsrWordEvent[];
  readonly inputNacks?: readonly InputNackEvent[];
  readonly uiEvents?: readonly import('./types.js').UiEvent[];
  readonly aiStatus?: NativeAiStatus;
  readonly foregroundWindow?: NativeWindowInfo;
  readonly pointer?: NativePointerSample;
  readonly textSelection?: NativeTextSelectionInfo;
  /** showDiff metadata from native sense (issue #114 Phase 2). */
  readonly diff?: import('./types.js').ObserveDiffMeta;
  readonly uiaDiff?: unknown;
  readonly diffSupported?: boolean;
  readonly diffFallback?: boolean;
  readonly diffOccupation?: unknown;
  /** 30s WindowInputMonitor reminder. */
  readonly externalWindowActivity?: readonly import('./types.js').ExternalWindowActivity[];
}

export interface NativeWindowInfo {
  readonly hwnd: number;
  readonly title: string;
  readonly className: string;
  readonly processId: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly clientWidth?: number;
  readonly clientHeight?: number;
  readonly documentUri?: string;
  readonly documentHash?: string;
  readonly scrollXRatio?: number;
  readonly scrollYRatio?: number;
  readonly scrollXViewPercent?: number;
  readonly scrollYViewPercent?: number;
}

export interface DocumentTextResult {
  readonly path: string;
  readonly pageCount: number;
  readonly pages: readonly number[];
  readonly text: string;
  readonly textLayerEmpty: boolean;
}

export interface Layer1Rpc {
  documentText?(params: { path?: string; uri?: string; pages?: number[] }): Promise<DocumentTextResult>;
  observe(req?: NativeObserveRequest): Promise<NativeObserveResult>;
  windowInfo(hwnd: number): Promise<NativeWindowInfo>;
  paint(op: PaintOp): Promise<void>;
  prepareAction(action: ActionOp): Promise<string>;
  previewAction(token: string): Promise<void>;
  commitAction(token: string): Promise<void>;
  rollbackAction(token: string): Promise<void>;
  /** Monotonic physical-input sequence; optional for older fakes/daemons. */
  inputSequence?(): Promise<{ readonly sequence: number }>;
  inputGap?(params?: { quietForMs?: number; maxWaitMs?: number }): Promise<NativeInputGapResult>;
  aiStatus(): Promise<NativeAiStatus>;
  segmentPoint(x: number, y: number, threshold?: number, roi?: Rect): Promise<NativeSegmentPointResult>;
  segmentPointShared(x: number, y: number, threshold?: number, roi?: Rect): Promise<NativeSegmentPointSharedResult>;
  segmentPointLowRes?(x: number, y: number, threshold?: number, roi?: Rect): Promise<NativeLowResSegmentResult>;
  segmentPointSharedLowRes?(x: number, y: number, threshold?: number, roi?: Rect): Promise<NativeLowResSegmentResult>;
  captureRoi(roi: Rect): Promise<NativeSharedMemoryDescriptor>;
  detectElements(roi?: Rect): Promise<readonly NativeDesktopElement[]>;
  shutdown(): Promise<void>;
  close(): void;
}


// Pipe client implementation lives in layer1-client.ts (issue #62 god-file split);
// re-exported so existing `./native-layer1.js` import sites keep working.
export * from './layer1-client.js';
