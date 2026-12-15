import type {
  InframeMcpToolName,
  McpToolCallResult,
  PermissionMode,
} from '@inframe/core-types';

export type McpToolDefinition = {
  name: InframeMcpToolName;
  description: string;
  mutating: boolean;
  inputSchema: Record<string, unknown>;
};

export const INFRAME_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'inframe_get_attention_context',
    description: 'Read current attention focus, dwell-weighted blocks, and anchor metadata (read-only).',
    mutating: false,
    inputSchema: { type: 'object', properties: { maxBlocks: { type: 'number' } } },
  },
  {
    name: 'inframe_read_surface',
    description: 'Read text and layout metadata from a declared TextSurface reference (read-only).',
    mutating: false,
    inputSchema: { type: 'object', required: ['surfaceId', 'ref'], properties: { surfaceId: { type: 'string' }, ref: { type: 'string' } } },
  },
  {
    name: 'inframe_render_frame',
    description: 'Render a transparent, non-reflow HTML/SVG overlay anchored to a screen object.',
    mutating: true,
    inputSchema: { type: 'object', required: ['anchorFingerprint'], properties: { anchorFingerprint: { type: 'string' }, html: { type: 'string' }, svg: { type: 'string' }, text: { type: 'string' } } },
  },
  {
    name: 'inframe_apply_policy',
    description: 'Compile and activate a persistent screen Policy with explicit exclude list and fallbackChain.',
    mutating: true,
    inputSchema: { type: 'object', required: ['from'], properties: { from: { type: 'string' }, targetLang: { type: 'string' } } },
  },
  {
    name: 'inframe_revoke_policy',
    description: 'Revoke an active Policy and roll back L3 surface diffs.',
    mutating: true,
    inputSchema: { type: 'object', required: ['policyId'], properties: { policyId: { type: 'string' } } },
  },
  {
    name: 'inframe_recall_history',
    description: 'Recall hidden Ledger interaction history by spatial anchor fingerprint or time query (read-only).',
    mutating: false,
    inputSchema: { type: 'object', properties: { anchorFingerprint: { type: 'string' }, query: { type: 'string' } } },
  },
] as const;

export type McpToolHandler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * Host-enforced MCP Tool Server exposing inframe to any external Agent
 * (DSH, Codex, Claude Code, Gemini CLI, OpenCode, T3 Code, Cursor, etc.).
 * External agents cannot self-approve or escalate PermissionMode.
 */
export class InframeMcpServer {
  private mode: PermissionMode = 'ask_before_acting';
  private handlers = new Map<InframeMcpToolName, McpToolHandler>();

  setPermissionMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  getPermissionMode(): PermissionMode {
    return this.mode;
  }

  registerHandler(name: InframeMcpToolName, handler: McpToolHandler): void {
    this.handlers.set(name, handler);
  }

  listTools(): readonly McpToolDefinition[] {
    return INFRAME_MCP_TOOLS;
  }

  async callTool(
    name: InframeMcpToolName,
    args: Record<string, unknown>,
    opts: { userApproved?: boolean } = {},
  ): Promise<McpToolCallResult> {
    const def = INFRAME_MCP_TOOLS.find((t) => t.name === name);
    if (!def) {
      return { ok: false, code: 'TOOL_NOT_FOUND', message: `Unknown tool: ${name}` };
    }

    if (def.mutating) {
      if (this.mode === 'observe_only') {
        return {
          ok: false,
          code: 'PERMISSION_DENIED',
          message: `Tool "${name}" blocked: host permission mode is observe_only`,
        };
      }
      if (this.mode === 'ask_before_acting' && !opts.userApproved) {
        return {
          ok: false,
          code: 'APPROVAL_REQUIRED',
          message: `Tool "${name}" requires explicit user confirmation in ask_before_acting mode`,
        };
      }
    }

    const handler = this.handlers.get(name);
    if (!handler) {
      return {
        ok: false,
        code: 'TOOL_NOT_FOUND',
        message: `Handler not wired for tool: ${name}`,
      };
    }

    const data = await handler(args);
    return { ok: true, data };
  }
}
