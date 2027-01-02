export * from './types.js';
export * from './attention.js';
/** #323 shared One Euro Filter helper for EyeTrax gaze debounce and Spatial Ink smoothing (1D/2D + stroke). */
export * from './one-euro-filter.js';
export * from './hwnd-lifecycle-bus.js';
/** #323 bare-observe desktop window/UIA-text fallback probe and bounded builders. */
export * from './desktop-window-probe.js';
export * from './overlay.js';
export * from './executor.js';
export * from './ledger.js';
/** #342 Scenario E: additive hybrid memory retrieval (FTS5 lexical + optional sqlite-vec RRF, pure-FTS5 fallback). */
export * from './hybrid-recall.js';
export * from './bridge.js';
export * from './native-layer1.js';
export * from './layer1-mcp.js';
export * from './settings.js';
export * from './settings-http.js';
export * from './eyetrax-calibration.js';

export * from './spatial.js';
export * from './spatial-layerfs.js';
export * from './spatial-patch.js';
export * from './shared-memory.js';

export * from './trace.js';
export * from './sla-budget.js';

/**
 * Round73: production-wired. NewtypeRuntime constructs and owns a
 * SemanticPipeBuffer, clears/evicts it with runtime/window lifecycle, projects
 * payloads through `newtype.paint`, and validates §6 table_edit callbacks.
 */
export * from './semantic-pipe.js';
/**
 * Production-wired (issue #237): NewtypeRuntime owns `transformSessions`
 * (TransformSessionRegistry) with hwnd eviction and reset disposal. The global
 * EN/JA/ZH language policy is applied automatically on the production paint
 * locale-metadata path and reflected in the default observe spotlight;
 * policy-created sessions remain policy-gated with code/terminal/password/math
 * exclusions.
 */
export * from './transform-interlayer.js';
/**
 * #323 Scenario B/C: content-addressed transform_cache (LRU/TTL) with real
 * hit/miss/latency stats, plus the provider-backed EN/JA translation pipeline.
 */
export * from './transform-cache.js';
export * from './transform-translation.js';
/** #342: durable SQLite transform_cache backend (LRU/TTL/invalidate/close) for Scenario B/C fast path. */
export * from './transform-cache-sqlite.js';
/** #342: lazy local CTranslate2 NMT worker client + transform_cache adapter (deterministic mock fallback). */
export * from './nmt-worker-client.js';
/**
 * Production-wired (issue #237): the default-on ConsistencyLens runs in the
 * production observe validation path and surfaces generic conflicts plus
 * ready-to-paint annotations through the existing spotlight envelope.
 */
export * from './consistency-lens.js';
/**
 * Production-wired (issue #237): default-safe EN/JA/ZH global language policy
 * with explicit code / terminal / password / editable-input / math exclusions.
 * Natural-language prompts compile deterministically in bridge.ts.
 */
export * from './language-policy.js';
/**
 * Issue #73/#237: offline inline visual explanation / web image citation
 * daemon-bridge validation + normalization contract.
 */
export * from './visual-citation-bridge.js';
/**
 * #323 Scenario G: non-destructive desktop wallpaper inpainting worker pipeline
 * (IDesktopWallpaper adapter, safe backup/restore transactions, configured worker
 * backends, and runtime.act integration via action kind wallpaper.inpaint).
 */
export * from './wallpaper-inpaint-worker.js';
/**
 * #342 Scenario G follow-up: IDesktopWallpaper locator with registry/
 * TranscodedWallpaper fallback, deterministic local inpaint worker skeleton
 * (mock fallback when local weights are absent), and stop/restore session.
 */
export * from './scenario-g-wallpaper-worker.js';
/**
 * #342 universal OS-layer perception / non-destructive inpainting model
 * manifest contract and SHA-256 verification loader (ONNX / DirectML, CPU
 * fallback; MobileSAM + inpainting_lama; Apache-2.0).
 */
export * from './os-perception-model-manifest.js';
export * from './os-perception-model-loader.js';
/**
 * #237: APCA optical blend policy and host ink/scrim token derivation.
 * RgbTuple is intentionally not re-exported here because native-layer1 already
 * exposes the identical readonly-tuple alias (via layer1-client).
 */
export {
  APCA_VERSION, APCA_BODY_TEXT_TARGET_LC, APCA_LARGE_TEXT_TARGET_LC,
  DEFAULT_SCRIM_MAX_ALPHA, SRGB_LINEAR_THRESHOLD, HOST_POLARITY_THRESHOLD,
  HIGH_SATURATION_THRESHOLD, OPTICAL_BLEND_MODES,
  isValidSrgbRgb, srgbChannelToLinear, relativeLuminance, polarityForSrgb,
  rgbSaturation, apcaSrgbY, apcaContrastFromLuminance, apcaContrast,
  blendSrgb, tryAdaptiveScrimAlpha, adaptiveScrimAlpha, scrimPlanForInk,
  suggestInkRgb, suggestInkAndScrim, chooseOpticalBlendMode,
  mapApcaInkTokens, selectOpticalBlendPolicy,
} from './optical-blend-policy.js';
export type {
  OpticalBlendMode, HostPolarity, ScrimPlan, OpticalBlendInput, ScrimReason,
  OpticalBlendPolicy, ApcaInkTokens,
} from './optical-blend-policy.js';
/** #374: pure white/#0a0a0a spatial-ink contrast policy with clear luminance switch. */
export * from './spatial-ink-style.js';
/**
 * #237/#248: production-wired file/document-anchored persistence store + canonical keys
 * (startLayer1McpRuntime default, InframeRuntime.fileAnchorStore, local inframe.act fileAnchor.*, observe.fileAnchor).
 */
export * from './file-anchor-store.js';
/**
 * #243/#156: production-wired developer annotation builder/validator (InframeRuntime.developerAnnotationBuilder; local inframe.act developerAnnotation.*; Enter commit -> uiEvents/ledger).
 */
export * from './developer-annotation-bundle.js';
/**
 * #237: EyeTrax gaze sidecar lifecycle and bounded stdout line scanning.
 */
export * from './gaze-sidecar.js';
/**
 * #237: blank-desktop ambient typing launcher state machine and generic intent trigger.
 */
export * from './ambient-desktop-launcher.js';
/**
 * #268/#237: pure ambient typing control-plane NDJSON wire contract (requests + parsers).
 */
export * from './ambient-typing-wire.js';
/** #114 / Refs #373: strong-typed windowThousandths coordinate schemas and normalization helpers. */
export * from './window-thousandths.js';
/** #114 / Refs #373: <300-token structured Working State Kernel. */
export * from './working-state-kernel.js';
/** #374 P-1a: LivingNode 7-field contract, Client Area [0,1] rounding, and E_STALE_NODE types. */
export * from './living-node.js';
/** #374 follow-up: T0 TileField background classification -> node.peel textureTile derivation. */
export * from './tile-field-stats.js';
/** #374: pure-TS local circle-to-object hit-test over observe boxes with pixel-region fallback. */
export * from './circle-hit-test.js';
/** #374: paint-local structured do-step protocol, validator, and deterministic replay. */
export * from './local-do-steps.js';
/** #374: pure-TS adaptive typesetting solver with binary font search and protected anchors. */
export * from './adaptive-typesetting.js';
/** #374: OKLab/OKLCH perceptual contrast matching for solid, gradient, and texture backgrounds. */
export * from './perceptual-contrast.js';
/** #374: connect adaptive typesetting + perceptual contrast to live overlay replacement. */
export * from './live-overlay-typeset.js';
/** #374: l1-host inline_mask_text autoFit paint-op adaptation (same solver). */
export * from './inline-mask-text-typeset.js';
/** #374 macro adapter 1: generic Web MV3 capture / injection / structure extraction protocol, bridge and manifest validation. */
export * from './web-mv3/index.js';
/** #374 P-5: push-to-talk voice, gaze confidence gate, TSF/IME micro-input bar, async pixel->chart plan. */
export * from './multimodal-gates.js';
/** #374: source-neutral document vector-stream contract and PDF source vector adapter. */
export * from './document-vector-stream.js';
export * from './pdf-vector-adapter.js';
/** #374 follow-up: lightweight layer1.documentVectors RPC client bridge feeding PdfVectorStreamAdapter. */
export * from './document-vectors-client.js';
