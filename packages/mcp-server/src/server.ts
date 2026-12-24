/**
 * Inframe's MCP business layer: tool registry, permission-mode gating and the
 * host `confirmWrite` confirmation gate.
 *
 * Transport, JSON-RPC framing, schema validation, initialization and
 * cancellation are delegated to the official MCP TypeScript SDK v2
 * (`@modelcontextprotocol/server`). This module only builds an SDK `McpServer`
 * from Inframe's tool registrations and wraps each handler with the
 * permission / confirmation policy.
 */
import {
  McpServer,
  fromJsonSchema,
  type CallToolResult,
  type JsonSchemaType,
  type ServerContext,
} from '@modelcontextprotocol/server';
import {
  CORE_MCP_TOOL_SPECS,
  isToolAllowedUnderMode,
  requiresWriteConfirmation,
  type InframeMcpToolSpec,
  type McpPermissionMode,
} from './tools.js';

export type McpRequestId = string | number;

export type McpToolContext = {
  /** JSON-RPC id of the `tools/call` request, or null when invoked out of band. */
  readonly requestId: McpRequestId | null;
  readonly permissionMode: McpPermissionMode;
  /** Aborted by the SDK when the peer cancels this request. */
  readonly signal: AbortSignal;
};

export type McpToolHandler = (
  args: Record<string, unknown>,
  ctx: McpToolContext,
) => unknown | Promise<unknown>;

export type McpJsonSchema = {
  readonly type: 'object';
  readonly properties?: Record<string, unknown>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly [key: string]: unknown;
};

export type McpToolRegistration = {
  readonly spec: InframeMcpToolSpec;
  readonly inputSchema: McpJsonSchema;
  readonly handler: McpToolHandler;
};

export type McpContentBlock = { readonly type: 'text'; readonly text: string };

/** Shape of an MCP `tools/call` result (subset used by inframe). */
export type McpCallToolResult = {
  readonly content: readonly McpContentBlock[];
  readonly isError?: boolean;
};

export type McpServerInfo = { readonly name: string; readonly version: string };

/**
 * Handed to the host `confirmWrite` gate before a non-read-only tool executes
 * under `confirm_writes`.
 */
export type McpWriteConfirmationRequest = {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly requestId: McpRequestId | null;
  readonly permissionMode: 'confirm_writes';
};

export type McpWriteConfirmationHandler = (
  request: McpWriteConfirmationRequest,
) => boolean | Promise<boolean>;

export type InframeMcpServerOptions = {
  /** `read_only` (default) blocks every non-read-only tool with an explicit error. */
  readonly permissionMode?: McpPermissionMode;
  readonly serverInfo?: McpServerInfo;
  /** Optional usage notes surfaced to the client in the `initialize` result. */
  readonly instructions?: string;
  /** Diagnostics sink. Must never be stdout while serving stdio. Defaults to a no-op. */
  readonly logger?: (line: string) => void;
  /**
   * Host confirmation gate for `confirm_writes`. Called before every
   * non-read-only tool call; only a strict `true` executes the tool. A missing
   * handler, `false`, any other return value or a thrown error denies the call
   * (fail-closed).
   */
  readonly confirmWrite?: McpWriteConfirmationHandler;
};

type StoredTool = {
  registration: McpToolRegistration;
  /** False for placeholder stubs that are expected to be replaced by the host. */
  wired: boolean;
};

export class McpToolError extends Error {
  readonly code: string;
  readonly data?: unknown;

  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
    this.data = data;
  }
}

const DEFAULT_SERVER_INFO: McpServerInfo = { name: 'inframe', version: '0.2.0-draft' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringifyToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output === undefined) return 'null';
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

function toolErrorResult(payload: Record<string, unknown>): McpCallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: payload }) }], isError: true };
}

function formatLogArgs(args: readonly unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return arg.stack ?? arg.message;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
}

/** Error thrown internally when the SDK reports the request as cancelled. */
function requestCancelledError(id: McpRequestId | null, name: string): McpToolError {
  return new McpToolError('INFRAME_REQUEST_CANCELLED', `Request cancelled (${String(id)}/${name})`, {
    tool: name,
    requestId: id,
  });
}

/**
 * Inframe MCP business layer: tool registry + permission / confirmation gate.
 *
 * Transport-agnostic: {@link createSdkServer} builds a fresh official SDK
 * `McpServer` (used per stdio connection or per HTTP request by the SDK
 * transports), and {@link callTool} executes one tool call through the gate.
 *
 * Tool execution is gated by `permissionMode` through
 * `isToolAllowedUnderMode`: read-only tools always run, write tools are
 * rejected with an `isError` result (`INFRAME_PERMISSION_DENIED`) unless the
 * host opted into `confirm_writes` / `full_access`. Under `confirm_writes`
 * every write additionally needs a `confirmWrite` handler that resolves to
 * exactly `true`; otherwise the call is denied fail-closed
 * (`INFRAME_CONFIRMATION_UNAVAILABLE` / `_DENIED` / `_FAILED`).
 *
 * Argument validation is performed by the SDK against each tool's JSON Schema
 * (`fromJsonSchema`) before the handler — and therefore before the
 * confirmation gate — runs.
 */
export class InframeMcpServer {
  private readonly tools = new Map<string, StoredTool>();
  private readonly logger: (line: string) => void;
  private readonly _permissionMode: McpPermissionMode;
  private readonly confirmWrite?: McpWriteConfirmationHandler;
  readonly serverInfo: McpServerInfo;
  readonly instructions?: string;

  constructor(options: InframeMcpServerOptions = {}) {
    this._permissionMode = options.permissionMode ?? 'read_only';
    this.serverInfo = options.serverInfo ?? DEFAULT_SERVER_INFO;
    if (options.instructions !== undefined) this.instructions = options.instructions;
    this.logger = options.logger ?? (() => {});
    this.confirmWrite = options.confirmWrite;
  }

  get permissionMode(): McpPermissionMode {
    return this._permissionMode;
  }

  /**
   * Registers a tool. Duplicate names throw unless `replace` is true (used by
   * the host runtime to swap placeholder stubs for real handlers).
   */
  registerTool(registration: McpToolRegistration, opts: { replace?: boolean; wired?: boolean } = {}): void {
    const name = registration.spec.name;
    if (this.tools.has(name) && !opts.replace) {
      throw new Error(`MCP_TOOL_ALREADY_REGISTERED: ${name}`);
    }
    this.tools.set(name, {
      registration: { spec: { ...registration.spec }, inputSchema: registration.inputSchema, handler: registration.handler },
      wired: opts.wired ?? true,
    });
  }

  /** Registers a placeholder tool whose handler always fails with `code`. */
  registerStub(spec: InframeMcpToolSpec, code: string, message: string, opts: { replace?: boolean } = {}): void {
    this.registerTool(
      {
        spec,
        inputSchema: { type: 'object', additionalProperties: true },
        handler: () => {
          throw new McpToolError(code, message, { tool: spec.name });
        },
      },
      { replace: opts.replace ?? false, wired: false },
    );
  }

  unregisterTool(name: string): boolean {
    return this.tools.delete(name);
  }

  listToolSpecs(): readonly InframeMcpToolSpec[] {
    return [...this.tools.values()].map((t) => t.registration.spec);
  }

  isToolWired(name: string): boolean {
    return this.tools.get(name)?.wired ?? false;
  }

  /**
   * Builds a fresh official SDK `McpServer` wired with every registered tool.
   * The SDK owns JSON-RPC framing, initialization, schema validation, tool
   * listing and cancellation; Inframe only wraps tool execution with
   * {@link callTool}.
   */
  createSdkServer(): McpServer {
    const sdk = new McpServer(
      { name: this.serverInfo.name, version: this.serverInfo.version },
      {
        ...(this.instructions === undefined ? {} : { instructions: this.instructions }),
        logger: {
          debug: (...args: unknown[]) => this.logger(`[inframe-mcp] ${formatLogArgs(args)}`),
          warn: (...args: unknown[]) => this.logger(`[inframe-mcp] ${formatLogArgs(args)}`),
        },
      },
    );

    for (const [name, stored] of this.tools) {
      const { spec, inputSchema } = stored.registration;
      sdk.registerTool(
        name,
        {
          description: spec.description,
          inputSchema: fromJsonSchema(inputSchema as unknown as JsonSchemaType),
          annotations: { readOnlyHint: spec.readOnly },
        },
        async (args: unknown, ctx: ServerContext): Promise<CallToolResult> => {
          const result = await this.callTool(name, isPlainObject(args) ? args : {}, {
            requestId: ctx.mcpReq.id ?? null,
            permissionMode: this._permissionMode,
            signal: ctx.mcpReq.signal,
          });
          return {
            content: result.content.map((block) => ({ type: 'text' as const, text: block.text })),
            ...(result.isError === true ? { isError: true } : {}),
          };
        },
      );
    }

    return sdk;
  }

  /**
   * Executes one tool call through the permission and confirmation gate.
   * Checks `signal.aborted` at every async boundary so a cancelled request
   * never reaches the write handler.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: McpToolContext,
  ): Promise<McpCallToolResult> {
    const stored = this.tools.get(name);
    if (!stored) {
      throw new McpToolError('MCP_TOOL_NOT_FOUND', `Unknown tool: ${name}`, { tool: name });
    }
    const { registration } = stored;
    const mode = this._permissionMode;

    if (!isToolAllowedUnderMode(registration.spec, mode)) {
      this.logger(`[inframe-mcp] denied write tool "${name}" under permission mode "${mode}"`);
      return toolErrorResult({
        code: 'INFRAME_PERMISSION_DENIED',
        message: `Tool "${name}" is not allowed under permission mode "${mode}"`,
        tool: name,
        permissionMode: mode,
      });
    }

    if (ctx.signal.aborted) {
      this.logger(`[inframe-mcp] request ${String(ctx.requestId)} for tool "${name}" was cancelled; discarding outcome`);
      throw requestCancelledError(ctx.requestId, name);
    }

    if (requiresWriteConfirmation(registration.spec, mode)) {
      const deny = (
        code: 'INFRAME_CONFIRMATION_UNAVAILABLE' | 'INFRAME_CONFIRMATION_DENIED' | 'INFRAME_CONFIRMATION_FAILED',
        message: string,
      ): McpCallToolResult => {
        this.logger(`[inframe-mcp] denied write tool "${name}" (${code}): ${message}`);
        return toolErrorResult({ code, message, tool: name, permissionMode: mode });
      };

      const confirmWrite = this.confirmWrite;
      if (confirmWrite === undefined) {
        return deny(
          'INFRAME_CONFIRMATION_UNAVAILABLE',
          `Tool "${name}" requires host confirmation under permission mode "confirm_writes", but no confirmWrite handler is registered`,
        );
      }

      let decision: unknown;
      try {
        decision = await confirmWrite({
          tool: name,
          args,
          requestId: ctx.requestId,
          permissionMode: 'confirm_writes',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return deny('INFRAME_CONFIRMATION_FAILED', `Write confirmation for tool "${name}" failed: ${message}`);
      }
      if (ctx.signal.aborted) {
        this.logger(`[inframe-mcp] request ${String(ctx.requestId)} for tool "${name}" was cancelled; discarding outcome`);
        throw requestCancelledError(ctx.requestId, name);
      }
      if (decision !== true) {
        return deny(
          'INFRAME_CONFIRMATION_DENIED',
          `Write confirmation for tool "${name}" was not granted by the host`,
        );
      }
    }

    try {
      const output = await registration.handler(args, ctx);
      if (ctx.signal.aborted) {
        this.logger(`[inframe-mcp] request ${String(ctx.requestId)} for tool "${name}" was cancelled; discarding outcome`);
        throw requestCancelledError(ctx.requestId, name);
      }
      return { content: [{ type: 'text', text: stringifyToolOutput(output) }] };
    } catch (err) {
      if (ctx.signal.aborted) {
        this.logger(`[inframe-mcp] request ${String(ctx.requestId)} for tool "${name}" was cancelled; discarding outcome`);
        throw requestCancelledError(ctx.requestId, name);
      }
      if (err instanceof McpToolError) {
        this.logger(`[inframe-mcp] tool "${name}" failed with ${err.code}: ${err.message}`);
        return toolErrorResult({
          code: err.code,
          message: err.message,
          tool: name,
          ...(err.data === undefined ? {} : { data: err.data }),
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger(
        `[inframe-mcp] tool "${name}" threw: ${err instanceof Error && err.stack ? err.stack : message}`,
      );
      return toolErrorResult({ code: 'TOOL_EXECUTION_FAILED', message, tool: name });
    }
  }
}

/**
 * Registers the six core inframe tools as unwired placeholders so standalone
 * clients can discover them; calls fail explicitly with
 * `HOST_BRIDGE_NOT_ATTACHED` until the host runtime replaces the handlers.
 */
export function registerCoreToolStubs(server: InframeMcpServer): void {
  for (const spec of CORE_MCP_TOOL_SPECS) {
    server.registerStub(
      spec,
      'HOST_BRIDGE_NOT_ATTACHED',
      `${spec.name} requires the in-host inframe runtime; this standalone MCP process has no screen bridge attached`,
      { replace: true },
    );
  }
}
