import { randomUUID } from 'node:crypto';
import { createServer, type Server as NodeHttpServer } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { McpServer, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import type { ReversibleAction } from './types.js';
import { ExecutorError } from './executor.js';
import {
  InframeRuntime,
  isStrictIPv4LoopbackHost,
  isStrictLoopbackHost,
  isAllowedLoopbackOrigin,
} from './bridge.js';
import type {
  ActionOp,
  ObserveRequest,
  PaintImageSource,
  Rect,
  ObserveResult,
  PaintOp,
  RecallQuery,
} from './types.js';

export const UNIVERSAL_MCP_TOOL_NAMES = [
  'inframe.observe',
  'inframe.paint',
  'inframe.act',
  'inframe.recall',
] as const;

/** Per-runtime FIFO paint dispatch queue (issue #115). Streamable HTTP creates a fresh
 * McpServer per request, so the queue must outlive one registerInframeMcpTools call. */
const paintDispatchChains = new WeakMap<InframeRuntime, Promise<void>>();

/** Validates a dotted-quad IPv4 loopback `host[:port]` authority without DNS or userinfo parsing. */
export function isStrictIPv4LoopbackAuthority(authority: string): boolean {
  const value = authority.trim();
  if (!value || /[\s@\\[\]%]/.test(value)) return false;
  const match = /^([^:]+)(?::(\d{1,5}))?$/.exec(value);
  if (!match) return false;
  const [, host, portText] = match;
  if (!host || !isStrictIPv4LoopbackHost(host)) return false;
  if (portText !== undefined) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return false;
  }
  return true;
}

/**
 * Origin validation for the Streamable HTTP bridge. Unlike the generic loopback
 * helper above, this intentionally accepts only literal dotted-quad IPv4 loopback
 * authorities; `localhost`, IPv6, userinfo, and DNS names are rejected.
 */
export function isAllowedStrictIPv4LoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser stdio/CLI clients omit Origin
  const match = /^https?:\/\/([^/?#]+)/i.exec(originHeader.trim());
  if (!match?.[1]) return false;
  return isStrictIPv4LoopbackAuthority(match[1]);
}

/** JSON-shaped driver used by MCP clients, which cannot pass function closures over the wire. */
export interface RuntimeActionDriver {
  prepare(op: ActionOp): Promise<unknown> | unknown;
  preview?(op: ActionOp, state: unknown): Promise<void> | void;
  commit(op: ActionOp, state: unknown): Promise<void> | void;
  rollback(op: ActionOp, state: unknown): Promise<void> | void;
}

export function createDriverBackedAction(op: ActionOp, driver: RuntimeActionDriver): ReversibleAction {
  let state: unknown;
  return {
    op,
    prepare: async () => {
      state = await driver.prepare(op);
    },
    ...(driver.preview
      ? {
          preview: async () => {
            await driver.preview!(op, state);
          },
        }
      : {}),
    commit: async () => {
      await driver.commit(op, state);
    },
    rollback: async () => {
      await driver.rollback(op, state);
    },
  };
}

export class UnsupportedRuntimeActionDriver implements RuntimeActionDriver {
  prepare(op: ActionOp): never {
    throw new Error(`No RuntimeActionDriver is configured for action kind "${op.kind}"`);
  }
  commit(): void {}
  rollback(): void {}
}

/**
 * Permission/life-cycle gate for local `spatial.*` micro-ops, which mutate the runtime
 * directly and therefore bypass ReversibleExecutor. They must still obey the same
 * invariants as `inframe.act`: the runtime has to be ACTIVE (STOPPED/STARTING/PAUSED/
 * STOPPING are rejected) and `read_only` denies every write — including side effects
 * such as `captureRoi` — before any state is touched.
 */
export function assertSpatialActionPermitted(runtime: InframeRuntime, op: ActionOp): void {
  const state = runtime.getState();
  if (state !== 'ACTIVE') {
    throw new Error(`InframeRuntime is not ACTIVE (current state: ${state})`);
  }
  if (runtime.executor.getPermissionMode() === 'read_only') {
    throw new ExecutorError('PERMISSION_DENIED', `Write actions are blocked in read_only mode (${op.kind})`);
  }
}

const pointSchema = z.object({ x: z.number(), y: z.number() }).strict();
const rectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
}).strict();

const sceneCandidateSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  label: z.string(),
  box: rectSchema,
  text: z.string().optional(),
  prior: z.number().optional(),
}).strict();

const fixationSchema = z.object({
  cx: z.number(),
  cy: z.number(),
  startTs: z.number(),
  endTs: z.number(),
  durationMs: z.number(),
  confidence: z.number(),
}).strict();

const deicticRefSchema = z.object({
  phrase: z.string(),
  spokenTs: z.number(),
  targetPoint: pointSchema,
  fixation: fixationSchema.optional(),
}).strict();

const observeInputSchema = z.object({
  intent: z.string().min(1).optional(),
  spokenTs: z.number().nonnegative().optional(),
  candidates: z.array(sceneCandidateSchema).max(512).optional(),
  includeRecentMs: z.number().positive().optional(),
  waitForVoiceMs: z.number().positive().max(30_000).optional(),
  waitForUiEventMs: z.number().positive().max(30_000).optional(),
  sinceTs: z.number().nonnegative().optional(),
  includeOverlays: z.boolean().optional(),
  includeWorkspaces: z.boolean().optional(),
  includeSpatialObjects: z.boolean().optional(),
  // Issue #114 Phase 1: revision cursor, view shaping and spotlight token budget.
  sinceRev: z.number().int().nonnegative().optional(),
  viewMode: z.enum(['spotlight', 'delta', 'full']).optional(),
  tokenBudget: z.number().int().positive().max(10_000).optional(),
}).strict();

const observeOutputSchema = z.object({
  ts: z.number(),
  rev: z.number().int().nonnegative(),
  viewMode: z.enum(['spotlight', 'delta', 'full']),
  focus: z.object({
    ts: z.number(),
    pointer: pointSchema.nullable(),
    selection: pointSchema.nullable(),
    gaze: z.object({
      x: z.number(),
      y: z.number(),
      confidence: z.number(),
      sigmaPx: z.number(),
      dwellMs: z.number(),
    }).strict().nullable(),
    resolvedCandidate: sceneCandidateSchema.nullable(),
    deicticRefs: z.array(deicticRefSchema),
  }).strict().optional(),
  intent: z.string().optional(),
  // OverlayHandles (spotlight/delta) or full PaintOps (full): both are validated
  // structurally by the runtime and kept as unknown here to avoid duplicating the
  // large paint discriminated union in the output schema.
  activeOverlays: z.array(z.unknown()).optional(),
  spotlight: z.unknown().optional(),
  recentSignalsCount: z.number().optional(),
  inputNacks: z.array(z.object({
    seq: z.number(),
    tsMs: z.number(),
    kind: z.string(),
    reason: z.string(),
  }).strict()).optional(),
  voiceEvents: z.array(z.object({
    text: z.string(),
    kind: z.string(),
    startMs: z.number(),
    endMs: z.number(),
    isFinal: z.boolean(),
    emittedTsMs: z.number().optional(),
    endToEmitMs: z.number().optional(),
    vadEndToEmitMs: z.number().optional(),
  }).strict()).optional(),
  latestUtterance: z.object({
    text: z.string(),
    kind: z.string(),
    startMs: z.number(),
    endMs: z.number(),
    isFinal: z.boolean(),
    emittedTsMs: z.number().optional(),
    endToEmitMs: z.number().optional(),
    vadEndToEmitMs: z.number().optional(),
  }).strict().optional(),
  uiEvents: z.array(z.object({
    cardId: z.string(),
    // Rich host interactions (issue #102/#117): quiz_submit, chip_expand, dismiss,
    // spatialInkPrompt, liveSurface.state / liveSurface.dissolved, table_edit,
    // chart_interact, ... are all free-form action strings on the wire (see
    // UiEvent.action in types.ts: explicit union | string).
    action: z.string(),
    selectedIds: z.array(z.string()).optional(),
    latencyMs: z.number().optional(),
    data: z.unknown().optional(),
    event: z.string().optional(),
    id: z.string().optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    nodes: z.array(z.unknown()).optional(),
    dissolved: z.boolean().optional(),
    tsMs: z.number(),
  }).strict()).optional(),
  spatialObjects: z.array(z.unknown()).optional(),
  visualSamples: z.array(z.unknown()).optional(),
  spatialWorkspaces: z.array(z.unknown()).optional(),
  gazePronouns: z.array(z.unknown()).optional(),
  cognitiveBlockage: z.unknown().optional(),
  latencyTraces: z.array(z.unknown()).optional(),
  speculativeContext: z.unknown().optional(),
}).strict();

const rgbSchema = z.tuple([z.number().int().min(0).max(255), z.number().int().min(0).max(255), z.number().int().min(0).max(255)]);
const overlayStyleSchema = z.object({
  backgroundRgb: rgbSchema.optional(),
  textRgb: rgbSchema.optional(),
  accentRgb: rgbSchema.optional(),
  opacity: z.number().min(0).max(1).optional(),
}).strict();

const paintAnchorSchema = z.object({
  hwnd: z.number().int().positive(),
  rect: rectSchema,
  coordinateSpace: z.enum(['clientPixels', 'clientNormalized']).optional(),
  scrollXRatio: z.number().min(0).max(1).optional(),
  scrollYRatio: z.number().min(0).max(1).optional(),
  hostKey: z.string().min(1).optional(),
  documentHash: z.string().min(1).optional(),
}).strict();

const paintPointSchema = z.object({
  x: z.number(),
  y: z.number(),
}).strict();

const paintImageSourceSchema = z.object({
  name: z.string().min(1),
  sizeBytes: z.number().positive(),
  headerBytes: z.number().positive(),
  width: z.number().positive(),
  height: z.number().positive(),
  originX: z.number(),
  originY: z.number(),
  format: z.literal('bgra8'),
  frameSeq: z.number().nonnegative(),
}).strict();

const paintSemanticsSchema = z.object({
  role: z.enum(['annotation', 'portal', 'live_surface', 'hint']),
  sourceHostKey: z.string().min(1).optional(),
  targetHostKey: z.string().min(1).optional(),
  sourceObjectId: z.string().min(1).optional(),
  sourceRect: rectSchema.optional(),
  interaction: z.enum(['drag', 'slider', 'reorder', 'inspect']).optional(),
  parameters: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).optional(),
}).strict();

const paintKindSchema = z.enum(['text', 'callout', 'outline', 'image_patch', 'glint', 'diagram', 'quiz']);

/** Rich streaming diagram payload (issue #70): vector formats render through the L1
 * WebView2 composition layer — never rasterized OCR guesses. */
const paintDiagramSchema = z.object({
  format: z.enum(['svg', 'mermaid', 'katex', 'html_fragment']),
  content: z.string().optional(),
  contentDelta: z.string().optional(),
}).strict();

/** Interactive quiz payload (issue #70): user answers flow back through uiEvents. */
const paintQuizSchema = z.object({
  question: z.string(),
  options: z.array(z.object({
    id: z.string().min(1),
    label: z.string(),
  }).strict()).min(2),
  multiSelect: z.boolean().optional(),
  instantFeedback: z.boolean().optional(),
  correctIds: z.array(z.string()).optional(),
  hint: z.string().optional(),
  explanation: z.string().optional(),
}).strict();

// Issue #91 Live Surface payload: parametric curve + sliders / draggable nodes,
// recomputed locally by the L1 host. Mirrors types.ts PaintUpsertFields['liveSurface']
// and protocol.rs LiveSurfacePayload (camelCase).
const paintLiveSurfaceSchema = z.object({
  sliders: z.array(z.object({
    id: z.string().min(1),
    label: z.string().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    value: z.number().optional(),
  }).strict()).optional(),
  expression: z.string().optional(),
  xRange: z.tuple([z.number(), z.number()]).optional(),
  nodes: z.array(z.object({
    id: z.string().min(1),
    x: z.number(),
    y: z.number(),
    label: z.string().optional(),
  }).strict()).optional(),
  // Persisted live/original toggle state (issue #91).
  dissolved: z.boolean().optional(),
}).strict();

const paintSurfaceModeSchema = z.enum(['margin', 'replace_in_place']);

// Issue #73 rich L1 components: rendered by the WebView2 host page, types documented
// in native/win-layer1/src/protocol.rs (QuizDeckPayload/ChartPayload/TablePayload/FigurePayload).
const paintChartSchema = z.object({
  chartType: z.enum(['bar', 'line']),
  series: z.array(z.object({ label: z.string(), values: z.array(z.number()) }).strict()),
  xLabel: z.string().optional(),
  yLabel: z.string().optional(),
  xCategories: z.array(z.string()).optional(),
  sourceLabel: z.string().optional(),
}).strict();

const paintTableSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string())),
  sortable: z.boolean().optional(),
  editable: z.boolean().optional(),
}).strict();

const paintFigureSchema = z.object({
  format: z.string().min(1),
  content: z.string(),
  caption: z.string().optional(),
  opticalBlend: z.boolean().optional(),
}).strict();

const paintQuizDeckSchema = z.object({
  questions: z.array(z.object({
    question: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string() }).strict()),
    multiSelect: z.boolean().optional(),
    instantFeedback: z.boolean().optional(),
    correctIds: z.array(z.string()).optional(),
    hint: z.string().optional(),
    explanation: z.string().optional(),
  }).strict()),
  currentIndex: z.number().int().min(0).optional(),
}).strict();

const upsertPaintOpSchema = z.object({
  op: z.literal('upsert'),
  id: z.string().min(1),
  rect: rectSchema,
  kind: paintKindSchema,
  content: z.string(),
  zIndex: z.number().optional(),
  ttlMs: z.number().positive().optional(),
  opacity: z.number().min(0).max(1).optional(),
  createdAt: z.number().optional(),
  anchor: paintAnchorSchema.optional(),
  style: overlayStyleSchema.optional(),
  semantics: paintSemanticsSchema.optional(),
  image: paintImageSourceSchema.optional(),
  diagram: paintDiagramSchema.optional(),
  quiz: paintQuizSchema.optional(),
  chart: paintChartSchema.optional(),
  table: paintTableSchema.optional(),
  figure: paintFigureSchema.optional(),
  quizDeck: paintQuizDeckSchema.optional(),
  liveSurface: paintLiveSurfaceSchema.optional(),
  surfaceMode: paintSurfaceModeSchema.optional(),
  leaderTo: paintPointSchema.optional(),
}).strict();

const streamPaintMutationShape = {
  rect: rectSchema.optional(),
  kind: paintKindSchema.optional(),
  content: z.string().optional(),
  contentDelta: z.string().optional(),
  zIndex: z.number().optional(),
  ttlMs: z.number().positive().optional(),
  opacity: z.number().min(0).max(1).optional(),
  anchor: paintAnchorSchema.optional(),
  style: overlayStyleSchema.optional(),
  semantics: paintSemanticsSchema.optional(),
  image: paintImageSourceSchema.optional(),
  leaderTo: paintPointSchema.optional(),
  diagram: paintDiagramSchema.optional(),
  quiz: paintQuizSchema.optional(),
  chart: paintChartSchema.optional(),
  table: paintTableSchema.optional(),
  figure: paintFigureSchema.optional(),
  quizDeck: paintQuizDeckSchema.optional(),
  liveSurface: paintLiveSurfaceSchema.optional(),
  surfaceMode: paintSurfaceModeSchema.optional(),
};

const paintOpSchema = z.discriminatedUnion('op', [
  upsertPaintOpSchema,
  z.object({
    op: z.literal('begin'),
    streamId: z.string().min(1),
    rect: rectSchema,
    kind: paintKindSchema,
    content: z.string(),
    zIndex: z.number().optional(),
    ttlMs: z.number().positive().optional(),
    opacity: z.number().min(0).max(1).optional(),
    anchor: paintAnchorSchema.optional(),
    style: overlayStyleSchema.optional(),
    semantics: paintSemanticsSchema.optional(),
    image: paintImageSourceSchema.optional(),
    leaderTo: paintPointSchema.optional(),
    diagram: paintDiagramSchema.optional(),
    quiz: paintQuizSchema.optional(),
    chart: paintChartSchema.optional(),
    table: paintTableSchema.optional(),
    figure: paintFigureSchema.optional(),
    quizDeck: paintQuizDeckSchema.optional(),
    liveSurface: paintLiveSurfaceSchema.optional(),
    surfaceMode: paintSurfaceModeSchema.optional(),
  }).strict(),
  z.object({
    op: z.literal('delta'),
    streamId: z.string().min(1),
    ...streamPaintMutationShape,
  }).strict(),
  z.object({
    op: z.literal('ready'),
    streamId: z.string().min(1),
    ...streamPaintMutationShape,
  }).strict(),
  z.object({
    op: z.literal('cancelled'),
    streamId: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('remove'),
    id: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('clear_all'),
  }).strict(),
]);

const modelTimingHintSchema = z.object({
  t_prefill: z.number().nonnegative().optional(),
  t_decode: z.number().nonnegative().optional(),
  fresh_prefill_tokens: z.number().int().nonnegative().optional(),
  cached_prefill_tokens: z.number().int().nonnegative().optional(),
}).strict();

const paintInputSchema = z.object({
  op: paintOpSchema,
  nowTs: z.number().nonnegative().optional(),
  trace: modelTimingHintSchema.optional(),
}).strict();

const paintOutputSchema = z.object({
  ok: z.literal(true),
  // id is omitted for clear_all (there is no single target).
  id: z.string().optional(),
  rev: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
}).strict();

const actionOpSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  summary: z.string().min(1),
  targetKind: z.string().optional(),
  irreversible: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
}).strict();

const actInputSchema = z.object({
  action: actionOpSchema,
  withPreview: z.boolean().optional(),
  nowTs: z.number().nonnegative().optional(),
  trace: modelTimingHintSchema.optional(),
}).strict();

const actOutputSchema = z.object({
  ok: z.literal(true),
  actionId: z.string(),
  details: z.unknown().optional(),
}).strict();

const recallInputSchema = z.object({
  text: z.string().optional(),
  kind: z.string().optional(),
  sinceTs: z.number().optional(),
  untilTs: z.number().optional(),
  limit: z.number().int().positive().max(1000).optional(),
  offset: z.number().int().nonnegative().optional(),
}).strict();

const recallOutputSchema = z.object({
  entries: z.array(z.object({
    id: z.number(),
    ts: z.number(),
    kind: z.string(),
    text: z.string(),
    region: rectSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }).strict()),
}).strict();

function jsonToolResult(value: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

export interface InframeMcpServerOptions {
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly actionDriver?: RuntimeActionDriver;
  /** Optional native side-effect sink for paint operations; the in-memory overlay remains the returned active set. */
  readonly paintSink?: (op: PaintOp) => Promise<PaintOp | void> | PaintOp | void;
  /**
   * Optional local-only preparation hook (anchor adaptation / adaptive style) that must
   * run before the overlay state is updated. When supplied, `paintSink` becomes a pure
   * fire-and-forget native dispatch and `inframe.paint` returns its slim ack without
   * waiting for the daemon round-trip while preserving FIFO order (issue #115).
   */
  readonly preparePaint?: (op: PaintOp) => Promise<PaintOp> | PaintOp;
  /** Optional zero-copy ROI capture hook used to materialize semantic portals as image patches. */
  readonly captureRoi?: (roi: Rect) => Promise<PaintImageSource> | PaintImageSource;
  readonly maxToolInputElements?: number;
}

/** Mounts the four universal Inframe primitives onto an official MCP server instance. */
export function registerInframeMcpTools(
  server: McpServer,
  runtime: InframeRuntime,
  options: InframeMcpServerOptions = {},
): void {
  const actionDriver = options.actionDriver ?? new UnsupportedRuntimeActionDriver();
  // Serialized native paint dispatch queue (issue #115): concurrent inframe.paint calls
  // may be answered out of order by the MCP transport, but the daemon must observe them
  // in arrival order. Every sink invocation chains onto the previous one; failures are
  // isolated so one rejected dispatch cannot wedge the queue. Keyed by runtime because
  // stateless HTTP constructs a new McpServer for every request.
  const dispatchPaintToSink = (op: PaintOp): Promise<PaintOp | void> => {
    const sink = options.paintSink;
    if (!sink) return Promise.resolve(undefined);
    // Capture the caller's explicit interaction pin now; the FIFO chain may settle in a
    // different async context, so the sink must re-enter the originating interaction for
    // dispatch/response timing attribution (issue #105/#121).
    const interactionId = runtime.traces.currentInteractionId();
    const previous = paintDispatchChains.get(runtime) ?? Promise.resolve();
    const run = previous.then(async () =>
      interactionId ? runtime.traces.runInInteraction(interactionId, () => sink(op)) : sink(op));
    paintDispatchChains.set(runtime, run.then(() => undefined, () => undefined));
    return run;
  };

  server.registerTool(
    'inframe.observe',
    {
      title: 'Observe desktop focus and attention context',
      description: 'Resolve gaze/pointer/deictic attention and a token-budgeted three-ring spotlight (fovea/parafovea/periphery, default viewMode). Pass sinceRev from the previous rev to omit unchanged fields; viewMode full returns complete PaintOps.',
      inputSchema: observeInputSchema,
      outputSchema: observeOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      // MCP is request/response, so the voice trigger itself is exposed as an explicit
      // local long-poll. The native connector has already long-polled Layer 1; this wait
      // only bridges the final runtime→agent handoff without any cloud/API cost.
      const waitMs = args.waitForVoiceMs ?? 0;
      const uiWaitMs = args.waitForUiEventMs ?? 0;
      const baseline = runtime.latestVoiceEventStamp();
      const uiBaseline = runtime.latestUiEventSeq();
      // Multiplexed wakeup (issue #77): waiting for voice THEN ui events serially meant
      // a user answering a quiz in the first second still waited out the full voice
      // timeout (or vice versa). Race both waiters; if the first finisher was a timeout
      // the other promise still gets its full window.
      if (waitMs > 0 && uiWaitMs > 0) {
        // Issue #80: re-racing already-settled promises returns the finished one in 0ms
        // and discards the loser's remaining window — tag each promise so only the OTHER
        // one is awaited after a timeout, and abort the loser once either waiter wins so
        // its timer/listener is released instead of dangling for the full timeout.
        const abort = new AbortController();
        const voiceWait = runtime.waitForVoiceEvent(baseline, waitMs, abort.signal);
        const uiWait = runtime.waitForUiEvent(uiBaseline, uiWaitMs, abort.signal);
        const voiceTagged = voiceWait.then((value) => ({ which: 'voice' as const, value }));
        const uiTagged = uiWait.then((value) => ({ which: 'ui' as const, value }));
        try {
          const first = await Promise.race([voiceTagged, uiTagged]);
          if (first.value) {
            abort.abort();
          } else {
            const other = first.which === 'voice' ? uiWait : voiceWait;
            if (await other) {
              abort.abort();
            }
          }
        } finally {
          // Whichever way the wait ended, neither timer may outlive this observe call.
          abort.abort();
        }
      } else if (waitMs > 0) {
        await runtime.waitForVoiceEvent(baseline, waitMs);
      } else if (uiWaitMs > 0) {
        await runtime.waitForUiEvent(uiBaseline, uiWaitMs);
      }
      const { waitForVoiceMs: _waitForVoiceMs, waitForUiEventMs: _waitForUiEventMs, ...request } = args;
      const result = runtime.observe(request);
      return jsonToolResult(result as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'inframe.paint',
    {
      title: 'Paint a transparent click-through desktop overlay',
      description: 'Apply an upsert/remove/clear_all overlay operation and return a slim ack: { ok, id, rev, activeCount } (id omitted for clear_all).',
      inputSchema: paintInputSchema,
      outputSchema: paintOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ op, nowTs, trace }) => {
      // Issue #105/#121: each paint call owns an explicit interaction pin carried through
      // the async continuation (including the fire-and-forget native sink) so concurrent
      // paints cannot attribute dispatch timing to each other's trace.
      const interactionId = `paint:${randomUUID()}`;
      return runtime.traces.runInInteraction(interactionId, async () => {
      runtime.traces.beginInteraction(interactionId);
      if (trace) runtime.traces.annotateLatestModelTiming(trace, undefined, interactionId);
      const paintOp = op as PaintOp;
      if (options.preparePaint) {
        const prepared = (await options.preparePaint(paintOp)) ?? paintOp;
        const ack = runtime.paintFast(prepared, nowTs);
        // Native dispatch is ordered but does not block the model's ack.
        void dispatchPaintToSink(prepared).catch(() => {});
        return jsonToolResult(ack as unknown as Record<string, unknown>);
      }
      // Legacy combined sink (adapt + dispatch): await it so the runtime receives the
      // adapted op, then apply via the zero-copy fast path and return the slim ack.
      const sunk = await dispatchPaintToSink(paintOp);
      const effectiveOp = (sunk ?? paintOp) as PaintOp;
      const ack = runtime.paintFast(effectiveOp, nowTs);
      return jsonToolResult(ack as unknown as Record<string, unknown>);
      });
    },
  );

  server.registerTool(
    'inframe.act',
    {
      title: 'Execute a reversible desktop action',
      description: 'Execute a JSON-described action through the confirm_writes fail-closed reversible executor.',
      inputSchema: actInputSchema,
      outputSchema: actOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ action, withPreview, nowTs, trace }) => {
      const interactionId = `act:${randomUUID()}`;
      return runtime.traces.runInInteraction(interactionId, async () => {
      runtime.traces.beginInteraction(interactionId);
      if (trace) runtime.traces.annotateLatestModelTiming(trace, undefined, interactionId);
      const op = action as ActionOp;
      let details: unknown;
      if (op.kind.startsWith('spatial.')) {
        // Issue #117: spatial.* bypasses the reverse executor, so the runtime state and
        // permission policy must be enforced here before captureRoi or any mutation.
        assertSpatialActionPermitted(runtime, op);
        const payload = op.payload ?? {};
        const hostKey = typeof payload.hostKey === 'string' ? payload.hostKey : 'screen';
        const branch = typeof payload.branch === 'string' ? payload.branch : undefined;
        if (op.kind === 'spatial.commit') {
          const label = typeof payload.label === 'string' ? payload.label : 'spatial commit';
          const result = runtime.commitSpatialWorkspace(hostKey, branch, label, nowTs);
          details = { commitId: result.commit.commitId, alreadyExisted: result.alreadyExisted, entriesHash: result.commit.entriesHash };
        } else if (op.kind === 'spatial.rewind') {
          const steps = typeof payload.steps === 'number' ? payload.steps : 1;
          const rewound = runtime.rewindSpatialWorkspace(hostKey, branch, steps, nowTs);
          details = { rewound };
        } else if (op.kind === 'spatial.branch') {
          const toBranch = typeof payload.toBranch === 'string' ? payload.toBranch : branch;
          if (!toBranch) throw new Error('spatial.branch requires payload.toBranch');
          const branched = runtime.branchSpatialWorkspace(hostKey, branch, toBranch);
          details = { branched, branch: toBranch };
        } else if (op.kind === 'spatial.mount') {
          const workspace = runtime.mountSpatialWorkspace({ hostKey }, branch, nowTs);
          details = workspace;
        } else if (op.kind === 'spatial.state_update') {
          const expectedVersion = typeof payload.expectedVersion === 'number' ? payload.expectedVersion : 0;
          if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
            throw new Error('spatial.state_update expectedVersion must be a non-negative integer');
          }
          const updated = runtime.updateSpatialStateOptimistic(hostKey, branch, payload.state, expectedVersion, nowTs);
          if (!updated) throw new Error('spatial.state_update optimistic version conflict');
          details = updated;
        } else if (op.kind === 'spatial.history_put') {
          const kind = typeof payload.blobKind === 'string' && payload.blobKind ? payload.blobKind : 'artifact';
          const ref = runtime.putSpatialHistoryBlob(kind, payload.payload ?? null, nowTs);
          details = ref;
        } else if (op.kind === 'spatial.portal' || op.kind === 'spatial.live_surface') {
          const id = typeof payload.id === 'string' && payload.id ? payload.id : `${op.kind}:${action.id}`;
          const role = op.kind === 'spatial.portal' ? 'portal' : 'live_surface';
          let image: PaintImageSource | undefined;
          const sourceObjectId = typeof payload.sourceObjectId === 'string' ? payload.sourceObjectId : undefined;
          const sourceRectValue = payload.sourceRect
            ?? (sourceObjectId ? runtime.spatialObjects.get(sourceObjectId)?.box : undefined);
          const parsedSourceRect = sourceRectValue ? rectSchema.safeParse(sourceRectValue) : undefined;
          if (role === 'portal' && options.captureRoi && parsedSourceRect?.success) {
            image = await options.captureRoi(parsedSourceRect.data);
          }
          const parsed = paintOpSchema.parse({
            op: 'upsert',
            id,
            rect: payload.rect,
            kind: typeof payload.patchKind === 'string' ? payload.patchKind : role === 'portal' ? 'image_patch' : 'callout',
            content: typeof payload.content === 'string' ? payload.content : op.summary,
            ttlMs: payload.ttlMs,
            zIndex: payload.zIndex,
            anchor: payload.anchor,
            style: payload.style,
            semantics: {
              role,
              sourceHostKey: payload.sourceHostKey,
              targetHostKey: payload.targetHostKey ?? hostKey,
              sourceObjectId: payload.sourceObjectId,
              ...(parsedSourceRect?.success ? { sourceRect: parsedSourceRect.data } : {}),
              interaction: payload.interaction ?? (role === 'live_surface' ? 'inspect' : undefined),
              parameters: payload.parameters,
            },
            ...(image ? { image } : {}),
            ...(payload.liveSurface !== undefined ? { liveSurface: payload.liveSurface } : {}),
            ...(payload.surfaceMode !== undefined ? { surfaceMode: payload.surfaceMode } : {}),
          });
          // Issue #115/#127: route spatial.* paint through the same ordered FIFO sink
          // queue as inframe.paint. Calling paintSink directly bypassed the queue and
          // let platform paints overtake or run concurrently with the main paint path.
          const sunk = await dispatchPaintToSink(parsed as PaintOp);
          runtime.paint((sunk ?? parsed) as PaintOp, nowTs);
          details = { paintId: id, role };
        } else if (op.kind === 'spatial.hide' || op.kind === 'spatial.close') {
          const rawId = typeof payload.id === 'string' ? payload.id : '';
          const id = rawId.startsWith('overlay:') ? rawId.slice('overlay:'.length) : rawId;
          if (!id) throw new Error(`${op.kind} requires payload.id`);
          const remove = { op: 'remove', id } as PaintOp;
          await dispatchPaintToSink(remove);
          runtime.paint(remove, nowTs);
          details = { removed: id };
        } else if (op.kind === 'spatial.live_surface_reset') {
          // Issue #91 one-call reset: restore the initial sliders/nodes + undissolved
          // state, persist through Spatial LayerFS and queue the native repaint.
          const rawId = typeof payload.id === 'string' ? payload.id : '';
          const id = rawId.startsWith('overlay:') ? rawId.slice('overlay:'.length) : rawId;
          if (!id) throw new Error('spatial.live_surface_reset requires payload.id');
          if (!runtime.resetLiveSurface(id, nowTs)) {
            throw new Error(`spatial.live_surface_reset target "${id}" is not an active live surface`);
          }
          details = { paintId: id, reset: true };
        } else if (
          op.kind === 'spatial.move'
          || op.kind === 'spatial.drag'
          || op.kind === 'spatial.slider'
          || op.kind === 'spatial.reorder'
          || op.kind === 'spatial.rename'
          || op.kind === 'spatial.recolor'
          || op.kind === 'spatial.update'
        ) {
          const rawId = typeof payload.id === 'string' ? payload.id : '';
          const id = rawId.startsWith('overlay:') ? rawId.slice('overlay:'.length) : rawId;
          if (!id) throw new Error(`${op.kind} requires payload.id`);
          const current = runtime.overlay.listActive(nowTs ?? Date.now()).find((entry) => entry.op === 'upsert' && entry.id === id);
          if (!current || current.op !== 'upsert') throw new Error(`${op.kind} target "${id}" is not active`);
          const mutation: Record<string, unknown> = {};
          if (op.kind === 'spatial.move' || op.kind === 'spatial.drag' || op.kind === 'spatial.update') {
            const dx = typeof payload.dx === 'number' ? payload.dx : 0;
            const dy = typeof payload.dy === 'number' ? payload.dy : 0;
            if (payload.rect && typeof payload.rect === 'object') {
              mutation.rect = payload.rect;
            } else if (dx !== 0 || dy !== 0 || op.kind === 'spatial.move' || op.kind === 'spatial.drag') {
              mutation.rect = { x: current.rect.x + dx, y: current.rect.y + dy, width: current.rect.width, height: current.rect.height };
            }
          }
          if (op.kind === 'spatial.slider') {
            if (typeof payload.value !== 'number' || !Number.isFinite(payload.value)) {
              throw new Error('spatial.slider requires finite payload.value');
            }
            const existingParameters = current.semantics?.parameters ?? {};
            const min = typeof payload.min === 'number' ? payload.min : typeof existingParameters.min === 'number' ? existingParameters.min : 0;
            const max = typeof payload.max === 'number' ? payload.max : typeof existingParameters.max === 'number' ? existingParameters.max : 1;
            if (!(max > min)) throw new Error('spatial.slider max must be greater than min');
            const value = Math.max(min, Math.min(max, payload.value));
            mutation.semantics = {
              ...(current.semantics ?? { role: 'live_surface' }),
              interaction: 'slider',
              parameters: { ...existingParameters, min, max, value },
            };
            if (typeof payload.content === 'string') mutation.content = payload.content;
          }
          if (op.kind === 'spatial.reorder') {
            if (typeof payload.zIndex === 'number' && Number.isFinite(payload.zIndex)) {
              mutation.zIndex = payload.zIndex;
            } else {
              const direction = typeof payload.direction === 'string' ? payload.direction : 'forward';
              const delta = direction === 'front' ? 1_000 : direction === 'back' ? -1_000 : direction === 'backward' ? -1 : 1;
              mutation.zIndex = (current.zIndex ?? 0) + delta;
            }
          }
          if ((op.kind === 'spatial.update' || op.kind === 'spatial.drag') && typeof payload.zIndex === 'number' && Number.isFinite(payload.zIndex)) {
            mutation.zIndex = payload.zIndex;
          }
          if (op.kind === 'spatial.update' && payload.parameters && typeof payload.parameters === 'object') {
            mutation.semantics = {
              ...(current.semantics ?? { role: 'live_surface' }),
              ...(typeof payload.interaction === 'string' ? { interaction: payload.interaction } : {}),
              parameters: { ...(current.semantics?.parameters ?? {}), ...payload.parameters as Record<string, number | string | boolean> },
            };
          }
          if (op.kind === 'spatial.rename') {
            if (typeof payload.content !== 'string' || payload.content.length === 0) {
              throw new Error('spatial.rename requires payload.content');
            }
            mutation.content = payload.content;
          } else if (op.kind === 'spatial.update' && typeof payload.content === 'string') {
            mutation.content = payload.content;
          }
          if (op.kind === 'spatial.recolor') {
            const inlineStyle = {
              ...(typeof payload.backgroundRgb === 'object' ? { backgroundRgb: payload.backgroundRgb } : {}),
              ...(typeof payload.textRgb === 'object' ? { textRgb: payload.textRgb } : {}),
              ...(typeof payload.accentRgb === 'object' ? { accentRgb: payload.accentRgb } : {}),
            };
            const supplied = payload.style && typeof payload.style === 'object' ? payload.style as Record<string, unknown> : inlineStyle;
            if (Object.keys(supplied).length === 0) throw new Error('spatial.recolor requires payload.style or RGB fields');
            mutation.style = { ...(current.style ?? {}), ...supplied };
          } else if (op.kind === 'spatial.update' && payload.style && typeof payload.style === 'object') {
            mutation.style = { ...(current.style ?? {}), ...payload.style as Record<string, unknown> };
          }
          if (Object.keys(mutation).length === 0) throw new Error(`${op.kind} did not specify a local mutation`);
          // Anchor-sync (issue #77): moving or dragging an anchored card must move its
          // semantic anchor with it — otherwise the native compositor re-projects the
          // patch from the stale anchor.rect on the very next frame and the card snaps
          // back to its original position.
          if (mutation.rect && current.anchor) {
            const nextRect = mutation.rect as { x: number; y: number; width: number; height: number };
            const dx = nextRect.x - current.rect.x;
            const dy = nextRect.y - current.rect.y;
            // Issue #80: pixel deltas cannot be added to normalized anchor coordinates —
            // a 50px drag would otherwise teleport a 0.72-fraction anchor to 50.72, fifty
            // screens away. For clientNormalized anchors derive the host scale from the
            // patch/anchor size ratio and convert the delta into fraction units; width and
            // height are kept in sync with any resize the update applied.
            const normalized = current.anchor.coordinateSpace === 'clientNormalized';
            const anchorRect = current.anchor.rect;
            let anchorDx = dx;
            let anchorDy = dy;
            let nextAnchorWidth = anchorRect?.width ?? 0;
            let nextAnchorHeight = anchorRect?.height ?? 0;
            if (normalized && anchorRect) {
              const hostWidth = anchorRect.width > 0 ? current.rect.width / anchorRect.width : 0;
              const hostHeight = anchorRect.height > 0 ? current.rect.height / anchorRect.height : 0;
              anchorDx = hostWidth > 0 ? dx / hostWidth : 0;
              anchorDy = hostHeight > 0 ? dy / hostHeight : 0;
              if (hostWidth > 0) nextAnchorWidth = nextRect.width / hostWidth;
              if (hostHeight > 0) nextAnchorHeight = nextRect.height / hostHeight;
            } else if (anchorRect) {
              nextAnchorWidth = nextRect.width;
              nextAnchorHeight = nextRect.height;
            }
            mutation.anchor = {
              ...current.anchor,
              ...(anchorRect
                ? {
                    rect: {
                      x: anchorRect.x + anchorDx,
                      y: anchorRect.y + anchorDy,
                      width: nextAnchorWidth,
                      height: nextAnchorHeight,
                    },
                  }
                : {}),
            };
          }
          const updated = paintOpSchema.parse({ ...current, ...mutation });
          const sunk = await dispatchPaintToSink(updated as PaintOp);
          runtime.paint((sunk ?? updated) as PaintOp, nowTs);
          details = {
            paintId: id,
            ...(mutation.rect ? { rect: mutation.rect } : {}),
            ...(mutation.content ? { content: mutation.content } : {}),
            ...(mutation.style ? { style: mutation.style } : {}),
            ...(mutation.zIndex !== undefined ? { zIndex: mutation.zIndex } : {}),
            ...(mutation.semantics ? { semantics: mutation.semantics } : {}),
          };
        } else if (op.kind === 'spatial.undo') {
          const steps = typeof payload.steps === 'number' ? payload.steps : 1;
          const rewound = runtime.rewindSpatialWorkspace(hostKey, branch, steps, nowTs);
          details = { rewound };
        } else {
          throw new Error(`Unsupported spatial action kind "${op.kind}"`);
        }
        await runtime.flushSpatialOverlaySync();
        runtime.ledger.append({
          ts: nowTs ?? Date.now(),
          kind: 'spatial_act',
          text: `${op.kind}: ${op.summary}`,
          metadata: payload,
        });
      } else {
        await runtime.act(createDriverBackedAction(op, actionDriver), withPreview ?? false, nowTs);
      }
      return jsonToolResult({ ok: true, actionId: action.id, ...(details === undefined ? {} : { details }) });
      });
    },
  );

  server.registerTool(
    'inframe.recall',
    {
      title: 'Recall temporal and spatial interaction history',
      description: 'Query the local recall ledger by text, kind, time range, and limit.',
      inputSchema: recallInputSchema,
      outputSchema: recallOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (query) => {
      return jsonToolResult({ entries: [...runtime.recall(query)] });
    },
  );
}

export function createInframeMcpServer(
  runtime: InframeRuntime,
  options: InframeMcpServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: options.serverName ?? 'inframe-runtime',
      version: options.serverVersion ?? '2.0.0',
    },
    {
      capabilities: { tools: {} },
      ...(options.maxToolInputElements !== undefined
        ? { maxToolInputElements: options.maxToolInputElements }
        : {}),
    },
  );
  registerInframeMcpTools(server, runtime, options);
  return server;
}

async function startRuntimeIfNeeded(runtime: InframeRuntime, manageRuntime: boolean): Promise<boolean> {
  if (!manageRuntime) return false;
  if (runtime.getState() === 'STOPPED') {
    await runtime.start();
    return true;
  }
  return false;
}

export interface InframeMcpStdioServerHandle {
  readonly server: McpServer;
  readonly transport: StdioServerTransport;
  close(): Promise<void>;
}

/** Serves the four primitives over official MCP stdio transport. */
export async function startInframeMcpStdioServer(
  runtime: InframeRuntime,
  options: InframeMcpServerOptions & {
    readonly manageRuntime?: boolean;
    readonly input?: Readable;
    readonly output?: Writable;
  } = {},
): Promise<InframeMcpStdioServerHandle> {
  const startedHere = await startRuntimeIfNeeded(runtime, options.manageRuntime ?? true);
  const server = createInframeMcpServer(runtime, options);
  const transport = new StdioServerTransport(options.input, options.output);
  await server.connect(transport);
  let closed = false;
  return {
    server,
    transport,
    close: async () => {
      if (closed) return;
      closed = true;
      await server.close();
      if (startedHere) await runtime.stop();
    },
  };
}

export interface InframeMcpHttpServerOptions extends InframeMcpServerOptions {
  /** Literal IPv4 loopback bind address. Defaults to 127.0.0.1; port defaults to ephemeral. */
  readonly host?: string;
  readonly port?: number;
  readonly path?: `/${string}`;
  readonly legacy?: 'stateless' | 'reject';
  readonly responseMode?: 'auto' | 'sse' | 'json';
  readonly manageRuntime?: boolean;
  readonly maxRequestBodySize?: number;
}

export interface InframeMcpHttpServerHandle {
  readonly server: NodeHttpServer;
  readonly mcpHandler: McpHttpHandler;
  readonly host: string;
  readonly port: number;
  readonly path: `/${string}`;
  readonly url: string;
  close(): Promise<void>;
}

function writeJsonError(res: import('node:http').ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error }));
}

/** Serves Streamable HTTP bound only to literal dotted-quad IPv4 loopback. */
export async function startInframeMcpHttpServer(
  runtime: InframeRuntime,
  options: InframeMcpHttpServerOptions = {},
): Promise<InframeMcpHttpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const path = options.path ?? '/mcp';
  if (!isStrictIPv4LoopbackHost(host)) {
    throw new Error(`Refusing to bind MCP Streamable HTTP to non-IPv4-loopback host "${host}"`);
  }
  if (!path.startsWith('/') || path.includes('..')) {
    throw new Error(`Invalid MCP HTTP path "${path}"`);
  }

  const startedHere = await startRuntimeIfNeeded(runtime, options.manageRuntime ?? true);
  const mcpHandler = createMcpHandler(() => createInframeMcpServer(runtime, options), {
    legacy: options.legacy ?? 'stateless',
    ...(options.responseMode ? { responseMode: options.responseMode } : {}),
    ...(options.maxRequestBodySize ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
  });
  const nodeHandler = toNodeHandler(mcpHandler, {
    ...(options.maxRequestBodySize ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
  });

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const requestUrl = new URL(req.url ?? '/', `http://${host}`);
        if (requestUrl.pathname !== path) {
          writeJsonError(res, 404, 'not_found');
          return;
        }
        if (!isStrictIPv4LoopbackAuthority(req.headers.host ?? '')) {
          writeJsonError(res, 403, 'forbidden_host');
          return;
        }
        const origin = req.headers.origin;
        if (!isAllowedStrictIPv4LoopbackOrigin(Array.isArray(origin) ? origin[0] : origin)) {
          writeJsonError(res, 403, 'forbidden_origin');
          return;
        }
        await nodeHandler(req, res);
      } catch (error) {
        writeJsonError(res, 500, error instanceof Error ? error.message : 'internal_error');
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('MCP HTTP server did not bind a TCP port');
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      // Issue #108/#117: keep-alive sockets from Streamable HTTP clients otherwise hold
      // server.close() open indefinitely. Drop idle sockets immediately and force-close
      // any remaining ones so shutdown/restart cannot hang.
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
    await mcpHandler.close();
    if (startedHere) await runtime.stop();
  };

  return {
    server,
    mcpHandler,
    host,
    port: address.port,
    path,
    url: `http://${host}:${address.port}${path}`,
    close,
  };
}
