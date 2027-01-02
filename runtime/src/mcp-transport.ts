import './env-compat.js';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as NodeHttpServer } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { McpServer, createMcpHandler, preloadSchemas, type McpHttpHandler } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import type { ReversibleAction } from './types.js';
import { ActError } from './types.js';
import { ACT_ERROR_CODES } from './types.js';
import { PAINT_DIAGRAM_LEGACY_FORMATS, PAINT_UI_CATALOG_TYPES } from './types.js';
import { HYBRID_RECALL_MAX_VECTOR_DIMENSION } from './hybrid-recall.js';
import { DEFAULT_LANE_ID, ExecutorError, type LaneId } from './executor.js';
import { LOCAL_OP_SLA_MS, withDeadline, type BackgroundJobProgress } from './sla-budget.js';
import { LIVING_NODE_MAX_EPOCH, StaleNodeError } from './living-node.js';
import {
  NewtypeRuntime,
  isStrictIPv4LoopbackHost,
  isStrictLoopbackHost,
  isAllowedLoopbackOrigin,
} from './bridge.js';
import type { ObserveProfileTimings } from './bridge.js';
import { chooseAutoPlacementRect } from './layer1-client.js';
import { validateWindowThousandthsAction } from './window-thousandths.js';
import {
  VISUAL_CITATION_MAX_ALT_CHARS,
  VISUAL_CITATION_MAX_CAPTION_CHARS,
  VISUAL_CITATION_MAX_SOURCE_DOMAIN_CHARS,
  VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS,
  VISUAL_CITATION_MAX_SOURCE_URL_CHARS,
  VISUAL_CITATION_MAX_TITLE_CHARS,
  VISUAL_CITATION_MAX_SEARCH_QUERY_CHARS,
  VisualCitationError,
  resolveVisualCitationPaintOp,
  type VisualCitationRequest,
  type VisualCitationResolveOptions,
} from './visual-citation-bridge.js';
import { NewtypeSettingsStore } from './settings.js';
import {
  handleNewtypeSettingsRequest,
  type NewtypeAmbientTypingControlClient,
  type NewtypeSettingsStatusProvider,
} from './settings-http.js';
import {
  createEyetraxCalibrationService,
  isEyetraxCalibrationApiPath,
  type EyetraxCalibrationService,
} from './eyetrax-calibration.js';
import type {
  ActionOp,
  BackdropSynthesisResult,
  ChildSessionControlResult,
  ChildSessionLaunchOptIn,
  ChildSessionStatus,
  ObserveRequest,
  PaintImageSource,
  PaintUpsertOp,
  Rect,
  ObserveResult,
  PaintOp,
  RecallQuery,
  PipelineStep,
  PipelineFailure,
  PipelineSuccess,
  PipelineOnFail,
  SceneCandidate,
} from './types.js';
import {
  readNodePeelTextureTileOverride,
  resolveNodePeelTextureTile,
  type T0TileFieldRegionStats,
} from './tile-field-stats.js';
import {
  formatLocalDoIssues,
  localDoProtocolSchema,
  validateLocalDoProtocol,
} from './local-do-steps.js';

export const UNIVERSAL_MCP_TOOL_NAMES = [
  'newtype.observe',
  'newtype.paint',
  'newtype.act',
  'newtype.recall',
] as const;
Object.freeze(UNIVERSAL_MCP_TOOL_NAMES);

/** Bound untrusted JSON arguments before any handler logic (avoids deep/oversized inputs). */
const MCP_INPUT_MAX_STRING_CHARS = 32_768;
const MCP_INPUT_MAX_TOTAL_CHARS = 1_048_576;
const MCP_INPUT_MAX_DEPTH = 32;
const MCP_INPUT_MAX_VALUES = 65_536;

function assertMcpInputBounds(value: unknown): void {
  let seen = 0;
  let chars = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    seen += 1;
    if (seen > MCP_INPUT_MAX_VALUES) throw new Error('Invalid input: argument graph exceeds the bounded value count');
    const current = item.value;
    if (typeof current === 'string') {
      if (current.length > MCP_INPUT_MAX_STRING_CHARS) {
        throw new Error('Invalid input: string argument exceeds ' + MCP_INPUT_MAX_STRING_CHARS + ' characters');
      }
      chars += current.length;
    } else if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new Error('Invalid input: non-finite numeric argument');
    } else if (current !== null && typeof current === 'object') {
      if (item.depth >= MCP_INPUT_MAX_DEPTH) {
        throw new Error('Invalid input: argument nesting exceeds ' + MCP_INPUT_MAX_DEPTH + ' levels');
      }
      if (Array.isArray(current)) {
        for (const nested of current) stack.push({ value: nested, depth: item.depth + 1 });
      } else {
        for (const [key, nested] of Object.entries(current as Record<string, unknown>)) {
          chars += key.length;
          stack.push({ value: nested, depth: item.depth + 1 });
        }
      }
    } else if (typeof current === 'function' || typeof current === 'symbol' || typeof current === 'bigint') {
      throw new Error('Invalid input: unsupported argument value type');
    }
    if (chars > MCP_INPUT_MAX_TOTAL_CHARS) throw new Error('Invalid input: total argument text exceeds the bounded size');
  }
}

/** Per-runtime FIFO paint dispatch queue (issue #115). Streamable HTTP creates a fresh
 * McpServer per request, so the queue must outlive one registerNewtypeMcpTools call. */
const paintDispatchChains = new WeakMap<NewtypeRuntime, Promise<void>>();

/**
 * Round44: stateless Streamable HTTP constructs a fresh McpServer for every request
 * (see createMcpHandler below), so the SDK re-derives zod -> JSON Schema for the
 * same module-level schemas on every tools/list and on every tools/call result
 * projection. That derivation is pure for a given schema, direction and target;
 * memoise it on the shared schema instance. Validation (`~standard.validate`) is
 * left untouched, so the accepted wire shape and error behavior are unchanged.
 */
type JsonSchemaDirection = 'input' | 'output';
interface StandardJsonSchemaSurface {
  readonly validate?: (value: unknown) => unknown;
  readonly jsonSchema?: {
    readonly input?: (params?: any) => unknown;
    readonly output?: (params?: any) => unknown;
  };
}
const memoizedStandardJsonSchemas = new WeakSet<object>();

function memoizeStandardJsonSchema<T extends object>(schema: T): T {
  if (memoizedStandardJsonSchemas.has(schema)) return schema;
  const standard = (schema as { readonly '~standard'?: StandardJsonSchemaSurface })['~standard'];
  const jsonSchema = standard?.jsonSchema;
  if (!standard || typeof standard.validate !== 'function' || jsonSchema === undefined
    || typeof jsonSchema.input !== 'function' || typeof jsonSchema.output !== 'function') {
    return schema;
  }
  const caches: Record<JsonSchemaDirection, Map<string, unknown>> = { input: new Map(), output: new Map() };
  const cached = (direction: JsonSchemaDirection, params: unknown, derive: () => unknown): unknown => {
    let key: string;
    try {
      key = JSON.stringify(params ?? null) ?? 'null';
    } catch {
      return derive(); // uncacheable parameters: derive exactly as before
    }
    const cache = caches[direction];
    if (cache.has(key)) return cache.get(key);
    const value = derive();
    cache.set(key, value);
    return value;
  };
  const deriveInput = jsonSchema.input;
  const deriveOutput = jsonSchema.output;
  Object.defineProperty(schema, '~standard', {
    configurable: true,
    enumerable: false,
    writable: true,
    value: {
      ...standard,
      jsonSchema: {
        input: (params?: unknown) => cached('input', params, () => deriveInput(params)),
        output: (params?: unknown) => cached('output', params, () => deriveOutput(params)),
      },
    },
  });
  memoizedStandardJsonSchemas.add(schema);
  return schema;
}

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

/**
 * Round70: settings routes are stricter than the MCP bridge. Host must be a literal
 * IPv4 loopback authority and any browser Origin must exactly match this server's
 * http://127.0.0.1:<port> origin. Non-browser clients may omit Origin. Cross-site
 * Sec-Fetch-Site is rejected as defense in depth (CSRF).
 */
export function isSameOriginSettingsRequest(req: IncomingMessage): boolean {
  const host = String(req.headers.host ?? '').trim();
  if (!isStrictIPv4LoopbackAuthority(host)) return false;
  const rawOrigin = req.headers.origin;
  if (Array.isArray(rawOrigin) && rawOrigin.length > 1) return false;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (origin !== undefined) {
    if (origin.trim().toLowerCase() !== `http://${host.toLowerCase()}`) return false;
  }
  const rawSite = req.headers['sec-fetch-site'];
  const site = Array.isArray(rawSite) ? rawSite[0] : rawSite;
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  return true;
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

/** Optional child-session host bridge injected into the MCP transport (Round61). */
export interface ChildSessionBridge {
  getStatus?(): Promise<ChildSessionStatus>;
  launch?(optIn: ChildSessionLaunchOptIn): Promise<ChildSessionControlResult> | ChildSessionControlResult;
  stop?(request?: { readonly reason?: string }): Promise<ChildSessionControlResult> | ChildSessionControlResult;
  /** Optional cheap cached read for observe; undefined omits the field entirely. */
  observeState?(): ChildSessionStatus | undefined | Promise<ChildSessionStatus | undefined>;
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
 * invariants as `newtype.act`: the runtime has to be ACTIVE (STOPPED/STARTING/PAUSED/
 * STOPPING are rejected) and `read_only` denies every write — including side effects
 * such as `captureRoi` — before any state is touched.
 */
export function assertSpatialActionPermitted(runtime: NewtypeRuntime, op: ActionOp): void {
  const state = runtime.getState();
  if (state !== 'ACTIVE') {
    throw new Error(`NewtypeRuntime is not ACTIVE (current state: ${state})`);
  }
  if (runtime.executor.getPermissionMode() === 'read_only') {
    throw new ExecutorError('PERMISSION_DENIED', `Write actions are blocked in read_only mode (${op.kind})`);
  }
}

type LocalDataActionFamily = 'fileAnchor' | 'developerAnnotation' | 'workingState';

function localDataActionFamily(kind: string): LocalDataActionFamily | null {
  if (kind.startsWith('fileAnchor.') || kind.startsWith('anchor.')) return 'fileAnchor';
  if (kind.startsWith('developerAnnotation.') || kind.startsWith('annotation.')) return 'developerAnnotation';
  if (kind.startsWith('workingState.')) return 'workingState';
  return null;
}

/** #237/#156: execute local state operations through inframe.act without adding MCP primitives. */
function applyLocalDataAction(runtime: NewtypeRuntime, op: ActionOp, nowTs: number): unknown {
  const family = localDataActionFamily(op.kind);
  const payload = (op.payload ?? {}) as Record<string, unknown>;
  if (family === 'workingState') {
    const mode = op.kind.slice(op.kind.indexOf('.') + 1);
    const kernel = runtime.workingStateKernel;
    if (mode === 'get' || mode === 'snapshot') return { workingState: kernel.snapshot() };
    if (mode === 'setGoal') {
      if (payload.goal !== null && typeof payload.goal !== 'string') {
        throw new Error('workingState.setGoal requires string or null payload.goal');
      }
      return { workingState: kernel.setGoal(payload.goal, nowTs) };
    }
    if (mode === 'pin') {
      if (typeof payload.id !== 'string' || typeof payload.label !== 'string') {
        throw new Error('workingState.pin requires string payload.id and payload.label');
      }
      return {
        workingState: kernel.pinEntity(
          {
            id: payload.id,
            label: payload.label,
            ...(typeof payload.substrate === 'string' ? { substrate: payload.substrate } : {}),
            ...(typeof payload.nodeId === 'string' ? { nodeId: payload.nodeId } : {}),
          },
          nowTs,
        ),
      };
    }
    if (mode === 'unpin') {
      if (typeof payload.id !== 'string') throw new Error('workingState.unpin requires string payload.id');
      return { workingState: kernel.unpinEntity(payload.id, nowTs) };
    }
    if (mode === 'clear') {
      kernel.clear();
      return { workingState: kernel.snapshot() };
    }
    throw new Error(`Unsupported workingState operation "${op.kind}"`);
  }
  if (family === 'fileAnchor') {
    const store = runtime.fileAnchorStore;
    if (store === null) throw new Error('fileAnchor action requested but no FileAnchorStore is wired');
    const mode = op.kind.slice(op.kind.indexOf('.') + 1);
    const anchor = (payload.anchor ?? payload.from) as Parameters<typeof runtime.loadFileAnchorState>[0];
    if (mode === 'list') return { records: store.list() };
    if (anchor === undefined) throw new Error(`${op.kind} requires payload.anchor`);
    if (mode === 'load') return { record: runtime.loadFileAnchorState(anchor) ?? null };
    if (mode === 'save') return { record: runtime.saveFileAnchorState(anchor, (payload.state ?? {}) as Parameters<typeof runtime.saveFileAnchorState>[1]) };
    if (mode === 'snapshot') return { record: runtime.snapshotFileAnchorState(anchor, typeof payload.hostKey === 'string' ? payload.hostKey : 'screen') };
    if (mode === 'rebind') return { record: runtime.rebindFileAnchorState(anchor, payload.to as Parameters<typeof runtime.rebindFileAnchorState>[1]) ?? null };
    if (mode === 'delete') return { deleted: store.delete(anchor) };
    throw new Error(`Unsupported fileAnchor action kind "${op.kind}"`);
  }
  const builder = runtime.developerAnnotationBuilder;
  const mode = op.kind.slice(op.kind.indexOf('.') + 1);
  switch (mode) {
    case 'trackElement': return { bounds: builder.trackElement(payload.elementId as string, payload.bounds as Rect) };
    case 'setElementBounds': builder.setElementBounds(payload.elementId as string, payload.targetBounds as Rect); return { ok: true };
    case 'translateElement': builder.translateElement(payload.elementId as string, payload.dx as number, payload.dy as number); return { ok: true };
    case 'setColorEdit': builder.setColorEdit(payload.elementId as string, payload.property as never, payload.rgb as never); return { ok: true };
    case 'clearColorEdit': return { cleared: builder.clearColorEdit(payload.elementId as string, payload.property as never) };
    case 'setTypographyEdit': builder.setTypographyEdit(payload.elementId as string, payload.property as never, payload.value as never); return { ok: true };
    case 'clearTypographyEdit': return { cleared: builder.clearTypographyEdit(payload.elementId as string, payload.property as never) };
    case 'setCurveTension': builder.setCurveTension(payload.elementId as string, payload.handleId as string, payload.tension as number); return { ok: true };
    case 'clearCurveTension': return { cleared: builder.clearCurveTension(payload.elementId as string, payload.handleId as string) };
    case 'addSpatialNote': return { note: builder.addSpatialNote(payload as never) };
    case 'updateSpatialNote': return { note: builder.updateSpatialNote(payload.noteId as string, payload as never) };
    case 'removeSpatialNote': return { removed: builder.removeSpatialNote(payload.noteId as string) };
    case 'clearSpatialNotes': builder.clearSpatialNotes(); return { ok: true };
    case 'compile': case 'preview': return { bundle: builder.compile() };
    case 'commit': case 'commitOnEnter': return { bundle: runtime.commitDeveloperAnnotationOnEnter(nowTs) };
    case 'clear': builder.clear(); return { ok: true };
    default: throw new Error(`Unsupported developerAnnotation action kind "${op.kind}"`);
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
  intent: z.string().min(1).max(16_384).optional(),
  spokenTs: z.number().nonnegative().optional(),
  candidates: z.array(sceneCandidateSchema).max(512).optional(),
  includeRecentMs: z.number().positive().optional(),
  waitForVoiceMs: z.number().positive().max(30_000).optional().describe(
    'Explicit long-poll wait (ms) for a new local voice trigger or transcript before observe replies. Opt-in wait, not local latency: recommended default < 10_000 ms (the interactive SLA); the existing 30_000 ms maximum is unchanged.',
  ),
  waitForUiEventMs: z.number().positive().max(30_000).optional().describe(
    'Explicit long-poll wait (ms) for a new UI event before observe replies. Opt-in wait, not local latency: recommended default < 10_000 ms (the interactive SLA); the existing 30_000 ms maximum is unchanged.',
  ),
  longPoll: z.boolean().optional().describe(
    'Explicit long-poll escape hatch: when true, waitForVoiceMs/waitForUiEventMs use the requested wait up to the existing 30_000 ms maximum instead of being clamped to the remaining hard interactive SLA. Equivalent to NEWTYPE_ALLOW_LONG_POLL=1.',
  ),
  sinceTs: z.number().nonnegative().optional(),
  includeOverlays: z.boolean().optional(),
  includeWorkspaces: z.boolean().optional(),
  includeSpatialObjects: z.boolean().optional(),
  // Issue #114 Phase 1: revision cursor, view shaping and spotlight token budget.
  sinceRev: z.number().int().nonnegative().optional(),
  viewMode: z.enum(['spotlight', 'delta', 'full']).optional(),
  tokenBudget: z.number().int().positive().max(10_000).optional(),
  showDiff: z.boolean().optional(),
  maxDiffNotifications: z.number().int().positive().max(1000).optional(),
  // #237/#156 opt-in local state readouts.
  fileAnchor: z.union([
    z.string().min(1).max(16_384),
    z.object({
      uri: z.string().max(16_384).optional(),
      path: z.string().max(16_384).optional(),
      contentHash: z.string().max(256).optional(),
      page: z.number().int().positive().optional(),
      locator: z.string().max(512).optional(),
    }).strict(),
  ]).optional(),
  includeDeveloperAnnotation: z.boolean().optional(),
  /** Opt-in compact safe/free-region hints (never added to default spotlight budget). */
  includePlacementHints: z.boolean().optional(),
  /** #114 / Refs #373: opt-in structured Working State Kernel (<300 tokens). */
  includeWorkingState: z.boolean().optional(),
}).strict();

const childSessionStatusSchema = z.object({
  phase: z.enum(['unsupported', 'disabled', 'unverified', 'ready', 'launching', 'active', 'degraded', 'fallback', 'stopped']),
  childSessionsEnabled: z.boolean(),
  unverifiedSku: z.boolean(),
  transportReachable: z.boolean(),
  sessionId: z.number().int().nonnegative().nullable(),
  launchAttempts: z.number().int().nonnegative(),
  sessionAttached: z.boolean(),
  route: z.enum(['child_session', 'main_session_uia', 'interception_opt_in']),
  reason: z.string().nullable(),
}).strict();

const childSessionLaunchOptInSchema = z.object({
  childSession: z.boolean().optional(),
  acceptUnverifiedSku: z.boolean().optional(),
}).strict();

const childSessionCallSchema = z.union([
  z.object({
    op: z.literal('launch'),
    optIn: childSessionLaunchOptInSchema.optional(),
    childSession: z.boolean().optional(),
    acceptUnverifiedSku: z.boolean().optional(),
  }).strict(),
  z.object({ op: z.literal('stop'), reason: z.string().min(1).max(512).optional() }).strict(),
]);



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
  placementHints: z.unknown().optional(),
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
  untrustedScreenContent: z.unknown().optional(),
  diff: z.unknown().optional(),
  // Issue #114 showDiff payload/metadata validated on the wire (native or runtime).
  uiaDiff: z.unknown().optional(),
  diffSupported: z.boolean().optional(),
  diffFallback: z.boolean().optional(),
  diffOccupation: z.number().optional(),
  externalWindowActivity: z.unknown().optional(),
  // Round17 interactive SLA: only present while background jobs exist (omitted at idle).
  backgroundJobs: z.array(z.object({
    jobId: z.string(),
    label: z.string().optional(),
    status: z.enum(['running', 'completed', 'failed', 'timed_out']),
    startedTs: z.number(),
    elapsedMs: z.number(),
    progress: z.record(z.string(), z.unknown()),
    result: z.unknown().optional(),
    error: z.string().optional(),
    errorCode: z.string().optional(),
  }).strict()).optional(),
  // Issue #114 whole-envelope token clamp markers.
  envelopeTruncated: z.boolean().optional(),
  envelopeTokenBudget: z.number().int().positive().optional(),
  // Round50 ADR-2a optional TSF host/candidate diagnostics for hardware validation.
  tsfHost: z.object({
    routingActive: z.boolean(),
    candidateVisible: z.boolean(),
    candidateSeen: z.number().int().nonnegative().optional(),
    commitSeen: z.number().int().nonnegative().optional(),
    queueDrops: z.number().int().nonnegative().optional(),
    unavailableReason: z.string().optional(),
    keySinkDegradedReason: z.string().optional(),
    keyConsumed: z.boolean().optional(),
  }).strict().optional(),
  // #374 P-5: route chosen from the same TSF host diagnostics.
  microInputGate: z.object({
    route: z.enum(['tsf_host', 'micro_input_bar']),
    reason: z.enum(['tsf_host_active', 'tsf_host_inactive', 'tsf_host_unavailable', 'tsf_host_degraded', 'tsf_host_unverified', 'tsf_host_unobserved']),
    tsfHostAvailable: z.boolean(),
    openMicroInputBar: z.boolean(),
  }).strict().optional(),
  // Round61: read-only child-session state; absent by default and absent at idle.
  childSession: childSessionStatusSchema.optional(),
  // #237/#156/#114 opt-in local state readouts.
  fileAnchor: z.unknown().optional(),
  developerAnnotation: z.unknown().optional(),
  workingState: z.unknown().optional(),
}).strict();

const rgbSchema = z.tuple([z.number().int().min(0).max(255), z.number().int().min(0).max(255), z.number().int().min(0).max(255)]);
const overlayStyleSchema = z.object({
  backgroundRgb: rgbSchema.optional(),
  textRgb: rgbSchema.optional(),
  accentRgb: rgbSchema.optional(),
  opacity: z.number().min(0).max(1).optional(),
  borderRadius: z.number().finite().optional(),
  padding: z.number().finite().optional(),
  lineHeight: z.number().finite().optional(),
  letterSpacing: z.number().finite().optional(),
  borderWidth: z.number().finite().optional(),
  textAlign: z.string().optional(),
}).strict();

const paintAnchorSchema = z.object({
  hwnd: z.number().int().positive(),
  rect: rectSchema,
  coordinateSpace: z.enum(['clientPixels', 'clientNormalized']).optional(),
  scrollXRatio: z.number().min(0).max(1).optional(),
  scrollYRatio: z.number().min(0).max(1).optional(),
  hostKey: z.string().min(1).optional(),
  documentHash: z.string().min(1).optional(),
  documentKey: z.string().min(1).optional(),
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

const paintKindSchema = z.enum(['text', 'callout', 'outline', 'image_patch', 'glint', 'diagram', 'quiz', 'math', 'katex']);

/** Rich streaming diagram payload (issue #70): vector formats render through the L1
 * WebView2 composition layer — never rasterized OCR guesses. Issue #342/PR #350
 * also accepts the universal UI catalog envelope and its registered catalog types. */
const PAINT_DIAGRAM_FORMATS = [
  ...PAINT_DIAGRAM_LEGACY_FORMATS,
  'ui_catalog',
  'ui-catalog',
  ...PAINT_UI_CATALOG_TYPES,
] as const;
const paintDiagramFormatSchema = z.enum(PAINT_DIAGRAM_FORMATS);
const UI_CATALOG_ENVELOPE_FORMATS: ReadonlySet<string> = new Set(['ui_catalog', 'ui-catalog']);
const UI_CATALOG_DIRECT_FORMATS: ReadonlySet<string> = new Set(PAINT_UI_CATALOG_TYPES);
const paintDiagramSchema = z.object({
  format: paintDiagramFormatSchema,
  content: z.string().optional(),
  contentDelta: z.string().optional(),
}).strict();
/** Delta/ready merges into the begin diagram, so repeating format is optional. */
const paintDiagramStreamSchema = z.object({
  format: paintDiagramFormatSchema.optional(),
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
  // Issue #144 proposal 22: bounded safe math dependency DAG + bidirectional links.
  dependencies: z.record(z.string().min(1), z.string().min(1).max(512)).optional(),
  links: z.array(z.object({
    sliderId: z.string().min(1),
    nodeId: z.string().min(1),
    axis: z.enum(['x', 'y']).optional(),
    invert: z.boolean().optional(),
  }).strict()).max(64).optional(),
  allowDynamicNodes: z.boolean().optional(),
}).strict();

const paintSurfaceModeSchema = z.enum(['margin', 'replace_in_place']);

// Round17 multi-style text typography (protocol.rs OverlayPatch font fields):
// strictly optional so legacy paints keep omitting all four. The native cache
// normalizes out-of-range values; the wire types mirror protocol.rs (f32/u32/bool/String).
const paintFontStyleShape = {
  fontSize: z.number().optional(),
  fontWeight: z.number().int().min(0).max(4_294_967_295).optional(),
  fontItalic: z.boolean().optional(),
  fontFamily: z.string().optional(),
};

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

const visualCitationSourceRequestSchema = z.object({
  label: z.string().max(VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS).optional(),
  title: z.string().max(VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS).optional(),
  url: z.string().max(VISUAL_CITATION_MAX_SOURCE_URL_CHARS).optional(),
  domain: z.string().max(VISUAL_CITATION_MAX_SOURCE_DOMAIN_CHARS).optional(),
}).strict();

/** #73: optional real web-image search/fetch request resolved by the daemon. */
const visualCitationRequestSchema = z.object({
  query: z.string().min(1).max(VISUAL_CITATION_MAX_SEARCH_QUERY_CHARS).optional(),
  imageUrl: z.string().min(1).max(VISUAL_CITATION_MAX_SOURCE_URL_CHARS).optional(),
  pageUrl: z.string().min(1).max(VISUAL_CITATION_MAX_SOURCE_URL_CHARS).optional(),
  title: z.string().max(VISUAL_CITATION_MAX_TITLE_CHARS).optional(),
  caption: z.string().max(VISUAL_CITATION_MAX_CAPTION_CHARS).optional(),
  alt: z.string().max(VISUAL_CITATION_MAX_ALT_CHARS).optional(),
  source: z.union([z.null(), visualCitationSourceRequestSchema]).optional(),
  opticalBlend: z.boolean().optional(),
}).strict().refine((value) => value.query !== undefined || value.imageUrl !== undefined, {
  message: 'visualCitation requires query or imageUrl',
});

/** #237/#264: host.js compatible background/degraded hint shapes (boolean, state string, metadata object). */
const paintBackgroundStatusSchema = z.union([
  z.boolean(),
  z.string().max(256),
  z.object({
    state: z.string().max(32).optional(),
    status: z.string().max(32).optional(),
    label: z.string().max(1024).optional(),
    message: z.string().max(1024).optional(),
    title: z.string().max(1024).optional(),
    etaMs: z.number().optional(),
    eta_ms: z.number().optional(),
  }).strict(),
]);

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
  /** Required unless placement='auto' (validated in the handler before dispatch). */
  rect: rectSchema.optional(),
  kind: paintKindSchema,
  /** Required unless diagram.content/math supplies the source (validated in handler). */
  content: z.string().optional(),
  /** Direct L1 KaTeX source shorthand for math/katex kinds. */
  math: z.string().optional(),
  placement: z.literal('auto').optional(),
  width: z.number().int().min(1).max(16384).optional(),
  height: z.number().int().min(1).max(16384).optional(),
  zIndex: z.number().optional(),
  ttlMs: z.number().positive().optional(),
  opacity: z.number().min(0).max(1).optional(),
  ...paintFontStyleShape,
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
  /** #237/#264: optional frameless degraded/background hint metadata. */
  degraded: paintBackgroundStatusSchema.optional(),
  backgroundJob: paintBackgroundStatusSchema.optional(),
  background_job: paintBackgroundStatusSchema.optional(),
  /** #374 P-1b: optimistic concurrency guard rejecting stale node epochs with `E_STALE_NODE`. */
  target: z.object({
    nodeId: z.string().min(1).max(256),
    expectedEpoch: z.number().int().min(0).max(LIVING_NODE_MAX_EPOCH),
  }).strict().optional(),
  /** #374: optional local structured do steps for the paint-stream client replay. */
  localDo: localDoProtocolSchema.optional(),
}).strict();

const streamPaintMutationShape = {
  rect: rectSchema.optional(),
  kind: paintKindSchema.optional(),
  content: z.string().optional(),
  math: z.string().optional(),
  contentDelta: z.string().optional(),
  zIndex: z.number().optional(),
  ttlMs: z.number().positive().optional(),
  opacity: z.number().min(0).max(1).optional(),
  ...paintFontStyleShape,
  anchor: paintAnchorSchema.optional(),
  style: overlayStyleSchema.optional(),
  semantics: paintSemanticsSchema.optional(),
  image: paintImageSourceSchema.optional(),
  leaderTo: paintPointSchema.optional(),
  diagram: paintDiagramStreamSchema.optional(),
  quiz: paintQuizSchema.optional(),
  chart: paintChartSchema.optional(),
  table: paintTableSchema.optional(),
  figure: paintFigureSchema.optional(),
  quizDeck: paintQuizDeckSchema.optional(),
  liveSurface: paintLiveSurfaceSchema.optional(),
  surfaceMode: paintSurfaceModeSchema.optional(),
  /** #374: optional local structured do steps; append merges by stepId. */
  localDo: localDoProtocolSchema.optional(),
};

const paintOpSchema = z.discriminatedUnion('op', [
  upsertPaintOpSchema,
  z.object({
    op: z.literal('begin'),
    streamId: z.string().min(1),
    rect: rectSchema.optional(),
    kind: paintKindSchema,
    content: z.string().optional(),
    math: z.string().optional(),
    placement: z.literal('auto').optional(),
    width: z.number().int().min(1).max(16384).optional(),
    height: z.number().int().min(1).max(16384).optional(),
    zIndex: z.number().optional(),
    ttlMs: z.number().positive().optional(),
    opacity: z.number().min(0).max(1).optional(),
    ...paintFontStyleShape,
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
    /** #374: optional local structured do steps for the paint-stream client replay. */
    localDo: localDoProtocolSchema.optional(),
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

function isUiCatalogJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseUiCatalogJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('newtype.paint: ' + label + ' must be valid JSON: ' + (error instanceof Error ? error.message : String(error)));
  }
  if (!isUiCatalogJsonObject(parsed)) throw new Error('newtype.paint: ' + label + ' JSON must be an object');
  return parsed;
}

/**
 * Validate the PR #350 ui_catalog transport shape without duplicating the host's
 * widget-prop registry. Unknown types and invalid widget props still surface as
 * the host's normal l1-error content; malformed envelope JSON is rejected here.
 * Streaming begin/delta/ready (upsert only here) may carry partial content JSON.
 */
function validateUiCatalogPaintInput(op: Record<string, unknown>): void {
  if (op.op !== 'upsert') return;
  const diagram = op.diagram;
  if (!isUiCatalogJsonObject(diagram) || typeof diagram.format !== 'string') return;
  const format = diagram.format.trim().toLowerCase();

  if (UI_CATALOG_ENVELOPE_FORMATS.has(format)) {
    const raw = diagram.content !== undefined ? diagram.content : op.content;
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new Error('newtype.paint: diagram ui_catalog content must be a non-empty JSON string');
    }
    const spec = parseUiCatalogJsonObject(raw, 'diagram ui_catalog content');
    if (typeof spec.type !== 'string' || spec.type.trim().length === 0) {
      throw new Error('newtype.paint: diagram ui_catalog JSON must include a non-empty string type');
    }
    if (spec.props !== undefined && !isUiCatalogJsonObject(spec.props)) {
      throw new Error('newtype.paint: diagram ui_catalog props must be an object');
    }
    if (spec.surfaceId !== undefined && (typeof spec.surfaceId !== 'string' || spec.surfaceId.length === 0)) {
      throw new Error('newtype.paint: diagram ui_catalog surfaceId must be a non-empty string');
    }
    return;
  }

  if (UI_CATALOG_DIRECT_FORMATS.has(format)) {
    if (typeof diagram.content !== 'string') {
      throw new Error('newtype.paint: diagram ' + format + ' requires diagram.content JSON props');
    }
    parseUiCatalogJsonObject(diagram.content, 'diagram ' + format + ' props');
  }
}

/** Enforce the optional rect/content contract after zod has accepted the relaxed input shape. */
function validatePaintInputShape(op: unknown): void {
  if (op === null || typeof op !== 'object') return;
  const record = op as Record<string, unknown>;
  if (record.localDo !== undefined) {
    const checked = validateLocalDoProtocol(record.localDo);
    if (!checked.ok) {
      throw new Error('newtype.paint: invalid localDo: ' + formatLocalDoIssues(checked.issues));
    }
  }
  if (record.op !== 'upsert' && record.op !== 'begin') return;
  if (record.rect === undefined && record.placement !== 'auto') {
    throw new Error('newtype.paint: rect is required unless placement is "auto"');
  }
  if (record.placement === 'auto' && record.rect === undefined) {
    const width = record.width; const height = record.height;
    if (!(typeof width === 'number' && width > 0) || !(typeof height === 'number' && height > 0)) {
      throw new Error('newtype.paint: placement "auto" without rect requires positive width and height');
    }
  }
  const diagram = record.diagram;
  const hasDiagramContent = diagram !== null && typeof diagram === 'object'
    && typeof (diagram as { content?: unknown }).content === 'string';
  if (typeof record.content !== 'string' && typeof record.math !== 'string' && !hasDiagramContent) {
    throw new Error('newtype.paint: content is required unless diagram.content or math supplies the source');
  }
  validateUiCatalogPaintInput(record);
}

/**
 * Resolve opt-in full-screen empty-space placement for upsert/begin. Explicit rect stays
 * byte-for-byte untouched. placement="auto" uses computePlacementHints (free margins +
 * occupied window/content boxes) and chooseWhitespaceRect, including active overlays as
 * obstacles, with a bounded corner fallback.
 */
async function finalizePaintOpForDispatch(runtime: NewtypeRuntime, op: PaintOp, nowTs: number | undefined): Promise<PaintOp> {
  const raw = op as PaintOp & {
    readonly rect?: Rect; readonly content?: string; readonly math?: string;
    readonly placement?: string; readonly width?: number; readonly height?: number;
    readonly diagram?: { readonly content?: string };
  };
  if (raw.op !== 'upsert' && raw.op !== 'begin') return op;
  let placed = raw;
  if (raw.placement === 'auto') {
    const hints = runtime.placementHints(nowTs ?? Date.now());
    const now = nowTs ?? Date.now();
    const focus = runtime.attention.resolveFocus(now, runtime.latestSceneCandidates());
    const point = focus.pointer ?? focus.gaze;
    const anchorRect = raw.rect
      ?? focus.resolvedCandidate?.box
      ?? (point ? { x: point.x - 1, y: point.y - 1, width: 2, height: 2 } : undefined);
    const width = raw.width ?? raw.rect?.width ?? 360;
    const height = raw.height ?? raw.rect?.height ?? 120;
    const choice = await chooseAutoPlacementRect({
      ...(raw.rect ? { preferredRect: raw.rect } : {}),
      ...(anchorRect ? { anchorRect } : {}),
      size: { width, height },
      ...(hints.screen ? { screen: hints.screen } : {}),
      freeMargins: hints.freeMargins,
      occupiedRects: [...hints.occupiedRects, ...hints.overlayRects],
    });
    const { placement: _placement, width: _width, height: _height, ...rest } = raw;
    placed = { ...rest, rect: choice.rect } as typeof raw;
  }
  const content = typeof placed.content === 'string'
    ? placed.content
    : typeof placed.math === 'string'
      ? placed.math
      : (placed.diagram?.content ?? '');
  return { ...placed, content } as PaintOp;
}

const modelTimingHintSchema = z.object({
  t_prefill: z.number().nonnegative().max(3_600_000).optional(),
  t_decode: z.number().nonnegative().max(3_600_000).optional(),
  fresh_prefill_tokens: z.number().int().nonnegative().max(10_000_000).optional(),
  cached_prefill_tokens: z.number().int().nonnegative().max(10_000_000).optional(),
}).strict();

const paintInputSchema = z.object({
  op: paintOpSchema,
  nowTs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  trace: modelTimingHintSchema.optional(),
  /** #73: resolve a cited web image (search/fetch/cache) and inject it into the upsert. */
  visualCitation: visualCitationRequestSchema.optional(),
}).strict();

const paintOutputSchema = z.object({
  ok: z.literal(true),
  // id is omitted for clear_all (there is no single target).
  id: z.string().optional(),
  rev: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
}).strict();

const actionOpSchema = z.object({
  id: z.string().min(1).max(256),
  kind: z.string().min(1).max(128),
  summary: z.string().min(1).max(2048),
  targetKind: z.string().max(128).optional(),
  irreversible: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  /** #374 P-1b: optimistic concurrency guard rejecting stale node epochs with `E_STALE_NODE`. */
  target: z.object({
    nodeId: z.string().min(1).max(256),
    expectedEpoch: z.number().int().min(0).max(LIVING_NODE_MAX_EPOCH),
  }).strict().optional(),
}).strict();

export interface ActPolicy {
  /** Expose controlled foreground fallback params (issue #114 Phase 2). */
  readonly allowForeground?: boolean;
  /** Expose raw system-input (SendInput) params. */
  readonly allowSystemInput?: boolean;
}

export interface ResolvedActPolicy {
  readonly allowForeground: boolean;
  readonly allowSystemInput: boolean;
}

/** Resolve explicit policy first, then optional env defaults (default allow). */
export function resolveActPolicy(policy: ActPolicy = {}): ResolvedActPolicy {
  const envFlag = (name: string): boolean => {
    const raw = process.env[name];
    return raw === undefined ? true : raw !== '0' && raw.toLowerCase() !== 'false';
  };
  return {
    allowForeground: policy.allowForeground ?? envFlag('NEWTYPE_ACT_ALLOW_FOREGROUND'),
    allowSystemInput: policy.allowSystemInput ?? envFlag('NEWTYPE_ACT_ALLOW_SYSTEM_INPUT'),
  };
}

const pipelineExpectSchema = z.object({
  uiaNameContains: z.string().min(1).max(200).optional(),
  roiChanged: z.boolean().optional(),
  timeoutMs: z.number().int().nonnegative().max(30_000).optional(),
}).strict();

const pipelineStepSchema = z.object({
  action: actionOpSchema,
  expect: pipelineExpectSchema.optional(),
  onFail: z.enum(['abort', 'fallback_next', 'yield_roi']).optional(),
}).strict();

/** Dynamic act schema: disallowed capability branches disappear from JSON Schema. */
export function buildActInputSchema(policy: ActPolicy = {}) {
  const resolved = resolveActPolicy(policy);
  const shape: Record<string, z.ZodTypeAny> = {
    action: actionOpSchema.optional(),
    pipeline: z.array(pipelineStepSchema).min(1).max(16).optional(),
    withPreview: z.boolean().optional(),
    nowTs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    trace: modelTimingHintSchema.optional(),
    // Issue #156: explicit rollback-lane wiring. laneId is authoritative; hwnd and
    // childSessionId are convenience target fields mapped to canonical lane keys.
    laneId: z.union([z.string().min(1).max(256), z.number().int()]).optional(),
    hwnd: z.number().int().positive().optional(),
    childSessionId: z.union([z.string().min(1).max(256), z.number().int()]).optional(),
    // Round61 control branches: object form is a third exclusive act input. A
    // boolean childSession:true is accepted only to explicitly authorize an
    // action whose kind is childSession.launch (stop is already fail-closed).
    childSession: z.union([z.boolean(), childSessionCallSchema]).optional(),
    acceptUnverifiedSku: z.boolean().optional(),
  };
  if (resolved.allowForeground) {
    shape.foreground = z.boolean().optional();
    shape.inputGap = z.object({
      quietForMs: z.number().int().nonnegative().max(30_000).optional(),
      maxWaitMs: z.number().int().nonnegative().max(60_000).optional(),
    }).strict().optional();
  }
  if (resolved.allowSystemInput) shape.systemInput = z.boolean().optional();
  return z.object(shape).strict().superRefine((value, ctx) => {
    const hasAction = value.action !== undefined;
    const hasPipeline = value.pipeline !== undefined;
    if (value.childSession !== undefined && typeof value.childSession === 'object') {
      if (hasAction || hasPipeline) {
        ctx.addIssue({ code: 'custom', path: ['childSession'], message: 'childSession cannot be combined with action or pipeline' });
      }
      return;
    }
    if (hasAction === hasPipeline) {
      ctx.addIssue({
        code: 'custom',
        message: 'newtype.act requires exactly one of action or pipeline',
        path: ['action'],
      });
    }
  });
}

const actCompletedOutputSchema = z.object({
  ok: z.boolean(),
  actionId: z.string().optional(),
  details: z.unknown().optional(),
  completedSteps: z.number().int().nonnegative().optional(),
  finalRev: z.number().int().nonnegative().optional(),
  code: z.string().optional(),
  failedStep: z.number().int().nonnegative().optional(),
  onFail: z.enum(['abort', 'fallback_next', 'yield_roi']).optional(),
  message: z.string().optional(),
  yieldRoi: z.unknown().optional(),
  /** Round61: main-session fallback marker for typed child-session refusals. */
  route: z.string().optional(),
  childSession: childSessionStatusSchema.optional(),
}).strict();

/** Round17: an act that exceeded the soft-degrade deadline keeps running in the background. */
const actBackgroundedOutputSchema = z.object({
  status: z.literal('backgrounded'),
  jobId: z.string().min(1),
  progress: z.record(z.string(), z.unknown()),
  elapsedMs: z.number().nonnegative(),
}).strict();

const actOutputSchema = z.union([actCompletedOutputSchema, actBackgroundedOutputSchema]);

const recallInputSchema = z.object({
  text: z.string().max(256).optional(),
  kind: z.string().max(128).optional(),
  sinceTs: z.number().optional(),
  untilTs: z.number().optional(),
  limit: z.number().int().positive().max(1000).optional(),
  offset: z.number().int().nonnegative().optional(),
  /** Optional semantic query vector; requires a configured available HybridRecallVectorIndex. */
  queryVector: z.array(z.number().finite()).min(1).max(HYBRID_RECALL_MAX_VECTOR_DIMENSION).optional(),
  /** #374 P-1c: optional W3C annotation selectors for durable document recall. */
  pinnedSpans: z.array(z.object({
    quoteExact: z.string().min(1).max(2048),
    prefix: z.string().max(512).optional(),
    suffix: z.string().max(512).optional(),
    startOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    endOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    pageIndex: z.number().int().nonnegative().max(0xffff_ffff).optional(),
    normFallback: z.object({
      x: z.number().finite().min(0).max(1),
      y: z.number().finite().min(0).max(1),
      w: z.number().finite().min(0).max(1),
      h: z.number().finite().min(0).max(1),
      baseline: z.number().finite().nonnegative().optional(),
      fontPx: z.number().finite().positive().optional(),
    }).strict().optional(),
  }).strict()).max(32).optional(),
}).strict();

const recallOutputSchema = z.object({
  entries: z.array(z.object({
    id: z.number(),
    ts: z.number(),
    kind: z.string(),
    text: z.string(),
    region: rectSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    reanchorStatus: z.enum(['exact', 'position', 'approximate', 'unresolved']).optional(),
  }).strict()),
}).strict();

/** Round40 ADR-9: MCP tool-result serialization modes. */
export type McpResultFormat = 'dual' | 'structured';

/**
 * Resolve the MCP result format for a single tool call. The environment is read
 * every time so tests (and restarts in the same process) can switch behavior
 * without rebinding tools. Unset and unknown values fall back to backward-
 * compatible dual serialization.
 */
export function resolveMcpResultFormat(): McpResultFormat {
  return process.env.NEWTYPE_MCP_RESULT_FORMAT === 'structured' ? 'structured' : 'dual';
}

export interface JsonToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Round40 ADR-9: dual (the default) preserves the legacy text block alongside
 * structuredContent. structured emits only structuredContent plus an empty
 * content array, so the same JSON value is neither serialized nor transmitted
 * twice.
 */
export function jsonToolResult(value: Record<string, unknown>): JsonToolResult {
  if (resolveMcpResultFormat() === 'structured') {
    // Keep the structured-only fast path free of any legacy text serialization.
    return { content: [], structuredContent: value };
  }
  let text: string;
  try {
    const serialized: unknown = JSON.stringify(value);
    if (typeof serialized !== 'string') throw new Error('result is not JSON serializable');
    text = serialized;
  } catch {
    // Never throw out of the result serializer or let internal error details leak:
    // replace an unserializable payload with a small, safe structured error result.
    const failure: Record<string, unknown> = {
      ok: false,
      code: 'RESULT_SERIALIZATION_FAILED',
      message: 'Tool result could not be serialized.',
    };
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(failure) }],
      structuredContent: failure,
      isError: true,
    };
  }
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: value,
  };
}

/** Local MCP tool paths covered by the non-blocking SLA observation. */
export type LocalSlaToolName = 'newtype.observe' | 'newtype.paint' | 'newtype.recall';

/**
 * One diagnostic timing sample from a local (non-long-poll) MCP tool path,
 * measured with the runtime InteractiveBudgetGuard clock. Observation only: it
 * never races, cancels, or alters the tool response.
 */
export interface LocalSlaObservation {
  readonly tool: LocalSlaToolName;
  readonly startedAt: number;
  readonly elapsedMs: number;
  /** LOCAL_OP_SLA_MS (50ms): the local in-memory fast-path budget. */
  readonly localSlaMs: number;
  readonly withinLocalSla: boolean;
  /** Runtime hard interactive SLA (10_000ms by default). */
  readonly hardSlaMs: number;
  readonly withinHardSla: boolean;
  /** Round55: only present when NEWTYPE_OBSERVE_PROFILE=1 for newtype.observe. */
  readonly spotlightMs?: number;
  readonly revisionsMs?: number;
  readonly assembleMs?: number;
  readonly clampMs?: number;
  readonly jsonToolResultMs?: number;
  /**
   * Paint only: preparePaint did not complete within the remaining hard SLA, so
   * the original unadapted operation was applied and dispatched instead.
   */
  readonly preparePaintTimedOut?: boolean;
  /** Legacy combined paint sink exceeded the remaining hard SLA; original op applied, sink stays in background. */
  readonly legacyPaintSinkTimedOut?: boolean;
}

/// Reserved out of an observe wait so the synchronous runtime.observe response
/// shaping always has headroom inside the 10s hard interactive SLA (ADR-15b).
export const OBSERVE_RESPONSE_RESERVE_MS = 250;

export interface NewtypeMcpServerOptions {
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly actionDriver?: RuntimeActionDriver;
  /** Round61: optional child-session host bridge; absent => child_session_not_wired. */
  readonly childSessionBridge?: ChildSessionBridge;
  /** Optional native side-effect sink for paint operations; the in-memory overlay remains the returned active set. */
  readonly paintSink?: (op: PaintOp) => Promise<PaintOp | void> | PaintOp | void;
  /**
   * Optional local-only preparation hook (anchor adaptation / adaptive style) that must
   * run before the overlay state is updated. When supplied, `paintSink` becomes a pure
   * fire-and-forget native dispatch and `newtype.paint` returns its slim ack without
   * waiting for the daemon round-trip while preserving FIFO order (issue #115).
   */
  readonly preparePaint?: (op: PaintOp) => Promise<PaintOp> | PaintOp;
  /** #73: optional resolver dependencies (search endpoint/fetch/cache) for inframe.paint.visualCitation. */
  readonly visualCitation?: VisualCitationResolveOptions;
  /** Optional zero-copy ROI capture hook used to materialize semantic portals as image patches. */
  readonly captureRoi?: (roi: Rect) => Promise<PaintImageSource> | PaintImageSource;
  /** #374 P-4: synthesize a clean backdrop patch over an already captured ROI. */
  readonly synthesizeBackdrop?: (
    image: PaintImageSource,
    bbox: Rect,
    textureTile: boolean,
  ) => Promise<BackdropSynthesisResult> | BackdropSynthesisResult;
  /**
   * #374 follow-up: optional T0 TileField background classification for a node
   * region. When omitted, node.peel asks runtime.tileFieldStatsForRegion().
   * Missing/invalid stats fall back to textureTile=false (solid/plane path).
   */
  readonly tileFieldStats?: (
    region: Rect,
  ) => T0TileFieldRegionStats | null | undefined | Promise<T0TileFieldRegionStats | null | undefined>;
  readonly maxToolInputElements?: number;
  /** Issue #114 Phase 2: dynamic act schema policy (defaults allow both). */
  readonly actPolicy?: ActPolicy;
  /** Physical-input sequence source used to preempt pipelines before each step and commit. */
  readonly inputSequence?: InputSequenceProvider;
  /** Latest scene candidates for the deterministic `uiaNameContains` expectation. */
  readonly getSceneCandidates?: () => readonly SceneCandidate[] | Promise<readonly SceneCandidate[]>;
  /** Local ROI-change observation hook; unavailable when omitted. */
  readonly roiChanged?: (step: PipelineStep, index: number) => boolean | Promise<boolean>;
  /** Optional bounded local ROI snapshot returned by `onFail: 'yield_roi'`. */
  readonly yieldRoi?: (context: PipelineYieldRoiContext) => PipelineYieldRoiExtra | Promise<PipelineYieldRoiExtra>;
  /** Optional quiet-window probe before a caller opts into controlled foreground input. */
  readonly inputGap?: (params: { quietForMs?: number; maxWaitMs?: number }) =>
    { readonly status: string; readonly ready?: boolean } | Promise<{ readonly status: string; readonly ready?: boolean }>;
  /**
   * Optional non-blocking SLA diagnostics observer for the local (non-long-poll)
   * observe/paint/recall paths. Timing comes from runtime.slaGuard's clock only;
   * this never races or blocks an operation and never changes a tool response.
   * Observer exceptions are swallowed so diagnostics cannot break a tool call.
   */
  readonly onLocalSlaObservation?: (observation: LocalSlaObservation) => void;
}

function observeLocalSla(
  runtime: NewtypeRuntime,
  tool: LocalSlaToolName,
  startedAt: number,
  observer: ((observation: LocalSlaObservation) => void) | undefined,
  diagnostics?: {
    readonly preparePaintTimedOut?: boolean;
    readonly legacyPaintSinkTimedOut?: boolean;
    readonly observeProfile?: ObserveProfileTimings;
    readonly jsonToolResultMs?: number;
  },
): void {
  if (!observer) return;
  const guard = runtime.slaGuard;
  const elapsedMs = guard.elapsedSince(startedAt);
  try {
    observer({
      tool,
      startedAt,
      elapsedMs,
      localSlaMs: LOCAL_OP_SLA_MS,
      withinLocalSla: guard.withinLocalSla(elapsedMs),
      hardSlaMs: guard.hardSlaMs,
      withinHardSla: !guard.exceedsHardSla(elapsedMs),
      ...(diagnostics?.preparePaintTimedOut ? { preparePaintTimedOut: true } : {}),
      ...(diagnostics?.legacyPaintSinkTimedOut ? { legacyPaintSinkTimedOut: true } : {}),
      ...(diagnostics?.observeProfile === undefined ? {} : {
        spotlightMs: diagnostics.observeProfile.spotlightMs,
        revisionsMs: diagnostics.observeProfile.revisionsMs,
        assembleMs: diagnostics.observeProfile.assembleMs,
        clampMs: diagnostics.observeProfile.clampMs,
        ...(diagnostics.jsonToolResultMs === undefined ? {} : { jsonToolResultMs: diagnostics.jsonToolResultMs }),
      }),
    });
  } catch {
    // Diagnostics must never change a tool response or mask the real failure.
  }
}

export type InputSequenceValue = number | { readonly sequence: number } | null | undefined;
export type InputSequenceProvider = () => InputSequenceValue | Promise<InputSequenceValue>;

export interface PipelineYieldRoiContext {
  readonly step: PipelineStep;
  readonly index: number;
  readonly reason: string;
}

export interface PipelineYieldRoiExtra {
  readonly rect?: Rect;
  readonly snapshot?: unknown;
}

export interface ActionPipelineOptions {
  readonly withPreview?: boolean;
  readonly nowTs?: number;
  readonly inputSequence?: InputSequenceProvider;
  readonly getSceneCandidates?: () => readonly SceneCandidate[] | Promise<readonly SceneCandidate[]>;
  readonly roiChanged?: (step: PipelineStep, index: number) => boolean | Promise<boolean>;
  readonly yieldRoi?: (context: PipelineYieldRoiContext) => PipelineYieldRoiExtra | Promise<PipelineYieldRoiExtra>;
  /** Round17: progress callback used to expose a backgrounded pipeline through observe. */
  readonly onProgress?: (progress: BackgroundJobProgress) => void;
  /**
   * Round22: cooperative abort for the whole pipeline. When aborted (interactive
   * hard-SLA SLA_TIMEOUT / cancel reason), awaiting steps stop immediately and
   * the active lane is unwound through the executor's lane-scoped preemption.
   */
  readonly signal?: AbortSignal;
  /**
   * Explicit rollback lane for the whole pipeline (a hwnd / child-session id, or a
   * caller-defined group such as 'flow-1'). Takes precedence over per-step targets.
   */
  readonly laneId?: LaneId;
  /** Optional per-step lane resolver; return undefined to fall back to target hwnd/session or the default lane. */
  readonly laneIdForStep?: (step: PipelineStep, index: number) => LaneId | undefined;
  /** Request-level target window hwnd; maps to the 'hwnd:<n>' lane when no explicit laneId is set. */
  readonly hwnd?: number;
  /** Request-level child-session id; maps to the 'childSession:<id>' lane when no explicit laneId is set. */
  readonly childSessionId?: LaneId;
}

function inputSequenceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof value === 'object') {
    const sequence = (value as { sequence?: unknown }).sequence;
    if (typeof sequence === 'number' && Number.isFinite(sequence)) return sequence;
  }
  return undefined;
}

async function readInputSequence(provider?: InputSequenceProvider): Promise<number | undefined> {
  if (!provider) return undefined;
  try {
    return inputSequenceNumber(await provider());
  } catch {
    // Older daemons lack layer1.inputSequence: degrade to no runtime preemption check.
    return undefined;
  }
}

function semanticCodeToken(raw: string): string | undefined {
  const normalized = raw.trim().toUpperCase().replace(/[.\-\s]+/g, '_');
  for (const code of ACT_ERROR_CODES) {
    if (normalized === code || normalized.includes(code)) return code;
  }
  if (normalized.includes('WINDOWTHOUSANDTHS') || normalized.includes('WINDOW_THOUSANDTHS') || normalized.includes('COORDINATE_OUT_OF_BOUNDS')) return 'COORDINATE_OUT_OF_BOUNDS';
  if (normalized.includes('TARGET_INVALID') || normalized.includes('TARGET_STALE')) return 'TARGET_STALE';
  if (normalized.includes('PERMISSION_DENIED')) return 'PERMISSION_DENIED';
  if (normalized === 'PREEMPTED' || normalized === 'INPUT_NACK' || normalized === 'INPUT_PREEMPTED'
    || normalized.includes('INPUT_NACK') || normalized.includes('INPUT_PREEMPTED')) return 'USER_ACTIVE';
  return undefined;
}

/** Map common driver/executor errors to a machine-readable strong semantic code. */
export function actErrorCodeFromError(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as {
    code?: unknown; message?: unknown; data?: unknown; cause?: unknown;
  };
  if (typeof record.code === 'string') {
    const mapped = semanticCodeToken(record.code);
    if (mapped) return mapped;
  }
  const data = record.data;
  if (typeof data === 'string') {
    const mapped = semanticCodeToken(data);
    if (mapped) return mapped;
  } else if (data && typeof data === 'object') {
    const dataRecord = data as Record<string, unknown>;
    for (const key of ['code', 'errorCode', 'reasonCode', 'kind', 'reason']) {
      const value = dataRecord[key];
      if (typeof value === 'string') {
        const mapped = semanticCodeToken(value);
        if (mapped) return mapped;
      }
    }
  }
  if (typeof record.message === 'string') {
    const mapped = semanticCodeToken(record.message);
    if (mapped) return mapped;
    if (/input\.nack|input\.preempt/i.test(record.message)) return 'USER_ACTIVE';
  }
  if (typeof record.code === 'string' && record.code.length > 0) return record.code;
  if (record.cause !== undefined) return actErrorCodeFromError(record.cause);
  return undefined;
}

/** Wrap a throwable driver error in ActError with a code prefix when a semantic code is known. */
export function normalizeActError(error: unknown): unknown {
  if (error instanceof ActError) return error;
  const code = actErrorCodeFromError(error);
  if (!code) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ActError(code, message.startsWith(code) ? message : `${code}: ${message}`);
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Stable pipeline failure code derived from an aborted signal (SLA_TIMEOUT, SLA_CANCELLED, ...). */
function abortSignalCode(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (typeof reason === 'string' && reason.trim().length > 0) return reason.trim();
  return 'ACTION_ABORTED';
}

function abortSignalError(signal: AbortSignal): ActError {
  const code = abortSignalCode(signal);
  return new ActError(code, `${code}: act pipeline aborted`);
}

function failedPipeline(
  runtime: NewtypeRuntime,
  code: string,
  message: string,
  completedSteps: number,
  failedStep: number,
  onFail: PipelineOnFail | undefined,
  yieldRoi?: PipelineFailure['yieldRoi'],
): PipelineFailure {
  return {
    ok: false,
    code,
    completedSteps,
    failedStep,
    ...(onFail !== undefined ? { onFail } : {}),
    message,
    finalRev: runtime.stateRevision,
    ...(yieldRoi ? { yieldRoi } : {}),
  };
}

function positiveHwnd(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(parsed)) return undefined;
  const hwnd = Math.trunc(parsed);
  return hwnd > 0 ? hwnd : undefined;
}

/** Canonical lane key for a target window: `hwnd:<n>` (same host-key convention as bridge.ts). */
export function hwndLaneId(hwnd: unknown): string | undefined {
  const value = positiveHwnd(hwnd);
  return value === undefined ? undefined : `hwnd:${value}`;
}

/** Canonical lane key for a #90 child session: `childSession:<id>`. */
export function childSessionLaneId(id: unknown): string | undefined {
  if (typeof id === 'number' && Number.isFinite(id)) return `childSession:${Math.trunc(id)}`;
  if (typeof id === 'string' && id.trim().length > 0) return `childSession:${id.trim()}`;
  return undefined;
}

/**
 * Infer the rollback lane from an action's target: explicit payload.laneId, then a
 * target window hwnd ('hwnd:<n>'), then a #90 child-session id ('childSession:<id>').
 * Undefined means the caller should use the default lane.
 */
export function actionLaneId(op: ActionOp): string | undefined {
  const payload = op.payload;
  if (!payload) return undefined;
  const explicit = payload.laneId;
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return String(explicit);
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim();
  for (const key of ['hwnd', 'targetHwnd', 'windowHwnd'] as const) {
    const lane = hwndLaneId(payload[key]);
    if (lane !== undefined) return lane;
  }
  for (const key of ['childSessionId', 'child_session_id'] as const) {
    const lane = childSessionLaneId(payload[key]);
    if (lane !== undefined) return lane;
  }
  return undefined;
}

/**
 * Resolve the rollback lane for one pipeline step. Priority: explicit pipeline lane,
 * per-step resolver, request target, payload target, then the default lane.
 */
export function pipelineStepLaneId(
  step: PipelineStep,
  index: number,
  options: Pick<ActionPipelineOptions, 'laneId' | 'laneIdForStep' | 'hwnd' | 'childSessionId'> = {},
): LaneId {
  const candidates: (LaneId | undefined)[] = [
    options.laneId,
    options.laneIdForStep ? options.laneIdForStep(step, index) : undefined,
    hwndLaneId(options.hwnd),
    childSessionLaneId(options.childSessionId),
    actionLaneId(step.action),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return DEFAULT_LANE_ID;
}

/** Execute in an explicit lane while keeping runtime.act's active-state gate and ledger entry. */
async function actInLane(
  runtime: NewtypeRuntime,
  action: ReversibleAction,
  withPreview: boolean,
  nowTs: number | undefined,
  laneId: LaneId | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const laneKey = typeof laneId === 'number' ? String(laneId) : laneId?.trim();
  if (laneKey === undefined || laneKey.length === 0 || laneKey === DEFAULT_LANE_ID) {
    await runtime.act(action, withPreview, nowTs, signal);
    return;
  }
  runtime.assertActive();
  await runtime.executor.execute(action, withPreview, laneId);
  runtime.ledger.append({
    ts: nowTs ?? Date.now(),
    kind: 'act',
    text: `${action.op.kind}: ${action.op.summary}`,
  });
}

/**
 * Bounded declarative pipeline runner (issue #114 Phase 2). Each step runs through
 * runtime.act -> ReversibleExecutor -> RuntimeActionDriver (trace + confirm flow).
 * Success intentionally returns only {ok, completedSteps, finalRev}.
 */
export async function runActionPipeline(
  runtime: NewtypeRuntime,
  actionDriver: RuntimeActionDriver,
  pipeline: readonly PipelineStep[],
  options: ActionPipelineOptions = {},
): Promise<PipelineSuccess | PipelineFailure> {
  if (pipeline.length === 0 || pipeline.length > 16) {
    return failedPipeline(runtime, 'INVALID_PIPELINE', 'pipeline must contain 1..16 steps', 0, 0, undefined);
  }
  const signal = options.signal;
  let abortListener: (() => void) | undefined;
  const abortPromise = signal === undefined ? undefined : new Promise<never>((_resolve, reject) => {
    abortListener = () => reject(abortSignalError(signal));
    if (signal.aborted) abortListener();
    else signal.addEventListener('abort', abortListener, { once: true });
  });
  // Aborting between awaits must never surface as an unhandled rejection.
  if (abortPromise !== undefined) void abortPromise.catch(() => undefined);
  const raceAbort = <T>(pending: Promise<T>): Promise<T> =>
    abortPromise === undefined ? pending : Promise.race([pending, abortPromise]);
  try {
  const baselineSequence = await readInputSequence(options.inputSequence);
  const baseline = baselineSequence;
  let completedSteps = 0;
  const reportProgress = (phase: string, currentStep?: number): void => {
    if (!options.onProgress) return;
    options.onProgress({
      phase,
      completedSteps,
      totalSteps: pipeline.length,
      percent: Math.round((completedSteps / pipeline.length) * 100),
      ...(currentStep !== undefined ? { currentStep } : {}),
    });
  };
  reportProgress('running', 0);

  let activeLaneId: LaneId | undefined;
  const abortFailure = async (index: number, onFail?: PipelineOnFail): Promise<PipelineFailure> => {
    const code = signal ? abortSignalCode(signal) : 'ACTION_ABORTED';
    reportProgress('aborted', index);
    let rollbackFailure: string | undefined;
    if (activeLaneId !== undefined) {
      try {
        // Existing executor lane-scoped preemption: bump this lane's generation so an
        // in-flight step cannot land after the abort, drop its queued work, and
        // unwind only this lane's committed stack (other lanes stay untouched).
        await runtime.executor.preemptLane(activeLaneId);
      } catch (error) {
        rollbackFailure = error instanceof Error ? error.message : String(error);
      }
    }
    const message = rollbackFailure === undefined
      ? `${code}: act pipeline aborted at step ${index}`
      : `${code}: act pipeline aborted at step ${index}; rollback failed: ${rollbackFailure}`;
    return failedPipeline(runtime, code, message, completedSteps, index, onFail);
  };

  const makeYield = async (step: PipelineStep, index: number, reason: string): Promise<PipelineFailure['yieldRoi']> => {
    let extra: PipelineYieldRoiExtra = {};
    if (options.yieldRoi) {
      try {
        extra = await options.yieldRoi({ step, index, reason }) ?? {};
      } catch {
        extra = {};
      }
    }
    return {
      kind: 'roi',
      bounded: true,
      step: index,
      reason,
      ...(extra.rect ? { rect: extra.rect } : {}),
      ...(extra.snapshot !== undefined ? { snapshot: extra.snapshot } : {}),
    };
  };

  for (let index = 0; index < pipeline.length; index += 1) {
    const step = pipeline[index]!;
    const onFail = step.onFail;
    reportProgress('step', index);
    if (signal?.aborted) return await abortFailure(index, onFail);
    // Pre-step physical-input check: any user activity aborts remaining work.
    if (baseline !== undefined) {
      let nowSeq: number | undefined;
      try {
        nowSeq = await raceAbort(readInputSequence(options.inputSequence));
      } catch (error) {
        if (signal?.aborted) return await abortFailure(index, onFail);
        throw error;
      }
      if (nowSeq !== undefined && nowSeq !== baseline) {
        return failedPipeline(runtime, 'USER_ACTIVE', `input.preempted before step ${index}`, completedSteps, index, onFail);
      }
    }

    // Every step is scoped to its own rollback lane (request laneId, per-step target
    // hwnd / child-session id, or the default lane). Never compare against, or unwind,
    // another lane's committed stack.
    const laneId = pipelineStepLaneId(step, index, options);
    activeLaneId = laneId;
    const committedBefore = runtime.executor.committedCountFor(laneId);
    let stepState: unknown;
    const checkSequence = async (phase: string): Promise<void> => {
      if (baseline === undefined) return;
      const nowSeq = await readInputSequence(options.inputSequence);
      if (nowSeq !== undefined && nowSeq !== baseline) {
        throw new ActError('USER_ACTIVE', `USER_ACTIVE: input.preempted ${phase}`);
      }
    };
    const guardedDriver: RuntimeActionDriver = {
      prepare: async (op) => {
        if (signal?.aborted) throw abortSignalError(signal);
        const state = await actionDriver.prepare(op);
        if (signal?.aborted) throw abortSignalError(signal);
        stepState = state;
        return state;
      },
      ...(actionDriver.preview
        ? { preview: async (op: ActionOp, state: unknown) => {
            if (signal?.aborted) throw abortSignalError(signal);
            await checkSequence('before preview');
            if (signal?.aborted) throw abortSignalError(signal);
            await actionDriver.preview!(op, state);
          } }
        : {}),
      commit: async (op, state) => {
        if (signal?.aborted) throw abortSignalError(signal);
        await checkSequence('before commit');
        if (signal?.aborted) throw abortSignalError(signal);
        await actionDriver.commit(op, state);
        // Abort during commit: fail before the executor can push this step onto the lane.
        if (signal?.aborted) throw abortSignalError(signal);
      },
      rollback: async (op, state) => {
        await actionDriver.rollback(op, state);
      },
    };

    try {
      await raceAbort(actInLane(
        runtime,
        createDriverBackedAction(step.action, guardedDriver),
        options.withPreview ?? false,
        options.nowTs ?? Date.now(),
        laneId,
        signal,
      ));
      if (signal?.aborted) throw abortSignalError(signal);
    } catch (error) {
      if (signal?.aborted) return await abortFailure(index, onFail);
      const code = actErrorCodeFromError(error) ?? 'ACTION_FAILED';
      const message = error instanceof Error ? error.message : String(error);
      if (code === 'USER_ACTIVE' || onFail === undefined || onFail === 'abort') {
        return failedPipeline(runtime, code, message, completedSteps, index, onFail);
      }
      if (onFail === 'fallback_next') continue;
      const yieldRoi = await makeYield(step, index, message);
      return failedPipeline(runtime, code, message, completedSteps, index, onFail, yieldRoi);
    }

    if (step.expect) {
      reportProgress('waiting_expectation', index);
      try {
      const expect = step.expect;
      const timeoutMs = expect.timeoutMs ?? 0;
      const deadline = Date.now() + timeoutMs;
      let matched = false;
      let reason = 'expectation failed';
      let preempted = false;
      for (;;) {
        if (signal?.aborted) throw abortSignalError(signal);
        if (baseline !== undefined) {
          const nowSeq = await raceAbort(readInputSequence(options.inputSequence));
          if (nowSeq !== undefined && nowSeq !== baseline) {
            preempted = true;
            break;
          }
        }
        matched = true;
        if (expect.uiaNameContains !== undefined) {
          let candidates: readonly SceneCandidate[] = [];
          try {
            candidates = options.getSceneCandidates
              ? await raceAbort(Promise.resolve(options.getSceneCandidates()))
              : runtime.latestSceneCandidates();
          } catch (error) {
            if (signal?.aborted) throw abortSignalError(signal);
            candidates = [];
          }
          const needle = expect.uiaNameContains.toLowerCase();
          const found = candidates.some((candidate) =>
            candidate.label.toLowerCase().includes(needle)
            || (typeof candidate.text === 'string' && candidate.text.toLowerCase().includes(needle)));
          if (!found) {
            matched = false;
            reason = `uiaNameContains(${JSON.stringify(expect.uiaNameContains)}) not found`;
          }
        }
        if (matched && expect.roiChanged !== undefined) {
          if (!options.roiChanged) {
            matched = false;
            reason = 'roiChanged unavailable (no local hook configured)';
          } else {
            let changed = false;
            try {
              changed = (await raceAbort(Promise.resolve(options.roiChanged(step, index)))) === true;
            } catch (error) {
              if (signal?.aborted) throw abortSignalError(signal);
              changed = false;
            }
            if (changed !== expect.roiChanged) {
              matched = false;
              reason = `roiChanged expected ${String(expect.roiChanged)} but observed ${String(changed)}`;
            }
          }
        }
        if (matched) break;
        if (Date.now() >= deadline) break;
        await raceAbort(delayMs(Math.max(1, Math.min(25, deadline - Date.now()))));
      }
      if (preempted) {
        return failedPipeline(runtime, 'USER_ACTIVE', `USER_ACTIVE: input.preempted while waiting for step ${index}`, completedSteps, index, onFail);
      }
      if (!matched) {
        const effectiveOnFail = onFail ?? 'abort';
        if (effectiveOnFail === 'fallback_next') continue;
        if (effectiveOnFail === 'yield_roi') {
          const yieldRoi = await makeYield(step, index, reason);
          return failedPipeline(runtime, 'YIELD_ROI', reason, completedSteps, index, effectiveOnFail, yieldRoi);
        }
        // Abort: best-effort rollback of the just-committed reversible step, scoped to
        // this step's lane. rollbackLane unwinds the whole lane when this step is its
        // only content; if the lane already held earlier commits, pop only this step
        // so unrelated earlier lane work is not collateral damage.
        let rollbackFailure: string | undefined;
        try {
          if (runtime.executor.committedCountFor(laneId) > committedBefore) {
            if (committedBefore === 0) await runtime.executor.rollbackLane(laneId);
            else await runtime.executor.rollbackLast(laneId);
          } else if (stepState !== undefined) {
            await actionDriver.rollback(step.action, stepState);
          }
        } catch (rollbackError) {
          rollbackFailure = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        }
        return failedPipeline(
          runtime,
          'EXPECTATION_FAILED',
          rollbackFailure ? `${reason}; rollback failed: ${rollbackFailure}` : reason,
          completedSteps,
          index,
          effectiveOnFail,
        );
      }
      } catch (error) {
        if (signal?.aborted) return await abortFailure(index, onFail);
        throw error;
      }
    }
    completedSteps += 1;
    reportProgress('step_completed', index);
  }
  reportProgress('completed', pipeline.length - 1);
  return { ok: true, completedSteps, finalRev: runtime.stateRevision };
  } finally {
    if (signal !== undefined && abortListener !== undefined) signal.removeEventListener('abort', abortListener);
  }
}

/**
 * Round22: single-action counterpart of the pipeline abort wiring. Awaiting a slow
 * driver call is interrupted by the act AbortSignal; the active lane is preempted
 * (generation bump + lane-scoped rollback) so a late commit cannot land.
 */
async function actInLaneAbortable(
  runtime: NewtypeRuntime,
  actionDriver: RuntimeActionDriver,
  op: ActionOp,
  withPreview: boolean,
  nowTs: number | undefined,
  laneId: LaneId | undefined,
  signal: AbortSignal,
): Promise<void> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortSignalError(signal));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  void aborted.catch(() => undefined);
  try {
    await Promise.race([
      actInLane(runtime, createDriverBackedAction(op, actionDriver), withPreview, nowTs, laneId, signal),
      aborted,
    ]);
    if (signal.aborted) throw abortSignalError(signal);
  } catch (error) {
    if (signal.aborted) {
      try {
        await runtime.executor.preemptLane(laneId ?? DEFAULT_LANE_ID);
      } catch {
        // Preserve the abort failure; lane rollback diagnostics are best effort here.
      }
    }
    throw normalizeActError(error);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Round44: buildActInputSchema() is rebuilt for every stateless HTTP request and
 * costs ~1ms; only the two resolved capability flags change its shape. Cache
 * the schema (and its memoized JSON Schema) per resolved flag pair; the map is
 * bounded at four entries and resolveActPolicy still runs per call so env
 * changes are observed exactly like before.
 */
const actInputSchemaCache = new Map<string, ReturnType<typeof buildActInputSchema>>();
function cachedActInputSchema(policy: ActPolicy | undefined): ReturnType<typeof buildActInputSchema> {
  const resolved = resolveActPolicy(policy ?? {});
  const key = `${resolved.allowForeground ? 1 : 0}:${resolved.allowSystemInput ? 1 : 0}`;
  let schema = actInputSchemaCache.get(key);
  if (schema === undefined) {
    schema = memoizeStandardJsonSchema(buildActInputSchema(policy));
    actInputSchemaCache.set(key, schema);
  }
  return schema;
}

// ---------------------------------------------------------------------------
// Round61 child-session control + lane guards (never a fifth MCP primitive).
// ---------------------------------------------------------------------------

/** Return the id suffix of a canonical childSession:<id> lane, else undefined. */
export function childSessionLaneTarget(laneId: LaneId | undefined): string | undefined {
  if (typeof laneId !== 'string') return undefined;
  const trimmed = laneId.trim();
  if (!trimmed.startsWith('childSession:')) return undefined;
  return trimmed.slice('childSession:'.length).trim();
}

function asChildSessionStatus(value: unknown): ChildSessionStatus | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return typeof (value as { phase?: unknown }).phase === 'string'
    ? value as ChildSessionStatus
    : undefined;
}

/** Idle/terminal statuses are omitted from observe; only a live attempt/session adds tokens. */
export function childSessionObserveVisible(status: ChildSessionStatus | undefined): status is ChildSessionStatus {
  if (!status) return false;
  return status.sessionAttached || status.phase === 'launching' || status.phase === 'active' || status.phase === 'degraded';
}

async function readChildSessionStatus(bridge: ChildSessionBridge): Promise<ChildSessionStatus> {
  const legacy = bridge as ChildSessionBridge & { status?: () => Promise<ChildSessionStatus> };
  const getter = typeof bridge.getStatus === 'function'
    ? bridge.getStatus.bind(bridge)
    : typeof legacy.status === 'function' ? legacy.status.bind(bridge) : undefined;
  if (!getter) throw new Error('child-session bridge has no status method');
  const status = asChildSessionStatus(await getter());
  if (!status) throw new Error('child-session bridge returned malformed status');
  return status;
}

async function readChildSessionForObserve(bridge: ChildSessionBridge): Promise<ChildSessionStatus | undefined> {
  try {
    if (typeof bridge.observeState === 'function') {
      const status = asChildSessionStatus(await bridge.observeState());
      return childSessionObserveVisible(status) ? status : undefined;
    }
    if (typeof bridge.getStatus === 'function' || typeof (bridge as { status?: unknown }).status === 'function') {
      const status = await readChildSessionStatus(bridge);
      return childSessionObserveVisible(status) ? status : undefined;
    }
  } catch {
    // Observation must stay read-only/best-effort even when the host bridge is down.
  }
  return undefined;
}

function normalizeChildSessionControlResult(raw: unknown, fallbackCode: string): ChildSessionControlResult {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Partial<ChildSessionControlResult> & { phase?: unknown };
    if (typeof record.ok === 'boolean') {
      const status = asChildSessionStatus(record.status);
      return {
        ok: record.ok,
        ...(typeof record.code === 'string' ? { code: record.code } : {}),
        ...(typeof record.message === 'string' ? { message: record.message } : {}),
        ...(status ? { status } : {}),
        ...(typeof record.changed === 'boolean' ? { changed: record.changed } : {}),
      };
    }
    const status = asChildSessionStatus(record);
    if (status) return { ok: true, status };
  }
  return { ok: false, code: fallbackCode, message: 'child-session bridge returned no recognisable result' };
}

type ChildSessionControlCommand =
  | { readonly kind: 'launch'; readonly optIn: ChildSessionLaunchOptIn; readonly actionId?: string }
  | { readonly kind: 'stop'; readonly reason?: string; readonly actionId?: string };

async function runChildSessionControl(
  command: ChildSessionControlCommand,
  bridge: ChildSessionBridge | undefined,
): Promise<Record<string, unknown>> {
  if (!bridge || (command.kind === 'launch' ? typeof bridge.launch !== 'function' : typeof bridge.stop !== 'function')) {
    return {
      ok: false, code: 'child_session_not_wired', route: 'main_session_uia',
      message: 'No ChildSessionBridge is configured; no host child session was launched or stopped.',
    };
  }
  try {
    const raw = command.kind === 'launch'
      ? await bridge.launch!(command.optIn)
      : await bridge.stop!(command.reason !== undefined ? { reason: command.reason } : undefined);
    const result = normalizeChildSessionControlResult(raw, command.kind === 'launch' ? 'child_session_launch_failed' : 'child_session_stop_failed');
    if (!result.ok) {
      return {
        ok: false,
        code: result.code ?? (command.kind === 'launch' ? 'child_session_launch_failed' : 'child_session_stop_failed'),
        message: result.message ?? 'child-session control failed',
        route: 'main_session_uia',
        ...(result.status ? { childSession: result.status } : {}),
      };
    }
    return {
      ok: true,
      ...(command.actionId ? { actionId: command.actionId } : {}),
      ...(result.status ? { childSession: result.status } : {}),
      ...(command.kind === 'stop' && result.changed !== undefined ? { details: { changed: result.changed } } : {}),
    };
  } catch (error) {
    return {
      ok: false, code: 'child_session_rpc_failed', route: 'main_session_uia',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function denyChildSessionLanes(
  lanes: readonly (LaneId | undefined)[],
  bridge: ChildSessionBridge | undefined,
): Promise<Record<string, unknown> | undefined> {
  const targets = [...new Set(lanes.map((lane) => childSessionLaneTarget(lane)).filter((id): id is string => id !== undefined))];
  if (targets.length === 0) return undefined;
  if (!bridge) {
    return {
      ok: false, code: 'child_session_not_wired', route: 'main_session_uia',
      message: 'No ChildSessionBridge is configured; child-session lanes stay on main_session_uia.',
    };
  }
  let status: ChildSessionStatus;
  try {
    status = await readChildSessionStatus(bridge);
  } catch (error) {
    return {
      ok: false, code: 'child_session_status_unavailable', route: 'main_session_uia',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (status.phase !== 'active' || !status.sessionAttached || typeof status.sessionId !== 'number' || !Number.isInteger(status.sessionId)) {
    return {
      ok: false, code: 'child_session_lane_not_active', route: 'main_session_uia',
      message: 'childSessionId lanes require phase active with an attached, matching session; staying on main_session_uia.',
      details: { phase: status.phase, sessionId: status.sessionId, requested: targets },
    };
  }
  const mismatch = targets.find((target) => target !== String(status.sessionId));
  if (mismatch !== undefined) {
    return {
      ok: false, code: 'child_session_lane_mismatch', route: 'main_session_uia',
      message: 'childSessionId lane does not match the active child session id: ' + mismatch,
      details: { phase: status.phase, sessionId: status.sessionId, requested: mismatch },
    };
  }
  return undefined;
}


/** Mounts the four universal Newtype primitives onto an official MCP server instance. */
export function registerNewtypeMcpTools(
  server: McpServer,
  runtime: NewtypeRuntime,
  options: NewtypeMcpServerOptions = {},
): void {
  const actionDriver = options.actionDriver ?? new UnsupportedRuntimeActionDriver();
  // Issue #114 Phase 2: capability policy shapes the model-visible act JSON Schema.
  const actInputSchema = cachedActInputSchema(options.actPolicy);
  // Serialized native paint dispatch queue (issue #115): concurrent newtype.paint calls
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

  /**
   * #374 P-4: real runtime peel entry. `node.peel` is a local UI action and must
   * never be sent to the native reversible action executor. Resolve the target
   * LivingNode's screen bbox, capture a padded ROI, synthesize its clean backdrop
   * through native `bg_sampler::synthesize_clean_backdrop`, then paint the opaque
   * replacement patch through the normal ordered paint sink.
   *
   * textureTile precedence: explicit payload (textureTile/isTextureTile, true or
   * false) > T0 TileField region classification > safe fallback false. The T0
   * path only supplies a routing hint; unavailable stats never fabricate pixels
   * or a texture result.
   */
  const executeNodePeel = async (op: ActionOp, nowTs: number): Promise<Record<string, unknown>> => {
    assertSpatialActionPermitted(runtime, op);
    const payload = (op.payload ?? {}) as Record<string, unknown>;
    const payloadNodeId = typeof payload.nodeId === 'string' && payload.nodeId.length > 0 ? payload.nodeId : undefined;
    const targetNodeId = op.target?.nodeId ?? payloadNodeId;
    if (targetNodeId === undefined) throw new Error('node.peel requires nodeId (target.nodeId or payload.nodeId)');
    if (payloadNodeId !== undefined && op.target !== undefined && payloadNodeId !== op.target.nodeId) {
      throw new Error('node.peel payload.nodeId must match target.nodeId');
    }
    const node = runtime.spatialObjects.get(targetNodeId, nowTs);
    if (node === undefined) throw new Error(`node.peel target node not found: ${targetNodeId}`);
    if (options.captureRoi === undefined || options.synthesizeBackdrop === undefined) {
      throw new Error('node.peel requires captureRoi and synthesizeBackdrop wiring');
    }
    // #374 follow-up: explicit payload flags win; otherwise derive from the T0
    // TileField classification of the node's screen region; unavailable stats
    // safely fall back to the solid/plane path (never invent a texture result).
    const explicitTextureTile = readNodePeelTextureTileOverride(payload);
    let tileFieldStats: T0TileFieldRegionStats | null | undefined;
    if (explicitTextureTile === undefined) {
      try {
        tileFieldStats = options.tileFieldStats
          ? await options.tileFieldStats(node.box)
          : runtime.tileFieldStatsForRegion(node.box);
      } catch {
        tileFieldStats = null; // a classification source failure must not break peeling
      }
    }
    const textureDecision = resolveNodePeelTextureTile({
      ...(explicitTextureTile !== undefined ? { explicit: explicitTextureTile } : {}),
      stats: tileFieldStats,
    });
    const textureTile = textureDecision.textureTile;
    // The periodic-texture path needs its 128px context margin; the solid/plane
    // ring path needs only the 8px sampling ring. Round outward to integer pixels.
    const margin = textureTile ? 128 : 8;
    const left = Math.floor(node.box.x - margin);
    const top = Math.floor(node.box.y - margin);
    const right = Math.ceil(node.box.x + node.box.width + margin);
    const bottom = Math.ceil(node.box.y + node.box.height + margin);
    const roi: Rect = { x: left, y: top, width: right - left, height: bottom - top };
    if (!(roi.width > 0 && roi.height > 0)) throw new Error('node.peel target has an empty bbox');
    const image = await options.captureRoi(roi);
    if (image.format !== 'bgra8') throw new Error(`node.peel capture must be bgra8, got ${image.format}`);
    const bbox: Rect = {
      x: Math.round(node.box.x - image.originX),
      y: Math.round(node.box.y - image.originY),
      width: Math.round(node.box.width),
      height: Math.round(node.box.height),
    };
    if (bbox.x < 0 || bbox.y < 0 || bbox.width <= 0 || bbox.height <= 0
      || bbox.x + bbox.width > image.width || bbox.y + bbox.height > image.height) {
      throw new Error('node.peel target bbox lies outside the captured ROI');
    }
    const result = await options.synthesizeBackdrop(image, bbox, textureTile);
    if (result.width !== bbox.width || result.height !== bbox.height) {
      throw new Error('node.peel synthesis patch does not match the target bbox');
    }
    const summary = { method: result.method, width: result.width, height: result.height };
    if (result.shared === undefined) {
      // GhostSlotFallback has no synthesized pixels. Do not paint a fake image patch.
      return {
        peeled: false, nodeId: targetNodeId, ...summary, reason: 'ghost_slot_fallback',
        textureTile, textureTileSource: textureDecision.source, textureTileReason: textureDecision.reason,
      };
    }
    const paintId = typeof payload.paintId === 'string' && payload.paintId.length > 0
      ? payload.paintId
      : `peel:${targetNodeId}`;
    const parameters: Record<string, number | string | boolean> = {
      peelOf: targetNodeId,
      peelTextureTile: textureTile,
      peelTextureTileSource: textureDecision.source,
      backdropMethod: result.method,
      backdropRmse255: result.rmse255,
      backdropInlierRate: result.inlierRate,
      backdropAutocorrPeak: result.autocorrPeak,
      backdropElapsedUs: result.elapsedUs,
      ...(result.periodPx === undefined ? {} : {
        backdropPeriodX: result.periodPx[0],
        backdropPeriodY: result.periodPx[1],
      }),
    };
    const peelPaint = {
      op: 'upsert',
      id: paintId,
      rect: { ...node.box },
      kind: 'image_patch',
      content: `clean backdrop (${result.method})`,
      image: result.shared,
      semantics: { role: 'annotation', sourceObjectId: targetNodeId, parameters },
      ...(typeof payload.zIndex === 'number' && Number.isFinite(payload.zIndex) ? { zIndex: payload.zIndex } : {}),
      ...(typeof payload.ttlMs === 'number' && Number.isFinite(payload.ttlMs) && payload.ttlMs > 0 ? { ttlMs: payload.ttlMs } : {}),
    } as PaintUpsertOp;
    const sunk = await dispatchPaintToSink(peelPaint as PaintOp);
    runtime.paint((sunk ?? peelPaint) as PaintOp, nowTs);
    runtime.ledger.append({ ts: nowTs, kind: 'node_peel', text: `${op.kind}: ${op.summary}`, metadata: payload });
    return {
      peeled: true,
      nodeId: targetNodeId,
      paintId,
      ...summary,
      textureTile,
      textureTileSource: textureDecision.source,
      textureTileReason: textureDecision.reason,
      ...(result.periodPx === undefined ? {} : { periodPx: [...result.periodPx] }),
    };
  };

  server.registerTool(
    'newtype.observe',
    {
      title: 'Observe desktop focus and attention context',
      description: 'Resolve gaze/pointer/deictic attention and a token-budgeted three-ring spotlight (fovea/parafovea/periphery, default viewMode). Pass sinceRev from the previous rev to omit unchanged fields; showDiff returns only changed UIA nodes with stable handles; viewMode full returns complete PaintOps. waitForVoiceMs/waitForUiEventMs are explicit opt-in long-polls (recommended default under 10_000 ms); only the local, non-long-poll path is sampled against the interactive SLA.',
      inputSchema: memoizeStandardJsonSchema(observeInputSchema),
      outputSchema: memoizeStandardJsonSchema(observeOutputSchema),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      assertMcpInputBounds(args);
      // Round39 ADR-8: sample the local-SLA start before any explicit wait. Without the
      // explicit long-poll escape, each requested wait is clamped to the remaining hard
      // SLA; longPoll:true or NEWTYPE_ALLOW_LONG_POLL=1 keeps the requested wait up to
      // the existing 30_000 ms schema maximum.
      const startedAt = runtime.slaGuard.now();
      const requestedWaitMs = args.waitForVoiceMs ?? 0;
      const requestedUiWaitMs = args.waitForUiEventMs ?? 0;
      const allowLongPoll = args.longPoll === true || process.env.NEWTYPE_ALLOW_LONG_POLL === '1';
      let waitMs = requestedWaitMs;
      let uiWaitMs = requestedUiWaitMs;
      if (!allowLongPoll && (waitMs > 0 || uiWaitMs > 0)) {
        // Keep headroom for the synchronous runtime.observe shaping that follows the
        // wait (ADR-15b): clamp to the remaining hard SLA minus a fixed reserve.
        const remainingMs = Math.max(0, runtime.slaGuard.remainingHardMs(startedAt) - OBSERVE_RESPONSE_RESERVE_MS);
        waitMs = Math.min(waitMs, remainingMs);
        uiWaitMs = Math.min(uiWaitMs, remainingMs);
      }
      // MCP is request/response, so the voice trigger itself is exposed as an explicit
      // local long-poll. The native connector has already long-polled Layer 1; this wait
      // only bridges the final runtime→agent handoff without any cloud/API cost.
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
      const {
        waitForVoiceMs: _waitForVoiceMs,
        waitForUiEventMs: _waitForUiEventMs,
        longPoll: _longPoll,
        ...request
      } = args;
      const runtimeResult = runtime.observe(request);
      const observedChildSession = runtimeResult.childSession === undefined && options.childSessionBridge !== undefined
        ? await readChildSessionForObserve(options.childSessionBridge)
        : undefined;
      const result: ObserveResult = observedChildSession === undefined
        ? runtimeResult
        : { ...runtimeResult, childSession: observedChildSession };
      const observeProfile = runtime.takeObserveProfileTimings();
      // Long-poll waits are explicit opt-ins: only the local, non-long-poll path
      // (including a wait clamped down to zero by the hard SLA) is sampled so
      // deliberate waiting is never mistaken for SLA drift.
      const localObservePath = waitMs === 0 && uiWaitMs === 0;
      if (localObservePath && observeProfile !== null) {
        // Round55 NEWTYPE_OBSERVE_PROFILE=1: measure only the serialization/schema
        // projection tail, then attach it beside the existing SLA sample. Default
        // (profile off) keeps the exact prior order: sample then jsonToolResult.
        const jsonStart = performance.now();
        const jsonResult = jsonToolResult(result as unknown as Record<string, unknown>);
        const jsonToolResultMs = performance.now() - jsonStart;
        observeLocalSla(runtime, 'newtype.observe', startedAt, options.onLocalSlaObservation, {
          observeProfile,
          jsonToolResultMs,
        });
        return jsonResult;
      }
      if (localObservePath) {
        observeLocalSla(runtime, 'newtype.observe', startedAt, options.onLocalSlaObservation);
      }
      return jsonToolResult(result as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'newtype.paint',
    {
      title: 'Paint a transparent click-through desktop overlay',
      description: 'Apply an upsert/remove/clear_all overlay operation and return a slim ack: { ok, id, rev, activeCount } (id omitted for clear_all).',
      inputSchema: memoizeStandardJsonSchema(paintInputSchema),
      outputSchema: memoizeStandardJsonSchema(paintOutputSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      assertMcpInputBounds(args);
      const { op, nowTs, trace } = args;
      validatePaintInputShape(op);
      const visualCitationRequest = (args as { readonly visualCitation?: VisualCitationRequest }).visualCitation;
      // Issue #105/#121: each paint call owns an explicit interaction pin carried through
      // the async continuation (including the fire-and-forget native sink) so concurrent
      // paints cannot attribute dispatch timing to each other's trace.
      const interactionId = `paint:${randomUUID()}`;
      const startedAt = runtime.slaGuard.now();
      return runtime.traces.runInInteraction(interactionId, async () => {
      runtime.traces.beginInteraction(interactionId);
      if (trace) runtime.traces.annotateLatestModelTiming(trace, undefined, interactionId);
      let paintOp = op as PaintOp;
      // #374 P-1b: reject stale node epoch before mutating/dispatching overlay state.
      if (paintOp.op === 'upsert' && paintOp.target !== undefined) {
        try {
          runtime.verifyNodeTarget(paintOp.target);
        } catch (error) {
          if (error instanceof StaleNodeError) {
            throw new Error(JSON.stringify(error.toPayload()));
          }
          throw error;
        }
      }
      if (visualCitationRequest !== undefined) {
        try {
          paintOp = await resolveVisualCitationPaintOp(paintOp, visualCitationRequest, options.visualCitation);
        } catch (error) {
          const code = error instanceof VisualCitationError ? error.code : 'VISUAL_CITATION_FAILED';
          const message = error instanceof Error ? error.message : String(error);
          throw new Error('visualCitation failed [' + code + ']: ' + message);
        }
      }
      paintOp = await finalizePaintOpForDispatch(runtime, paintOp, nowTs);
      const preparePaint = options.preparePaint;
      if (preparePaint) {
        // Round39 ADR-8: preparePaint is the only unbounded async step before the
        // paint ack. Bound it by the remaining hard SLA; a timeout visibly degrades
        // to the original unadapted operation (same fast-path apply + sink dispatch).
        const remainingMs = runtime.slaGuard.remainingHardMs(startedAt);
        const preparedOutcome = await withDeadline(
          () => preparePaint(paintOp),
          remainingMs,
          { clock: runtime.slaGuard.clock },
        );
        const preparePaintTimedOut = preparedOutcome.status === 'timed_out';
        if (preparePaintTimedOut) {
          console.warn(`[newtype.mcp] preparePaint exceeded the remaining hard SLA (${remainingMs}ms); applying the raw paint op`);
        }
        const prepared = preparedOutcome.status === 'completed'
          ? (preparedOutcome.value ?? paintOp)
          : paintOp;
        const ack = runtime.paintFast(prepared, nowTs);
        // Native dispatch is ordered but does not block the model's ack.
        void dispatchPaintToSink(prepared).catch(() => {});
        observeLocalSla(runtime, 'newtype.paint', startedAt, options.onLocalSlaObservation, {
          ...(preparePaintTimedOut ? { preparePaintTimedOut: true } : {}),
        });
        return jsonToolResult(ack as unknown as Record<string, unknown>);
      }
      // Legacy combined sink (adapt + dispatch): await it so the runtime receives the
      // adapted op, then apply via the zero-copy fast path and return the slim ack.
      // ADR-15a: bound that wait by the remaining hard SLA; on timeout apply the
      // original op and leave the already-started sink in the background (withDeadline
      // keeps a rejection handler) so the ack can never hang on a wedged native call.
      const remainingMs = runtime.slaGuard.remainingHardMs(startedAt);
      const sinkPromise = dispatchPaintToSink(paintOp);
      const sinkOutcome = await withDeadline(sinkPromise, remainingMs, { clock: runtime.slaGuard.clock });
      const legacyTimedOut = sinkOutcome.status === 'timed_out';
      if (legacyTimedOut) {
        console.warn(`[newtype.mcp] legacy paint sink exceeded the remaining hard SLA (${remainingMs}ms); applying the raw paint op`);
      }
      const effectiveOp = (
        sinkOutcome.status === 'completed' ? (sinkOutcome.value ?? paintOp) : paintOp
      ) as PaintOp;
      const ack = runtime.paintFast(effectiveOp, nowTs);
      observeLocalSla(runtime, 'newtype.paint', startedAt, options.onLocalSlaObservation, {
        ...(legacyTimedOut ? { legacyPaintSinkTimedOut: true } : {}),
      });
      return jsonToolResult(ack as unknown as Record<string, unknown>);
      });
    },
  );

  server.registerTool(
    'newtype.act',
    {
      title: 'Execute a reversible desktop action',
      description: 'Execute a JSON-described action through the confirm_writes fail-closed reversible executor.',
      inputSchema: actInputSchema,
      outputSchema: memoizeStandardJsonSchema(actOutputSchema),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (args) => {
      assertMcpInputBounds(args);
      const { action, pipeline, withPreview, nowTs, trace, inputGap, laneId, hwnd, childSessionId } = args as unknown as {
        action?: ActionOp; pipeline?: PipelineStep[]; withPreview?: boolean; nowTs?: number;
        trace?: z.infer<typeof modelTimingHintSchema>;
        foreground?: boolean; systemInput?: boolean; inputGap?: { quietForMs?: number; maxWaitMs?: number };
        laneId?: LaneId; hwnd?: number; childSessionId?: LaneId;
      };
      const childSessionInput = (args as unknown as { childSession?: unknown }).childSession;
      const acceptUnverifiedSku = (args as unknown as { acceptUnverifiedSku?: unknown }).acceptUnverifiedSku === true;
      if (childSessionInput !== undefined && typeof childSessionInput === 'object') {
        const nested = childSessionInput as {
          op?: unknown;
          optIn?: { childSession?: unknown; acceptUnverifiedSku?: unknown };
          childSession?: unknown;
          acceptUnverifiedSku?: unknown;
          reason?: unknown;
        };
        if (nested.op === 'launch') {
          const optedIn = nested.optIn?.childSession === true || nested.childSession === true;
          if (!optedIn) {
            return jsonToolResult({
              ok: false, code: 'child_session_opt_in_required', route: 'main_session_uia',
              message: 'childSession.launch requires explicit optIn.childSession: true; no launch was attempted.',
            });
          }
          const optIn = {
            childSession: true as const,
            acceptUnverifiedSku: nested.optIn?.acceptUnverifiedSku === true || nested.acceptUnverifiedSku === true || acceptUnverifiedSku,
          };
          return jsonToolResult(await runChildSessionControl({ kind: 'launch', optIn }, options.childSessionBridge));
        }
        if (nested.op === 'stop') {
          return jsonToolResult(await runChildSessionControl({
            kind: 'stop',
            ...(typeof nested.reason === 'string' ? { reason: nested.reason } : {}),
          }, options.childSessionBridge));
        }
        return jsonToolResult({
          ok: false, code: 'child_session_invalid_action', route: 'main_session_uia',
          message: 'childSession.op must be launch or stop.',
        });
      }
      if (action?.kind === 'childSession.launch' || action?.kind === 'childSession.stop') {
        if (action.kind === 'childSession.launch') {
          const explicitChildSessionOptIn = childSessionInput === true || action.payload?.childSession === true;
          if (!explicitChildSessionOptIn) {
            return jsonToolResult({
              ok: false, code: 'child_session_opt_in_required', route: 'main_session_uia',
              message: 'childSession.launch requires explicit childSession: true; no launch was attempted.',
            });
          }
          const acceptUnverifiedSkuValue = acceptUnverifiedSku || action.payload?.acceptUnverifiedSku === true;
          const optIn = { childSession: true as const, acceptUnverifiedSku: acceptUnverifiedSkuValue };
          return jsonToolResult(await runChildSessionControl({ kind: 'launch', optIn, actionId: action.id }, options.childSessionBridge));
        }
        const reason = typeof action.payload?.reason === 'string' ? action.payload.reason : undefined;
        return jsonToolResult(await runChildSessionControl({
          kind: 'stop',
          ...(reason !== undefined ? { reason } : {}),
          actionId: action.id,
        }, options.childSessionBridge));
      }
      const requestLaneId = laneId ?? hwndLaneId(hwnd) ?? childSessionLaneId(childSessionId);
      // Pre-scan every effective lane before any driver/executor call. A pipeline's
      // step 1 must never be reached after a forbidden child lane in step 2.
      const guardLanes: Array<LaneId | undefined> = pipeline !== undefined
        ? pipeline.map((step, index) => pipelineStepLaneId(step, index, requestLaneId === undefined ? {} : { laneId: requestLaneId }))
        : action !== undefined
          ? [requestLaneId ?? actionLaneId(action)]
          : requestLaneId !== undefined ? [requestLaneId] : [];
      const childLaneDenied = await denyChildSessionLanes(guardLanes, options.childSessionBridge);
      if (childLaneDenied) return jsonToolResult(childLaneDenied);
      if (action?.kind.startsWith('spatial.') && guardLanes.some((lane) => childSessionLaneTarget(lane) !== undefined)) {
        return jsonToolResult({
          ok: false, code: 'child_session_lane_unsupported_action', route: 'main_session_uia',
          message: 'spatial.* actions bypass the action pipeline and cannot target a child-session lane; staying on main_session_uia.',
        });
      }
      const interactionId = `act:${randomUUID()}`;
      const progress: BackgroundJobProgress = pipeline !== undefined
        ? { phase: 'running', completedSteps: 0, totalSteps: pipeline.length, percent: 0 }
        : { phase: 'running', completedSteps: 0, totalSteps: 1, percent: 0 };
      const reportProgress = (patch: BackgroundJobProgress): void => {
        Object.assign(progress, patch);
      };
      // Round22: one controller per act. The background-job tracker aborts it with
      // SLA_TIMEOUT at the hard deadline (or the cancel reason), and the pipeline /
      // single-action execution boundary cooperatively stops and unwinds its lane.
      const abortController = new AbortController();
      const execute = async (): Promise<Record<string, unknown>> => runtime.traces.runInInteraction(interactionId, async () => {
      runtime.traces.beginInteraction(interactionId);
      if (trace) runtime.traces.annotateLatestModelTiming(trace, undefined, interactionId);
      if (inputGap) {
        // Only consumed when the caller explicitly opts into a controlled foreground
        // fallback. A busy/active quiet-window returns strong code USER_ACTIVE before
        // any action bytes are dispatched (issue #114 Phase 2).
        const gap = options.inputGap ? await options.inputGap(inputGap) : undefined;
        if (!gap) {
          return { ok: false, code: 'FOREGROUND_REQUIRED', message: 'inputGap provider unavailable' };
        }
        if (gap.status !== 'READY' || gap.ready === false) {
          return { ok: false, code: 'USER_ACTIVE', message: `inputGap ${gap.status}` };
        }
      }
      if (pipeline !== undefined) {
        for (const step of pipeline) {
          validateWindowThousandthsAction(step.action);
        }
        const result = await runActionPipeline(runtime, actionDriver, pipeline, {
          ...(withPreview !== undefined ? { withPreview } : {}),
          ...(nowTs !== undefined ? { nowTs } : {}),
          ...(requestLaneId !== undefined ? { laneId: requestLaneId } : {}),
          ...(options.inputSequence ? { inputSequence: options.inputSequence } : {}),
          ...(options.getSceneCandidates ? { getSceneCandidates: options.getSceneCandidates } : {}),
          ...(options.roiChanged ? { roiChanged: options.roiChanged } : {}),
          ...(options.yieldRoi ? { yieldRoi: options.yieldRoi } : {}),
          signal: abortController.signal,
          onProgress: reportProgress,
        });
        return result as unknown as Record<string, unknown>;
      }
      if (!action) throw new ActError('INVALID_ACTION', 'newtype.act requires exactly one of action or pipeline');
      const op = action as ActionOp;
      // #374 P-1b: reject stale node epoch before executing any action.
      if (op.target !== undefined) {
        try {
          runtime.verifyNodeTarget(op.target);
        } catch (error) {
          if (error instanceof StaleNodeError) {
            throw new Error(JSON.stringify(error.toPayload()));
          }
          throw error;
        }
      }
      validateWindowThousandthsAction(op);
      let details: unknown;
      const localFamily = localDataActionFamily(op.kind);
      if (localFamily !== null) {
        // #237/#156 local state operations share the same read_only gate as spatial.*
        // local actions; they never reach the native reversible executor.
        assertSpatialActionPermitted(runtime, op);
        details = applyLocalDataAction(runtime, op, nowTs ?? Date.now());
        runtime.ledger.append({
          ts: nowTs ?? Date.now(),
          kind: 'local_state_act',
          text: `${op.kind}: ${op.summary}`,
          metadata: op.payload,
        });
      } else if (op.kind === 'node.peel') {
        // #374 P-4: local UI peel, never sent to the native ActionExecutor.
        details = await executeNodePeel(op, nowTs ?? Date.now());
      } else if (op.kind.startsWith('spatial.')) {
        // Issue #117: spatial.* bypasses the reverse executor, so the runtime state and
        // permission policy must be enforced here before captureRoi or any mutation.
        assertSpatialActionPermitted(runtime, op);
        const payload = op.payload ?? {};
        const hostKey = typeof payload.hostKey === 'string' ? payload.hostKey : 'screen';
        const branch = typeof payload.branch === 'string' ? payload.branch : undefined;
        if (op.kind === 'spatial.commit') {
          const label = typeof payload.label === 'string' ? payload.label : 'spatial commit';
          const result = runtime.commitSpatialWorkspace(hostKey, branch, label, nowTs);
          if (result === null) throw new Error('spatial.commit requires a valid branch name');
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
          if (workspace === null) throw new Error('spatial.mount requires a valid branch name');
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
          // queue as newtype.paint. Calling paintSink directly bypassed the queue and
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
        try {
          await actInLaneAbortable(
            runtime,
            actionDriver,
            op,
            withPreview ?? false,
            nowTs,
            requestLaneId ?? actionLaneId(op),
            abortController.signal,
          );
        } catch (error) {
          throw normalizeActError(error);
        }
      }
      reportProgress({ phase: 'completed', completedSteps: progress.totalSteps ?? 1, percent: 100 });
      return { ok: true, actionId: action.id, ...(details === undefined ? {} : { details }) };
      });
      const startedAt = runtime.slaGuard.now();
      const outcome = await runtime.slaGuard.race(execute(), startedAt);
      if (outcome.status === 'completed') return jsonToolResult(outcome.value);
      // Round17: the soft-degrade deadline passed but the operation is still running.
      // Adopt it visibly instead of hanging or faking early truncation; observe surfaces
      // its progress and completion (no new top-level MCP tool).
      const jobId = runtime.backgroundJobs.adopt(outcome.pending, {
        label: pipeline !== undefined ? 'act.pipeline' : 'act',
        startedAt,
        progress,
        abortController,
      });
      const job = runtime.backgroundJobs.get(jobId);
      return jsonToolResult({
        status: 'backgrounded',
        jobId,
        progress: job?.progress ?? progress,
        elapsedMs: outcome.elapsedMs,
      });
    },
  );

  server.registerTool(
    'newtype.recall',
    {
      title: 'Recall temporal and spatial interaction history',
      description: 'Query the local recall ledger by text, kind, time range, and limit.',
      inputSchema: memoizeStandardJsonSchema(recallInputSchema),
      outputSchema: memoizeStandardJsonSchema(recallOutputSchema),
      annotations: { readOnlyHint: true },
    },
    async (query) => {
      assertMcpInputBounds(query);
      const startedAt = runtime.slaGuard.now();
      // ADR-15c: recall is a synchronous local ledger read. A timer/race around a
      // sync call cannot preempt it (the event loop cannot fire mid-stack), so we
      // deliberately add no fake withDeadline/race wrapper. The bounded Round39 SLA
      // observation below still records every call, including those past the hard SLA.
      const entries = [...runtime.recall(query)];
      observeLocalSla(runtime, 'newtype.recall', startedAt, options.onLocalSlaObservation);
      return jsonToolResult({ entries });
    },
  );
}

export function createNewtypeMcpServer(
  runtime: NewtypeRuntime,
  options: NewtypeMcpServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: options.serverName ?? 'newtype-runtime',
      version: options.serverVersion ?? '2.0.0',
    },
    {
      capabilities: { tools: {} },
      ...(options.maxToolInputElements !== undefined
        ? { maxToolInputElements: options.maxToolInputElements }
        : {}),
    },
  );
  registerNewtypeMcpTools(server, runtime, options);
  return server;
}

const MCP_JSON_SCHEMA_PARAMS = { target: 'draft-2020-12' } as const;

function warmStandardJsonSchema(schema: unknown, io: 'input' | 'output'): void {
  try {
    const std = (schema as { readonly '~standard'?: { readonly jsonSchema?: Record<string, ((params?: unknown) => unknown) | undefined> } } | undefined)?.['~standard'];
    const derive = std?.jsonSchema?.[io];
    if (typeof derive === 'function') derive(MCP_JSON_SCHEMA_PARAMS);
  } catch {
    // Prewarm is advisory only: it must never break server startup.
  }
}

async function warmStandardSchemaValidate(schema: unknown, value: unknown): Promise<void> {
  try {
    const validate = (schema as { readonly '~standard'?: { readonly validate?: (input: unknown) => unknown } } | undefined)?.['~standard']?.validate;
    if (typeof validate === 'function') await validate(value);
  } catch {
    // Validation mismatch here is irrelevant: this is a best-effort JIT warm-up.
  }
}

/**
 * #374 MCP latency: stateless HTTP builds a fresh McpServer per request. The zod
 * -> JSON Schema conversions and SDK wire schemas are process-wide memoized pure
 * caches; warm them (plus one throwaway runtime observe/recall path) before the
 * listener returns so the first initialize/tools/list/newtype.observe after
 * 'listening' does not pay the lazy setup charged to the first real request.
 * Best-effort only: warm-up failures never block or alter server startup.
 */
export async function prewarmNewtypeMcpPaths(
  runtime: NewtypeRuntime,
  options: NewtypeMcpServerOptions = {},
): Promise<void> {
  try { preloadSchemas(); } catch { /* prewarm is best-effort */ }
  try {
    const warmServer = createNewtypeMcpServer(runtime, options);
    const tools = (warmServer as unknown as {
      _registeredTools?: Record<string, { inputSchema?: unknown; outputSchema?: unknown }>;
    })._registeredTools ?? {};
    for (const tool of Object.values(tools)) {
      warmStandardJsonSchema(tool.inputSchema, 'input');
      warmStandardJsonSchema(tool.outputSchema, 'output');
    }
  } catch { /* prewarm is best-effort */ }
  const warm = new NewtypeRuntime();
  try {
    await warm.start();
    const warmObserve = warm.observe({});
    warm.observe({});
    const warmRecall = { entries: [...warm.recall({ limit: 1 })] };
    jsonToolResult(warmObserve as unknown as Record<string, unknown>);
    await warmStandardSchemaValidate(observeInputSchema, {});
    await warmStandardSchemaValidate(observeOutputSchema, warmObserve);
    await warmStandardSchemaValidate(recallInputSchema, {});
    await warmStandardSchemaValidate(recallOutputSchema, warmRecall);
  } catch { /* prewarm is best-effort */ }
  finally {
    try { await warm.stop(); } catch { /* prewarm is best-effort */ }
  }
}

async function prewarmNewtypeMcpHttpEndpoint(url: string): Promise<void> {
  const warmRequests: Record<string, unknown>[] = [
    {
      jsonrpc: '2.0', id: 0, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'newtype-startup-prewarm', version: '1.0.0' } },
    },
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  ];
  for (const body of warmRequests) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      await response.arrayBuffer();
    } catch {
      return; // advisory only; never fail or delay server start on a warm miss
    }
  }
}

async function startRuntimeIfNeeded(runtime: NewtypeRuntime, manageRuntime: boolean): Promise<boolean> {
  if (!manageRuntime) return false;
  if (runtime.getState() === 'STOPPED') {
    await runtime.start();
    return true;
  }
  return false;
}

export interface NewtypeMcpStdioServerHandle {
  readonly server: McpServer;
  readonly transport: StdioServerTransport;
  close(): Promise<void>;
}

/** Serves the four primitives over official MCP stdio transport. */
export async function startNewtypeMcpStdioServer(
  runtime: NewtypeRuntime,
  options: NewtypeMcpServerOptions & {
    readonly manageRuntime?: boolean;
    readonly input?: Readable;
    readonly output?: Writable;
  } = {},
): Promise<NewtypeMcpStdioServerHandle> {
  const startedHere = await startRuntimeIfNeeded(runtime, options.manageRuntime ?? true);
  const server = createNewtypeMcpServer(runtime, options);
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

export interface NewtypeMcpHttpServerOptions extends NewtypeMcpServerOptions {
  /** Literal IPv4 loopback bind address. Defaults to 127.0.0.1; port defaults to ephemeral. */
  readonly host?: string;
  readonly port?: number;
  readonly path?: `/${string}`;
  readonly legacy?: 'stateless' | 'reject';
  readonly responseMode?: 'auto' | 'sse' | 'json';
  readonly manageRuntime?: boolean;
  /** Warm MCP schema/JIT caches before returning so the first request after listen is not cold. Default true. */
  readonly prewarm?: boolean;
  readonly maxRequestBodySize?: number;
  /** Round70: local persistent settings source; defaults to ~/.newtype/settings.json. */
  readonly settingsStore?: NewtypeSettingsStore;
  /** Round70: in-memory status snapshot for the settings page (no hot-path RPC). */
  readonly getSettingsRuntimeStatus?: NewtypeSettingsStatusProvider;
  /** #237: optional native ambient typing client mirrored when the settings page toggles ambientTyping. */
  readonly ambientTypingClient?: NewtypeAmbientTypingControlClient;
  /** #237: optional callback alternative to ambientTypingClient (takes precedence). */
  readonly onAmbientTypingChanged?: (enabled: boolean) => void | Promise<void>;
  /** #342/#374: EyeTrax calibration service; defaults to the real probe-backed service. */
  readonly eyetraxCalibration?: EyetraxCalibrationService;
}

export interface NewtypeMcpHttpServerHandle {
  readonly server: NodeHttpServer;
  readonly mcpHandler: McpHttpHandler;
  readonly host: string;
  readonly port: number;
  readonly path: `/${string}`;
  readonly url: string;
  /** Round70: on-demand loopback settings page URL (never auto-opened). */
  readonly settingsUrl: string;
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
export async function startNewtypeMcpHttpServer(
  runtime: NewtypeRuntime,
  options: NewtypeMcpHttpServerOptions = {},
): Promise<NewtypeMcpHttpServerHandle> {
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
  const shouldPrewarm = options.prewarm !== false;
  if (shouldPrewarm) await prewarmNewtypeMcpPaths(runtime, options);
  const mcpHandler = createMcpHandler(() => createNewtypeMcpServer(runtime, options), {
    legacy: options.legacy ?? 'stateless',
    ...(options.responseMode ? { responseMode: options.responseMode } : {}),
    ...(options.maxRequestBodySize ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
  });
  const nodeHandler = toNodeHandler(mcpHandler, {
    ...(options.maxRequestBodySize ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
  });
  const settingsStore = options.settingsStore ?? new NewtypeSettingsStore({ env: process.env });
  const eyetraxCalibration = options.eyetraxCalibration ?? createEyetraxCalibrationService();
  const getSettingsRuntimeStatus: NewtypeSettingsStatusProvider = options.getSettingsRuntimeStatus ?? (() => {
    const state = runtime.getState();
    return {
      daemon: {
        state,
        health: state === 'ACTIVE' ? 'active' : 'inactive',
        detail: 'runtime lifecycle state (daemon RPC health not polled on page load)',
      },
      activeOverlays: runtime.overlay.activeCount(),
      activeOverlaysSampledAt: Date.now(),
      webMv3Bridge: runtime.webMv3BridgeStatus(),
      recentSla: [],
    };
  });

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const requestUrl = new URL(req.url ?? '/', `http://${host}`);
        const pathname = requestUrl.pathname;
        const isMcpRoute = pathname === path;
        const isSettingsRoute = pathname === '/settings'
          || pathname === '/api/settings'
          || pathname === '/api/status'
          || isEyetraxCalibrationApiPath(pathname)
          || (pathname === '/' && path !== '/');
        if (!isMcpRoute && !isSettingsRoute) {
          writeJsonError(res, 404, 'not_found');
          return;
        }
        if (!isStrictIPv4LoopbackAuthority(req.headers.host ?? '')) {
          writeJsonError(res, 403, 'forbidden_host');
          return;
        }
        if (isSettingsRoute) {
          if (!isSameOriginSettingsRequest(req)) {
            writeJsonError(res, 403, 'forbidden_origin');
            return;
          }
          await handleNewtypeSettingsRequest(req, res, {
            store: settingsStore,
            mcpPath: path,
            mcpHost: host,
            mcpToolNames: UNIVERSAL_MCP_TOOL_NAMES,
            getMcpEndpoint: () => {
              const bound = server.address();
              const boundPort = bound && typeof bound !== 'string' ? bound.port : port;
              return `http://${host}:${boundPort}${path}`;
            },
            getRuntimeStatus: getSettingsRuntimeStatus,
            ...(options.ambientTypingClient !== undefined ? { ambientTypingClient: options.ambientTypingClient } : {}),
            ...(options.onAmbientTypingChanged !== undefined ? { onAmbientTypingChanged: options.onAmbientTypingChanged } : {}),
            eyetraxCalibration,
          });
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
  const url = `http://${host}:${address.port}${path}`;
  if (shouldPrewarm) await prewarmNewtypeMcpHttpEndpoint(url);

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
    eyetraxCalibration.dispose();
    await mcpHandler.close();
    if (startedHere) await runtime.stop();
  };

  return {
    server,
    mcpHandler,
    host,
    port: address.port,
    path,
    url,
    settingsUrl: `http://${host}:${address.port}/settings`,
    close,
  };
}
