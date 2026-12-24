/**
 * Minimal JSON-RPC 2.0 + MCP stdio framing used by `@inframe/mcp-server`.
 *
 * Transport rule (MCP stdio): every message is one JSON object on a single
 * line delimited by `\n`, with no embedded newlines. `stdout` carries protocol
 * frames only; diagnostics belong on `stderr`.
 */

/** Newest first. The server echoes the client's version when supported. */
export const MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

export const LATEST_MCP_PROTOCOL_VERSION: McpProtocolVersion = MCP_PROTOCOL_VERSIONS[0];

export type JsonRpcId = string | number;

export type JsonRpcRequestMessage = {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
};

export type JsonRpcNotificationMessage = {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Record<string, unknown>;
};

export type JsonRpcErrorObject = {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
};

export type JsonRpcResultResponse = {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId | null;
  readonly result: unknown;
};

export type JsonRpcErrorResponse = {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId | null;
  readonly error: JsonRpcErrorObject;
};

export type JsonRpcResponseMessage = JsonRpcResultResponse | JsonRpcErrorResponse;

export const JSON_RPC_ERROR_CODES = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** The request was cancelled by the peer via `notifications/cancelled`. */
  RequestCancelled: -32800,
} as const;

export type ParsedJsonRpcMessage =
  | { readonly kind: 'request'; readonly message: JsonRpcRequestMessage }
  | { readonly kind: 'notification'; readonly message: JsonRpcNotificationMessage }
  | { readonly kind: 'response'; readonly message: JsonRpcResponseMessage }
  | { readonly kind: 'invalid'; readonly id: JsonRpcId | null; readonly error: JsonRpcErrorObject };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number';
}

export function jsonRpcResult(id: JsonRpcId | null, result: unknown): JsonRpcResultResponse {
  return { jsonrpc: '2.0', id, result };
}

export function jsonRpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  const error: JsonRpcErrorObject = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id, error };
}

/**
 * Parses one stdio line (without the trailing newline). Never throws: a
 * malformed line yields an `invalid` result carrying the JSON-RPC error that
 * should be sent back with `id: null`.
 */
export function parseJsonRpcLine(line: string): ParsedJsonRpcMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    return {
      kind: 'invalid',
      id: null,
      error: {
        code: JSON_RPC_ERROR_CODES.ParseError,
        message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const invalid = (id: JsonRpcId | null, message: string): ParsedJsonRpcMessage => ({
    kind: 'invalid',
    id,
    error: { code: JSON_RPC_ERROR_CODES.InvalidRequest, message },
  });

  if (!isPlainObject(parsed)) return invalid(null, 'Invalid Request: expected a JSON object');
  if (parsed.jsonrpc !== '2.0') return invalid(null, 'Invalid Request: jsonrpc must be "2.0"');

  const id = parsed.id;
  const hasId = id !== undefined;
  const responseId = isValidId(id) ? id : null;

  if (typeof parsed.method === 'string') {
    const params = parsed.params;
    if (params !== undefined && !isPlainObject(params)) {
      return invalid(responseId, 'Invalid Request: params must be an object');
    }
    if (hasId) {
      if (!isValidId(id)) return invalid(null, 'Invalid Request: id must be a string or number');
      return {
        kind: 'request',
        message: {
          jsonrpc: '2.0',
          id,
          method: parsed.method,
          ...(params === undefined ? {} : { params }),
        },
      };
    }
    return {
      kind: 'notification',
      message: {
        jsonrpc: '2.0',
        method: parsed.method,
        ...(params === undefined ? {} : { params }),
      },
    };
  }

  if (hasId && isValidId(id) && ('result' in parsed || 'error' in parsed)) {
    const response: JsonRpcResponseMessage =
      'error' in parsed
        ? { jsonrpc: '2.0', id, error: parsed.error as JsonRpcErrorObject }
        : { jsonrpc: '2.0', id, result: parsed.result };
    return { kind: 'response', message: response };
  }

  return invalid(responseId, 'Invalid Request: missing method');
}

/**
 * Serializes a response as one newline-terminated stdio frame. The payload is
 * guaranteed to contain no raw CR/LF (JSON.stringify escapes them inside
 * strings), which is enforced here as a hard invariant.
 */
export function serializeJsonRpcMessage(message: JsonRpcResponseMessage): string {
  const serialized = JSON.stringify(message);
  if (serialized.includes('\n') || serialized.includes('\r')) {
    throw new Error('MCP_FRAME_EMBEDDED_NEWLINE');
  }
  return `${serialized}\n`;
}
