/** Uniform HTTP MCP endpoint contract shared between Main and `packages/agent-runtime-*`. */
export interface RuntimeMcpEndpoint {
  readonly serverName: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Strictly match whether an ACP/CLI tool name belongs to the session's injected MCP gateway server.
 * Accepts only `mcp__<wire>__<tool>`, `mcp_<wire>.<tool>`, or `<wire>:<tool>` with non-empty tool names.
 */
export function isRuntimeMcpWireTool(toolName: string | undefined, wireServerName: string | undefined): boolean {
  if (!toolName || !wireServerName) return false
  const escaped = escapeRegExp(wireServerName)
  return new RegExp(`^(?:mcp__${escaped}__|mcp_${escaped}\\.|${escaped}:)\\S+`, 'i').test(toolName.trim())
}

/**
 * Normalize a gateway wire tool name (including ACP `unique-session-mcp` suffixes, dot, and colon forms)
 * back to `mcp__<canonicalServerName>__<tool>` for tool card projection and policy lookup.
 */
export function normalizeRuntimeMcpToolName(
  toolName: string | undefined,
  wireServerName: string | undefined,
  canonicalServerName = 'cherry_studio'
): string | undefined {
  if (!toolName || !wireServerName) return toolName
  const escaped = escapeRegExp(wireServerName)
  const match = toolName.match(new RegExp(`^(?:mcp__${escaped}__|mcp_${escaped}\\.|${escaped}:)(.+)$`, 'i'))
  return match ? `mcp__${canonicalServerName}__${match[1]}` : toolName
}
