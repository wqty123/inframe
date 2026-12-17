import { connect as connectNet } from 'node:net';
import type { Duplex } from 'node:stream';
import type { InframeRuntime, RuntimeActionDriver } from './bridge.js';
import type { ActionOp, InputNackEvent, PaintOp, Rect, ReversibleAction, SceneCandidate } from './types.js';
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
  readonly gazeEnabled: boolean;
  readonly gazeRunning: boolean;
  readonly asrEnabled: boolean;
  readonly asrRunning: boolean;
  readonly visionEnabled: boolean;
  readonly cameraIndex: number;
  readonly bufferedGazeSamples: number;
  readonly bufferedAsrEvents: number;
  readonly lastGazeTsMs?: number;
  readonly lastAsrTsMs?: number;
  readonly lastOnnxError?: string;
  readonly lastGazeError?: string;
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
  readonly tsMs: number;
}

export interface NativeObserveResult {
  readonly tsMs: number;
  readonly capture?: NativeCaptureFrameMeta;
  readonly ocrWords: readonly NativeOcrWord[];
  readonly uia: readonly NativeUiaNode[];
  readonly hotkeyEvents: readonly NativeHotkeyEvent[];
  readonly visualSamples?: readonly NativeVisualSample[];
  readonly gazeSamples: readonly NativeGazeSample[];
  readonly asrWordEvents: readonly NativeAsrWordEvent[];
  readonly inputNacks?: readonly InputNackEvent[];
  readonly aiStatus?: NativeAiStatus;
  readonly foregroundWindow?: NativeWindowInfo;
  readonly pointer?: NativePointerSample;
  readonly textSelection?: NativeTextSelectionInfo;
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

export interface Layer1Rpc {
  observe(req?: NativeObserveRequest): Promise<NativeObserveResult>;
  windowInfo(hwnd: number): Promise<NativeWindowInfo>;
  paint(op: PaintOp): Promise<void>;
  prepareAction(action: ActionOp): Promise<string>;
  previewAction(token: string): Promise<void>;
  commitAction(token: string): Promise<void>;
  rollbackAction(token: string): Promise<void>;
  aiStatus(): Promise<NativeAiStatus>;
  getGazeCalibration(): Promise<NativeGazeCalibration>;
  calibrateGaze(request: {
    readonly points?: readonly NativeGazeCalibrationPoint[];
    readonly calibration?: NativeGazeCalibration;
  }): Promise<NativeGazeCalibration>;
  captureGazeCalibrationPoint?(request: {
    readonly screenXNorm: number;
    readonly screenYNorm: number;
    readonly maxAgeMs?: number;
  }): Promise<{
    readonly point: NativeGazeCalibrationPoint;
    readonly sampleTsMs: number;
    readonly confidence: number;
  }>;
  segmentPoint(x: number, y: number, threshold?: number, roi?: Rect): Promise<NativeSegmentationMaskRle>;
  segmentPointShared(x: number, y: number, threshold?: number, roi?: Rect): Promise<{
    readonly shared: NativeSharedMemoryDescriptor;
    readonly predictedIou: number;
    readonly foregroundPixels: number;
    readonly bounds?: Rect;
  }>;
  captureRoi(roi: Rect): Promise<NativeSharedMemoryDescriptor>;
  detectElements(roi?: Rect): Promise<readonly NativeDesktopElement[]>;
  shutdown(): Promise<void>;
  close(): void;
}


// Pipe client implementation lives in layer1-client.ts (issue #62 god-file split);
// re-exported so existing `./native-layer1.js` import sites keep working.
export * from './layer1-client.js';
