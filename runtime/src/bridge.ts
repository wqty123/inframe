import { randomUUID } from 'node:crypto';
import { createServer, type Server as NodeHttpServer } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { McpServer, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { AttentionEngine } from './attention.js';
import { OverlaySurfaceManager } from './overlay.js';
import { ReversibleExecutor } from './executor.js';
import { InMemoryRecallLedger, type RecallLedger } from './ledger.js';
import { SpatialObjectGraph } from './spatial.js';
import type {
  ActionOp,
  ConfirmWriteHandler,
  ObserveRequest,
  ObserveResult,
  PaintOp,
  PermissionMode,
  RecallEntry,
  RecallQuery,
  ReversibleAction,
  SceneCandidate,
} from './types.js';

export type RuntimeState = 'STOPPED' | 'STARTING' | 'ACTIVE' | 'PAUSED' | 'STOPPING';

/**
 * Strict loopback validation for local MCP Streamable HTTP bridges.
 * Explicitly validates 4 IPv4 octets in 127.0.0.0/8 so domains like `127.evil.com`
 * are rejected.
 */
/** Strict dotted-quad IPv4 loopback validation: exactly 4 decimal octets in 127.0.0.0/8. */
export function isStrictIPv4LoopbackHost(hostname: string): boolean {
  const parts = hostname.trim().split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

export function isStrictLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  return isStrictIPv4LoopbackHost(h);
}

export function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser stdio/CLI clients omit Origin
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isStrictLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export interface InframeRuntimeOptions {
  readonly permissionMode?: PermissionMode;
  readonly onConfirmWrite?: ConfirmWriteHandler;
  readonly ledger?: RecallLedger;
  /** If true, `stop()` closes the provided ledger; defaults to false for externally owned ledgers. */
  readonly ownsLedger?: boolean;
}

/**
 * Unified Inframe v2 Runtime exposing the 4 universal primitives (`observe`, `paint`,
 * `act`, `recall`) to any Agent via MCP / ACP.
 */
export class InframeRuntime {
  readonly attention = new AttentionEngine();
  readonly overlay = new OverlaySurfaceManager();
  readonly executor: ReversibleExecutor;
  readonly ledger: RecallLedger;
  readonly spatialObjects = new SpatialObjectGraph();

  private readonly ownsLedger: boolean;
  private sceneCandidates: readonly SceneCandidate[] = [];
  private visualSamples: readonly import('./types.js').VisualSample[] = [];
  private state: RuntimeState = 'STOPPED';
  private sessionToken: string | null = null;

  constructor(options: InframeRuntimeOptions = {}) {
    this.executor = new ReversibleExecutor({
      permissionMode: options.permissionMode ?? 'confirm_writes',
      onConfirmWrite: options.onConfirmWrite,
    });
    this.ledger = options.ledger ?? new InMemoryRecallLedger();
    this.ownsLedger = options.ownsLedger ?? options.ledger === undefined;
  }

  getState(): RuntimeState {
    return this.state;
  }

  getSessionToken(): string | null {
    return this.sessionToken;
  }

  async start(): Promise<void> {
    if (this.state !== 'STOPPED') {
      throw new Error(`Cannot start InframeRuntime from state ${this.state}`);
    }
    this.state = 'STARTING';
    this.sessionToken = `inframe_${randomUUID()}`;
    this.state = 'ACTIVE';
  }

  pause(): void {
    if (this.state === 'ACTIVE') this.state = 'PAUSED';
  }

  resume(): void {
    if (this.state === 'PAUSED') this.state = 'ACTIVE';
  }

  async stop(): Promise<void> {
    if (this.state === 'STOPPED' || this.state === 'STOPPING') return;
    this.state = 'STOPPING';
    try {
      this.overlay.clear();
      this.attention.reset();
      await this.executor.preemptAndRollbackAll();
      if (this.ownsLedger) {
        this.ledger.close();
      }
    } finally {
      this.sessionToken = null;
      this.state = 'STOPPED';
    }
  }

  /** Replace the current native scene candidate snapshot used when callers do not pass explicit candidates. */
  ingestSceneCandidates(candidates: readonly SceneCandidate[]): void {
    this.sceneCandidates = [...candidates];
    this.spatialObjects.updateFromCandidates(candidates);
  }

  /** Cache daemon-side paper/background measurements for adaptive rendering decisions. */
  ingestVisualSamples(samples: readonly import('./types.js').VisualSample[]): void {
    this.visualSamples = [...samples];
  }

  private assertActive(): void {
    if (this.state !== 'ACTIVE') {
      throw new Error(`InframeRuntime is not ACTIVE (current state: ${this.state})`);
    }
  }

  /** Primitive 1: `inframe.observe` */
  observe(req: ObserveRequest = {}, nowTs = Date.now()): ObserveResult {
    this.assertActive();
    if (req.intent) {
      this.attention.bindUtterance(req.intent, req.spokenTs ?? nowTs);
    }
    const focus = this.attention.resolveFocus(nowTs, req.candidates ?? this.sceneCandidates);
    if (req.intent) {
      this.ledger.append({
        ts: nowTs,
        kind: 'observe',
        text: req.intent,
        ...(focus.resolvedCandidate ? { region: focus.resolvedCandidate.box } : {}),
      });
    }
    return {
      ts: nowTs,
      focus,
      ...(req.intent ? { intent: req.intent } : {}),
      activeOverlays: this.overlay.listActive(nowTs),
      recentSignalsCount: this.attention.recentSignalsCount,
      spatialObjects: this.spatialObjects.listActive(nowTs),
      visualSamples: this.visualSamples,
    };
  }

  /** Primitive 2: `inframe.paint` */
  paint(op: PaintOp, nowTs = Date.now()): readonly PaintOp[] {
    this.assertActive();
    const active = this.overlay.apply(op, nowTs);
    this.spatialObjects.updateFromPaint(op, nowTs);
    return active;
  }

  /** Primitive 3: `inframe.act` */
  async act(action: ReversibleAction, withPreview = false, nowTs = Date.now()): Promise<void> {
    this.assertActive();
    await this.executor.execute(action, withPreview);
    this.ledger.append({
      ts: nowTs,
      kind: 'act',
      text: `${action.op.kind}: ${action.op.summary}`,
    });
  }

  /** Primitive 4: `inframe.recall` */
  recall(query: RecallQuery): readonly RecallEntry[] {
    this.assertActive();
    if (query.kind === 'spatial_object') {
      const needle = query.text?.toLowerCase();
      return this.spatialObjects.listActive(query.untilTs ?? Date.now())
        .filter((object) => !needle || object.label.toLowerCase().includes(needle) || object.objectId.toLowerCase().includes(needle))
        .filter((object) => (query.sinceTs ?? 0) <= object.lastSeenTs)
        .slice(0, query.limit ?? 100)
        .map((object) => {
          let numericId = 0;
          for (const char of object.objectId) numericId = (numericId * 31 + char.charCodeAt(0)) | 0;
          return {
            id: Math.abs(numericId),
            ts: object.lastSeenTs,
            kind: object.kind,
            text: object.label,
            region: object.box,
            metadata: object as unknown as Record<string, unknown>,
          };
        });
    }
    return this.ledger.query(query);
  }
}

export const UNIVERSAL_MCP_TOOL_NAMES = [
  'inframe.observe',
  'inframe.paint',
  'inframe.act',
  'inframe.recall',
] as const;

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
}).strict();

const observeOutputSchema = z.object({
  ts: z.number(),
  focus: z.object({
    ts: z.number(),
    pointer: pointSchema.nullable(),
    gaze: z.object({
      x: z.number(),
      y: z.number(),
      confidence: z.number(),
      sigmaPx: z.number(),
      dwellMs: z.number(),
    }).strict().nullable(),
    resolvedCandidate: sceneCandidateSchema.nullable(),
    deicticRefs: z.array(deicticRefSchema),
  }).strict(),
  intent: z.string().optional(),
  activeOverlays: z.array(z.unknown()),
  recentSignalsCount: z.number(),
  spatialObjects: z.array(z.unknown()).optional(),
  visualSamples: z.array(z.unknown()).optional(),
}).strict();

const rgbSchema = z.tuple([z.number().int().min(0).max(255), z.number().int().min(0).max(255), z.number().int().min(0).max(255)]);
const overlayStyleSchema = z.object({
  backgroundRgb: rgbSchema.optional(),
  textRgb: rgbSchema.optional(),
  accentRgb: rgbSchema.optional(),
}).strict();

const paintAnchorSchema = z.object({
  hwnd: z.number().int().positive(),
  rect: rectSchema,
  coordinateSpace: z.enum(['clientPixels', 'clientNormalized']).optional(),
  scrollXRatio: z.number().min(0).max(1).optional(),
  scrollYRatio: z.number().min(0).max(1).optional(),
}).strict();

const paintOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('upsert'),
    id: z.string().min(1),
    rect: rectSchema,
    kind: z.enum(['text', 'callout', 'outline', 'image_patch']),
    content: z.string(),
    zIndex: z.number().optional(),
    ttlMs: z.number().positive().optional(),
    createdAt: z.number().optional(),
    anchor: paintAnchorSchema.optional(),
    style: overlayStyleSchema.optional(),
  }).strict(),
  z.object({
    op: z.literal('remove'),
    id: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('clear_all'),
  }).strict(),
]);

const paintInputSchema = z.object({
  op: paintOpSchema,
  nowTs: z.number().nonnegative().optional(),
}).strict();

const paintOutputSchema = z.object({
  activeOverlays: z.array(paintOpSchema),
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
}).strict();

const actOutputSchema = z.object({
  ok: z.literal(true),
  actionId: z.string(),
}).strict();

const recallInputSchema = z.object({
  text: z.string().optional(),
  kind: z.string().optional(),
  sinceTs: z.number().optional(),
  untilTs: z.number().optional(),
  limit: z.number().int().positive().max(1000).optional(),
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
  readonly maxToolInputElements?: number;
}

/** Mounts the four universal Inframe primitives onto an official MCP server instance. */
export function registerInframeMcpTools(
  server: McpServer,
  runtime: InframeRuntime,
  options: InframeMcpServerOptions = {},
): void {
  const actionDriver = options.actionDriver ?? new UnsupportedRuntimeActionDriver();

  server.registerTool(
    'inframe.observe',
    {
      title: 'Observe desktop focus and attention context',
      description: 'Resolve gaze/pointer/deictic attention, active overlay state, and optional caller-supplied scene candidates.',
      inputSchema: observeInputSchema,
      outputSchema: observeOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const result = runtime.observe(args);
      return jsonToolResult(result as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'inframe.paint',
    {
      title: 'Paint a transparent click-through desktop overlay',
      description: 'Apply an upsert/remove/clear_all overlay operation and return the active overlay set.',
      inputSchema: paintInputSchema,
      outputSchema: paintOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ op, nowTs }) => {
      const sunk = options.paintSink ? await options.paintSink(op as PaintOp) : undefined;
      const effectiveOp = (sunk ?? op) as PaintOp;
      const activeOverlays = runtime.paint(effectiveOp, nowTs);
      return jsonToolResult({ activeOverlays: [...activeOverlays] });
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
    async ({ action, withPreview, nowTs }) => {
      const op = action as ActionOp;
      await runtime.act(createDriverBackedAction(op, actionDriver), withPreview ?? false, nowTs);
      return jsonToolResult({ ok: true, actionId: action.id });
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
