export type AcpMcpServerRegistration = {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
};

export type AcpJsonRpcRequest = {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: Record<string, unknown>;
};

/**
 * Builds an ACP v1 `session/new` request that automatically injects
 * inframe's own MCP tool server so any ACP-compliant Agent can immediately
 * call back into inframe's screen/attention/overlay tools.
 */
export function buildAcpSessionNewRequest(
  id: number,
  cwd: string,
  inframeMcpServer: AcpMcpServerRegistration,
  extraMcpServers: AcpMcpServerRegistration[] = [],
): AcpJsonRpcRequest {
  return {
    jsonrpc: '2.0',
    id,
    method: 'session/new',
    params: {
      cwd,
      mcpServers: [inframeMcpServer, ...extraMcpServers],
    },
  };
}

/**
 * Encodes an ACP stdio frame strictly per ACP v1 transport spec:
 * UTF-8 JSON-RPC delimited by a single trailing `\n` with zero embedded newlines.
 */
export function encodeAcpStdioFrame(msg: AcpJsonRpcRequest): string {
  const serialized = JSON.stringify(msg);
  if (serialized.includes('\n') || serialized.includes('\r')) {
    throw new Error('ACP_FRAME_EMBEDDED_NEWLINE');
  }
  return `${serialized}\n`;
}
