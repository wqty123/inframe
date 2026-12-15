import { CORE_MCP_TOOL_SPECS, isToolAllowedUnderMode, type InframeMcpToolSpec, type McpPermissionMode } from './tools.js';
import {
  JSON_RPC_ERROR_CODES,
  LATEST_MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  jsonRpcError,
  jsonRpcResult,
  parseJsonRpcLine,
  serializeJsonRpcMessage,
  type JsonRpcId,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type JsonRpcResponseMessage,
  type JsonRpcResultResponse,
  type McpProtocolVersion,
} from './protocol.js';

export type McpToolContext = {
  /** JSON-RPC id of the `tools/call` request, or null when invoked out of band. */
  readonly requestId: JsonRpcId | null;
  readonly permissionMode: McpPermissionMode;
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

export type InframeMcpServerOptions = {
  /** `read_only` (default) blocks every non-read-only tool with an explicit error. */
  readonly permissionMode?: McpPermissionMode;
  readonly serverInfo?: McpServerInfo;
  /** Optional usage notes surfaced to the client in the `initialize` result. */
  readonly instructions?: string;
  /** Diagnostics sink. Must never be stdout while serving stdio. Defaults to a no-op. */
  readonly logger?: (line: string) => void;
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

/**
 * Inbound MCP Tool Server (JSON-RPC 2.0, protocol revisions 2024-11-05 …
 * 2025-11-25). Transport-agnostic: feed it lines from stdio via
 * {@link serveStdio} or call {@link InframeMcpServer.handleLine} directly.
 *
 * Tool execution is gated by `permissionMode` through
 * `isToolAllowedUnderMode`: read-only tools always run, write tools are
 * rejected with an `isError` result (`INFRAME_PERMISSION_DENIED`) unless the
 * host opted into `confirm_writes` / `full_access`.
 */
export class InframeMcpServer {
  private readonly tools = new Map<string, StoredTool>();
  private readonly logger: (line: string) => void;
  private readonly _permissionMode: McpPermissionMode;
  readonly serverInfo: McpServerInfo;
  readonly instructions?: string;
  private initialized = false;
  private clientInfo: McpServerInfo | null = null;

  constructor(options: InframeMcpServerOptions = {}) {
    this._permissionMode = options.permissionMode ?? 'read_only';
    this.serverInfo = options.serverInfo ?? DEFAULT_SERVER_INFO;
    if (options.instructions !== undefined) this.instructions = options.instructions;
    this.logger = options.logger ?? (() => {});
  }

  get permissionMode(): McpPermissionMode {
    return this._permissionMode;
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  get client(): McpServerInfo | null {
    return this.clientInfo;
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

  // ------------------------------------------------------------- JSON-RPC entry points

  /**
   * Handles one stdio line. Returns the serialized response frame (with
   * trailing `\n`) or `null` when nothing must be written (notifications,
   * client responses).
   */
  async handleLine(line: string): Promise<string | null> {
    const parsed = parseJsonRpcLine(line);
    switch (parsed.kind) {
      case 'invalid':
        return serializeJsonRpcMessage(jsonRpcError(parsed.id, parsed.error.code, parsed.error.message));
      case 'notification':
        this.onNotification(parsed.message);
        return null;
      case 'response':
        return null;
      case 'request': {
        const response = await this.handleRequest(parsed.message);
        return serializeJsonRpcMessage(response);
      }
    }
  }

  async handleRequest(request: JsonRpcRequestMessage): Promise<JsonRpcResponseMessage> {
    const params = request.params ?? {};
    try {
      switch (request.method) {
        case 'initialize':
          return this.onInitialize(request.id, params);
        case 'ping':
          return jsonRpcResult(request.id, {});
        case 'tools/list':
          return this.onToolsList(request.id);
        case 'tools/call':
          return await this.onToolsCall(request);
        default:
          return jsonRpcError(
            request.id,
            JSON_RPC_ERROR_CODES.MethodNotFound,
            `Method not found: ${request.method}`,
          );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger(`[inframe-mcp] internal error in ${request.method}: ${err instanceof Error && err.stack ? err.stack : message}`);
      return jsonRpcError(request.id, JSON_RPC_ERROR_CODES.InternalError, `Internal error: ${message}`);
    }
  }

  // ------------------------------------------------------------- Handlers

  private onNotification(notification: JsonRpcNotificationMessage): void {
    switch (notification.method) {
      case 'notifications/initialized':
        return;
      case 'notifications/cancelled':
      default:
        this.logger(`[inframe-mcp] ignored notification: ${notification.method}`);
    }
  }

  private onInitialize(id: JsonRpcId, params: Record<string, unknown>): JsonRpcResultResponse {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion: McpProtocolVersion =
      requested !== undefined && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? (requested as McpProtocolVersion)
        : LATEST_MCP_PROTOCOL_VERSION;

    const rawClient = isPlainObject(params.clientInfo) ? params.clientInfo : null;
    this.clientInfo = rawClient
      ? { name: String(rawClient.name ?? 'unknown'), version: String(rawClient.version ?? '0.0.0') }
      : null;
    this.initialized = true;

    return jsonRpcResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: this.serverInfo,
      ...(this.instructions === undefined ? {} : { instructions: this.instructions }),
    });
  }

  private onToolsList(id: JsonRpcId): JsonRpcResultResponse {
    const tools = [...this.tools.values()].map(({ registration }) => ({
      name: registration.spec.name,
      description: registration.spec.description,
      inputSchema: registration.inputSchema,
      annotations: { readOnlyHint: registration.spec.readOnly },
    }));
    return jsonRpcResult(id, { tools });
  }

  private async onToolsCall(request: JsonRpcRequestMessage): Promise<JsonRpcResponseMessage> {
    const params = request.params ?? {};
    const name = params.name;
    if (typeof name !== 'string' || name.length === 0) {
      return jsonRpcError(request.id, JSON_RPC_ERROR_CODES.InvalidParams, "Invalid params: 'name' must be a non-empty string");
    }

    const rawArgs = params.arguments;
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      return jsonRpcError(request.id, JSON_RPC_ERROR_CODES.InvalidParams, "Invalid params: 'arguments' must be an object");
    }
    const args: Record<string, unknown> = rawArgs ?? {};

    const stored = this.tools.get(name);
    if (!stored) {
      return jsonRpcError(request.id, JSON_RPC_ERROR_CODES.InvalidParams, `Unknown tool: ${name}`);
    }

    const { registration } = stored;
    if (!isToolAllowedUnderMode(registration.spec, this._permissionMode)) {
      this.logger(`[inframe-mcp] denied write tool "${name}" under permission mode "${this._permissionMode}"`);
      return jsonRpcResult(
        request.id,
        toolErrorResult({
          code: 'INFRAME_PERMISSION_DENIED',
          message: `Tool "${name}" is not allowed under permission mode "${this._permissionMode}"`,
          tool: name,
          permissionMode: this._permissionMode,
        }),
      );
    }

    try {
      const output = await registration.handler(args, {
        requestId: request.id,
        permissionMode: this._permissionMode,
      });
      return jsonRpcResult(request.id, { content: [{ type: 'text', text: stringifyToolOutput(output) }] });
    } catch (err) {
      if (err instanceof McpToolError) {
        this.logger(`[inframe-mcp] tool "${name}" failed with ${err.code}: ${err.message}`);
        return jsonRpcResult(
          request.id,
          toolErrorResult({
            code: err.code,
            message: err.message,
            tool: name,
            ...(err.data === undefined ? {} : { data: err.data }),
          }),
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger(
        `[inframe-mcp] tool "${name}" threw: ${err instanceof Error && err.stack ? err.stack : message}`,
      );
      return jsonRpcResult(request.id, toolErrorResult({ code: 'TOOL_EXECUTION_FAILED', message, tool: name }));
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
