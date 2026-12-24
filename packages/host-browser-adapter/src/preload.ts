/**
 * Chromium / Electron preload entry wiring for the browser host adapter.
 *
 * This module is intentionally side-effect free at import time: it only
 * declares functions/types and a `WeakMap` used to make installation
 * idempotent. Nothing touches `window`, `document`, `contextBridge` or any
 * other global until `installInframePreload(bridge, globals?)` /
 * `createPreloadRuntime(globals, bridge)` is called explicitly.
 *
 * `createPreloadRuntime(globals, bridge)` builds a deterministic runtime over
 * the supplied browser globals (in a preload: `window`, passed by the caller):
 * - a `DomObserverDriver` over a `BrowserDomObserverAdapter` feeds the
 *   `BrowserDomTextSurface` (rollback-tracked snapshot) and the
 *   `BrowserDomSceneProvider` (`source: 'dom_a11y'`), with refs reported as
 *   non-intersecting excluded from scene extraction;
 * - a `ShadowOverlayRenderer` over a `BrowserShadowOverlayAdapter` renders
 *   zero-reflow overlay frames inside a closed shadow root;
 * - `applyTextReplace` exposes the generation-guarded, rollback-tracked
 *   `createDomTextReplaceAction` behind a narrow, validated request/result type.
 *
 * `installInframePreload(bridge, globals?)` is idempotent per bridge object: it
 * publishes a minimal plain-data API (no raw Node/Electron objects) through
 * `bridge.contextBridge.exposeInMainWorld` only when the caller explicitly
 * supplied a `contextBridge`.
 */
import type { Ref, SceneGraphSnapshot, SceneQueryContext, WriteDepth } from '@inframe/core-types';
import { BrowserDomTextSurface, type DomSnapshot } from './index.js';
import { BrowserDomSceneProvider } from './scene-provider.js';
import { createDomTextReplaceAction } from './reversible.js';
import {
  BrowserDomObserverAdapter,
  DomObserverDriver,
  type BrowserIntersectionObserverCtor,
  type BrowserMutationObserverCtor,
  type BrowserObserverDocumentLike,
} from './dom-observers.js';
import {
  BrowserShadowOverlayAdapter,
  ShadowOverlayRenderer,
  type BrowserOverlayDocumentLike,
  type OverlayFrame,
} from './shadow-overlay.js';

// ------------------------------------------------------------------ errors

export type PreloadErrorCode =
  | 'PRELOAD_INVALID_BRIDGE'
  | 'PRELOAD_INVALID_GLOBALS'
  | 'PRELOAD_NOT_STARTED'
  | 'PRELOAD_INVALID_STATE'
  | 'PRELOAD_INVALID_REQUEST'
  | 'PRELOAD_DESTROYED'
  | 'PRELOAD_EXPOSE_FAILED';

export class PreloadError extends Error {
  readonly code: PreloadErrorCode;

  constructor(code: PreloadErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`);
    this.name = 'PreloadError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

// ------------------------------------------------------------------ bridge / globals types

/** Minimal Electron-style context bridge; only `exposeInMainWorld` is ever used. */
export type InframeContextBridgeLike = {
  exposeInMainWorld(key: string, api: Readonly<Record<string, unknown>>): void;
};

export type InframePreloadBridge = {
  /** When omitted, nothing is published to the page world. */
  readonly contextBridge?: InframeContextBridgeLike;
  /** Key used with `contextBridge.exposeInMainWorld`. Default `'inframe'`. */
  readonly exposeKey?: string;
  /** Optional sink for adapter/callback failures (only receives plain `Error` objects). */
  readonly onError?: (error: Error) => void;
};

export type PreloadDocumentLike = BrowserObserverDocumentLike & BrowserOverlayDocumentLike;

export type PreloadGlobals = {
  readonly document: PreloadDocumentLike;
  readonly MutationObserver?: BrowserMutationObserverCtor;
  readonly IntersectionObserver?: BrowserIntersectionObserverCtor;
  readonly innerWidth?: number;
  readonly innerHeight?: number;
};

const EXPOSE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type NormalizedBridge = {
  readonly contextBridge: InframeContextBridgeLike | null;
  readonly exposeKey: string;
  readonly onError: ((error: Error) => void) | null;
};

function validateBridge(bridge: unknown): NormalizedBridge {
  if (!isRecord(bridge)) {
    throw new PreloadError('PRELOAD_INVALID_BRIDGE', 'bridge must be an object (pass {} to run without exposing an API)');
  }
  let contextBridge: InframeContextBridgeLike | null = null;
  const rawBridge = bridge.contextBridge;
  if (rawBridge !== undefined && rawBridge !== null) {
    if (!isRecord(rawBridge) || typeof rawBridge.exposeInMainWorld !== 'function') {
      throw new PreloadError('PRELOAD_INVALID_BRIDGE', 'bridge.contextBridge must provide exposeInMainWorld(key, api)');
    }
    const expose = rawBridge.exposeInMainWorld.bind(rawBridge);
    contextBridge = {
      exposeInMainWorld: (key: string, api: Readonly<Record<string, unknown>>) => {
        expose(key, api);
      },
    };
  }
  const exposeKey = bridge.exposeKey === undefined ? 'inframe' : bridge.exposeKey;
  if (typeof exposeKey !== 'string' || !EXPOSE_KEY_PATTERN.test(exposeKey)) {
    throw new PreloadError('PRELOAD_INVALID_BRIDGE', 'bridge.exposeKey must match [A-Za-z_][A-Za-z0-9_]{0,63}');
  }
  const onError = bridge.onError;
  if (onError !== undefined && typeof onError !== 'function') {
    throw new PreloadError('PRELOAD_INVALID_BRIDGE', 'bridge.onError must be a function when provided');
  }
  return { contextBridge, exposeKey, onError: onError === undefined ? null : (onError as (error: Error) => void) };
}

function isPreloadGlobals(value: unknown): value is PreloadGlobals {
  if (!isRecord(value)) return false;
  const doc = value.document;
  if (!isRecord(doc)) return false;
  if (typeof doc.querySelectorAll !== 'function' || typeof doc.createElement !== 'function') return false;
  const mountPoint = doc.body ?? doc.documentElement;
  return isRecord(mountPoint) && typeof mountPoint.appendChild === 'function';
}

function assertPreloadGlobals(globals: unknown): asserts globals is PreloadGlobals {
  if (!isPreloadGlobals(globals)) {
    throw new PreloadError(
      'PRELOAD_INVALID_GLOBALS',
      'globals must provide document.querySelectorAll(), document.createElement() and a body/documentElement mount point',
    );
  }
}

// ------------------------------------------------------------------ request / result types

export type PreloadTextReplaceRequest = {
  readonly sessionId: string;
  readonly ref: Ref;
  readonly text: string;
  readonly actionId?: string;
  readonly depth?: WriteDepth;
  readonly anchorFingerprint?: string;
  readonly description?: string;
  readonly fitBox?: boolean;
};

export type PreloadTextReplaceResult = {
  readonly actionId: string;
  readonly ref: Ref;
  readonly generation: number;
  readonly changed: boolean;
  readonly depthUsed: number;
};

export type PreloadStatus = 'idle' | 'running' | 'paused' | 'stopped' | 'destroyed';

const MAX_TEXT_REPLACE_LENGTH = 10_000;
const MAX_REQUEST_ID_LENGTH = 200;
const MAX_REF_LENGTH = 512;

function parseTextReplaceRequest(value: unknown): PreloadTextReplaceRequest {
  if (!isRecord(value)) {
    throw new PreloadError('PRELOAD_INVALID_REQUEST', 'text replace request must be an object');
  }
  const sessionId = value.sessionId;
  if (!isNonEmptyString(sessionId) || sessionId.length > MAX_REQUEST_ID_LENGTH) {
    throw new PreloadError('PRELOAD_INVALID_REQUEST', `sessionId must be a non-empty string of at most ${MAX_REQUEST_ID_LENGTH} characters`);
  }
  const ref = value.ref;
  if (!isNonEmptyString(ref) || ref.length > MAX_REF_LENGTH) {
    throw new PreloadError('PRELOAD_INVALID_REQUEST', `ref must be a non-empty string of at most ${MAX_REF_LENGTH} characters`);
  }
  const text = value.text;
  if (typeof text !== 'string' || text.length > MAX_TEXT_REPLACE_LENGTH) {
    throw new PreloadError('PRELOAD_INVALID_REQUEST', `text must be a string of at most ${MAX_TEXT_REPLACE_LENGTH} characters`);
  }
  const request: {
    sessionId: string;
    ref: Ref;
    text: string;
    actionId?: string;
    depth?: WriteDepth;
    anchorFingerprint?: string;
    description?: string;
    fitBox?: boolean;
  } = { sessionId, ref, text };

  const actionId = value.actionId;
  if (actionId !== undefined) {
    if (!isNonEmptyString(actionId) || actionId.length > MAX_REQUEST_ID_LENGTH) {
      throw new PreloadError('PRELOAD_INVALID_REQUEST', 'actionId must be a non-empty string when provided');
    }
    request.actionId = actionId;
  }
  const depth = value.depth;
  if (depth !== undefined) {
    if (depth !== 1 && depth !== 2 && depth !== 3 && depth !== 4) {
      throw new PreloadError('PRELOAD_INVALID_REQUEST', 'depth must be one of 1, 2, 3 or 4');
    }
    request.depth = depth;
  }
  const fitBox = value.fitBox;
  if (fitBox !== undefined) {
    if (typeof fitBox !== 'boolean') throw new PreloadError('PRELOAD_INVALID_REQUEST', 'fitBox must be a boolean when provided');
    request.fitBox = fitBox;
  }
  const anchorFingerprint = value.anchorFingerprint;
  if (anchorFingerprint !== undefined) {
    if (typeof anchorFingerprint !== 'string') throw new PreloadError('PRELOAD_INVALID_REQUEST', 'anchorFingerprint must be a string when provided');
    request.anchorFingerprint = anchorFingerprint;
  }
  const description = value.description;
  if (description !== undefined) {
    if (typeof description !== 'string') throw new PreloadError('PRELOAD_INVALID_REQUEST', 'description must be a string when provided');
    request.description = description;
  }
  return request;
}

// ------------------------------------------------------------------ runtime

export interface InframePreloadRuntime {
  readonly destroyed: boolean;
  /** Starts observation; returns the initial snapshot. Idempotent while running. */
  start(): DomSnapshot;
  /** Disconnects observers, destroys the overlay and resets the surface. Idempotent. */
  stop(): void;
  pause(): boolean;
  resume(): boolean;
  /** Applies the coalesced mutation batch immediately. */
  flush(): boolean;
  getStatus(): PreloadStatus;
  getSnapshot(): DomSnapshot | null;
  getSceneProvider(): BrowserDomSceneProvider;
  showOverlay(frame: OverlayFrame): void;
  clearOverlays(): number;
  applyTextReplace(request: PreloadTextReplaceRequest): Promise<PreloadTextReplaceResult>;
  /** Tears the runtime down permanently; later calls fail with `PRELOAD_DESTROYED`. */
  destroy(): void;
}

/**
 * Builds a preload runtime from explicit browser globals and a bridge object.
 * No module state is touched; `destroy()` releases every observer and overlay
 * node created by the runtime.
 */
export function createPreloadRuntime(globals: PreloadGlobals, bridge: InframePreloadBridge = {}): InframePreloadRuntime {
  assertPreloadGlobals(globals);
  const normalizedBridge = validateBridge(bridge);

  const observerAdapter = new BrowserDomObserverAdapter(globals);
  const overlayRenderer = new ShadowOverlayRenderer<object>(new BrowserShadowOverlayAdapter({ document: globals.document }));

  let driver: DomObserverDriver | null = null;
  let surface: BrowserDomTextSurface | null = null;
  let status: PreloadStatus = 'idle';
  let destroyed = false;

  const report = (error: unknown): void => {
    const err = error instanceof Error ? error : new Error(String(error));
    if (!normalizedBridge.onError) return;
    try {
      normalizedBridge.onError(err);
    } catch {
      // A failing error sink must never break the runtime.
    }
  };

  const activeSnapshot = (): DomSnapshot | null => {
    if (destroyed || (status !== 'running' && status !== 'paused') || !surface) return null;
    const snapshot = surface.currentSnapshot;
    const hidden = driver ? driver.hiddenRefs : null;
    if (!hidden || hidden.size === 0) return snapshot;
    return { ...snapshot, blocks: snapshot.blocks.filter((block) => !hidden.has(block.ref)) };
  };

  const sceneProvider = new BrowserDomSceneProvider({ getSnapshot: () => activeSnapshot() });

  const createDriver = (): DomObserverDriver =>
    new DomObserverDriver({
      port: observerAdapter,
      onDelta: (delta) => {
        if (!surface) return;
        try {
          surface.applyDelta(delta);
        } catch (err) {
          report(err);
        }
      },
      onError: (error) => {
        report(error);
      },
    });

  const teardownActive = (): void => {
    const activeDriver = driver;
    driver = null;
    if (activeDriver) {
      try {
        activeDriver.stop();
      } catch (err) {
        report(err);
      }
    }
    surface = null;
    try {
      overlayRenderer.destroy();
    } catch (err) {
      report(err);
    }
  };

  const start = (): DomSnapshot => {
    if (destroyed) throw new PreloadError('PRELOAD_DESTROYED', 'preload runtime has been destroyed');
    if (status === 'running' && driver) {
      const snapshot = driver.snapshot;
      if (snapshot) return snapshot;
    }
    if (status === 'paused' && driver) {
      const resumed = resume();
      const snapshot = driver.snapshot;
      if (!resumed || !snapshot) throw new PreloadError('PRELOAD_INVALID_STATE', 'runtime is paused and could not resume');
      return snapshot;
    }
    const nextDriver = createDriver();
    const initial = nextDriver.start();
    teardownActive();
    driver = nextDriver;
    surface = new BrowserDomTextSurface(initial);
    status = 'running';
    return driver.snapshot ?? initial;
  };

  const stop = (): void => {
    if (destroyed) return;
    teardownActive();
    status = 'stopped';
  };

  const pause = (): boolean => {
    if (destroyed || status !== 'running' || !driver) return false;
    driver.pause();
    status = 'paused';
    return true;
  };

  const resume = (): boolean => {
    if (destroyed || status !== 'paused' || !driver) return false;
    if (!driver.resume()) return false;
    status = 'running';
    return true;
  };

  const flush = (): boolean => {
    if (destroyed || status !== 'running' || !driver) return false;
    return driver.flush();
  };

  const showOverlay = (frame: OverlayFrame): void => {
    if (destroyed) throw new PreloadError('PRELOAD_DESTROYED', 'preload runtime has been destroyed');
    if (status !== 'running' && status !== 'paused') {
      throw new PreloadError('PRELOAD_NOT_STARTED', 'runtime must be started before rendering overlay frames');
    }
    overlayRenderer.render(frame);
  };

  const clearOverlays = (): number => {
    if (destroyed) return 0;
    return overlayRenderer.rollbackAll();
  };

  const applyTextReplace = async (request: PreloadTextReplaceRequest): Promise<PreloadTextReplaceResult> => {
    if (destroyed) throw new PreloadError('PRELOAD_DESTROYED', 'preload runtime has been destroyed');
    if (status !== 'running' || !surface) {
      throw new PreloadError('PRELOAD_NOT_STARTED', 'runtime must be started before replacing text');
    }
    const parsed = parseTextReplaceRequest(request);
    const currentSurface = surface;
    const action = createDomTextReplaceAction(currentSurface, parsed.ref, parsed.text, {
      sessionId: parsed.sessionId,
      ...(parsed.actionId === undefined ? {} : { actionId: parsed.actionId }),
      ...(parsed.depth === undefined ? {} : { depth: parsed.depth }),
      ...(parsed.fitBox === undefined ? {} : { fitBox: parsed.fitBox }),
      ...(parsed.anchorFingerprint === undefined ? {} : { anchorFingerprint: parsed.anchorFingerprint }),
      ...(parsed.description === undefined ? {} : { description: parsed.description }),
    });
    await action.prepare();
    let payload: Record<string, unknown>;
    try {
      payload = await action.commit();
    } catch (err) {
      try {
        await action.rollback();
      } catch {
        // Cleanup is best effort; the original commit failure is rethrown.
      }
      throw err;
    }
    return {
      actionId: action.metadata.actionId,
      ref: parsed.ref,
      generation: typeof payload.generation === 'number' ? payload.generation : currentSurface.generation,
      changed: payload.changed === true,
      depthUsed: typeof payload.depthUsed === 'number' ? payload.depthUsed : (parsed.depth ?? 3),
    };
  };

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    try {
      teardownActive();
    } finally {
      driver = null;
      surface = null;
      status = 'destroyed';
    }
  };

  return {
    get destroyed() {
      return destroyed;
    },
    start,
    stop,
    pause,
    resume,
    flush,
    getStatus: () => status,
    getSnapshot: () => activeSnapshot(),
    getSceneProvider: () => sceneProvider,
    showOverlay,
    clearOverlays,
    applyTextReplace,
    destroy,
  };
}

// ------------------------------------------------------------------ exposed contextBridge API

export type InframeExposedStartResult = {
  readonly surfaceId: string;
  readonly url: string;
  readonly title: string;
  readonly generation: number;
  readonly blockCount: number;
};

/** Narrow, plain-data API published through `contextBridge.exposeInMainWorld`. */
export type InframeExposedApi = {
  readonly version: 1;
  start(): InframeExposedStartResult;
  stop(): void;
  status(): PreloadStatus;
  getScene(ctx: SceneQueryContext): Promise<SceneGraphSnapshot>;
  replaceText(request: PreloadTextReplaceRequest): Promise<PreloadTextReplaceResult>;
};

function summarizeSnapshot(snapshot: DomSnapshot): InframeExposedStartResult {
  return {
    surfaceId: snapshot.surfaceId,
    url: snapshot.url,
    title: snapshot.title,
    generation: snapshot.generation,
    blockCount: snapshot.blocks.length,
  };
}

function createExposedApi(runtime: InframePreloadRuntime): InframeExposedApi {
  return Object.freeze({
    version: 1 as const,
    start: (): InframeExposedStartResult => summarizeSnapshot(runtime.start()),
    stop: (): void => {
      runtime.stop();
    },
    status: (): PreloadStatus => runtime.getStatus(),
    getScene: (ctx: SceneQueryContext): Promise<SceneGraphSnapshot> => runtime.getSceneProvider().extractCandidates(ctx),
    replaceText: (request: PreloadTextReplaceRequest): Promise<PreloadTextReplaceResult> => runtime.applyTextReplace(request),
  });
}

// ------------------------------------------------------------------ idempotent installation

/** Runtimes installed per bridge object, so repeated `installInframePreload` calls are idempotent. */
const installedRuntimes = new WeakMap<object, InframePreloadRuntime>();

/**
 * Installs the preload runtime for `bridge`. The first call creates the
 * runtime and (only when `bridge.contextBridge` was explicitly provided)
 * publishes the narrow API once under `bridge.exposeKey ?? 'inframe'`. Later
 * calls with the same live bridge return the same runtime without re-exposing.
 * Passing invalid bridge/globals fails closed with a typed `PreloadError`.
 */
export function installInframePreload(bridge: InframePreloadBridge, globals?: PreloadGlobals): InframePreloadRuntime {
  const normalized = validateBridge(bridge);
  const key: object = bridge;
  const existing = installedRuntimes.get(key);
  if (existing && !existing.destroyed) return existing;

  let resolved: PreloadGlobals;
  if (globals === undefined) {
    const globalCandidate: unknown = globalThis;
    if (!isPreloadGlobals(globalCandidate)) {
      throw new PreloadError(
        'PRELOAD_INVALID_GLOBALS',
        'no browser globals were supplied and globalThis does not look like a browser window (missing document)',
      );
    }
    resolved = globalCandidate;
  } else {
    assertPreloadGlobals(globals);
    resolved = globals;
  }

  const runtime = createPreloadRuntime(resolved, bridge);
  if (normalized.contextBridge) {
    try {
      normalized.contextBridge.exposeInMainWorld(normalized.exposeKey, createExposedApi(runtime));
    } catch (err) {
      runtime.destroy();
      throw new PreloadError('PRELOAD_EXPOSE_FAILED', `contextBridge.exposeInMainWorld failed: ${errorMessage(err)}`, err);
    }
  }
  installedRuntimes.set(key, runtime);
  return runtime;
}
