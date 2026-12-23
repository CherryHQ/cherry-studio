import { createHash } from 'node:crypto'

import { t } from '@main/i18n'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'
import { isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { buildFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

export function resolvePiDisabledTools(
  disabledTools: readonly string[],
  catalog: ReadonlyMap<string, { serverName: string; name: string; serverId?: string }>
): Set<string> {
  const disabled = new Set(disabledTools.map(normalizePiDisabledToolId))
  for (const marker of disabledTools.filter((name) => name.startsWith(LEGACY_DSH_TOOL_PREFIX))) {
    const restriction = new Set([marker])
    const matches = [...catalog].filter(([name, tool]) => isPiToolDisabled(restriction, name, tool))
    if (matches.length !== 1) throw new Error(t('agent.session.pi.legacy_tool_policy_unresolved'))
    disabled.add(matches[0][0])
  }
  return disabled
}

/** Match Pi's native MCP identifiers for policy and stored disabled-tool lookups. */
export function buildPiMcpToolName(
  serverName: string,
  toolName: string,
  collides = false,
  identity = serverName
): string {
  const server = serverName.replace(/[^A-Za-z0-9_]/g, '_')
  const tool = toolName.replace(/[^A-Za-z0-9_]/g, '_')
  const name = `mcp__${server}__${tool}`
  if (name.length <= 64 && !collides) return name
  // Identity only seeds the hash. Shrink the server segment, never the tool segment, so a
  // long server name cannot truncate read_multiple_files into an unrecognizable stub.
  const hash = createHash('sha256').update(`${identity}\0${toolName}`).digest('hex').slice(0, 8)
  // Overlong tools keep head and tail (the hash already seeds on the full tool name), so
  // same-prefix tools stay distinguishable instead of collapsing to one truncated stub.
  const toolSegment = tool.length > 40 ? `${tool.slice(0, 20)}_${tool.slice(-19)}` : tool
  const serverBudget = Math.max(8, 48 - toolSegment.length)
  const serverSegment = server.slice(0, serverBudget).replace(/_+$/, '') || server.slice(0, serverBudget)
  return `mcp__${serverSegment}__${toolSegment}_${hash}`
}

// Pre-rename Pi runtime form, keyed by server id: sanitized name truncated to 55 chars
// plus an id/tool hash. Stored exclusions carry this exact form, not the format above.
function buildLegacyPiMcpToolName(serverId: string, toolName: string, collides = false): string {
  const name = `mcp__${serverId}__${toolName}`.replace(/[^A-Za-z0-9_]/g, '_')
  if (name.length <= 64 && !collides) return name
  const hash = createHash('sha256').update(`${serverId}\0${toolName}`).digest('hex').slice(0, 8)
  return `${name.slice(0, 55)}_${hash}`
}

export function isPiToolDisabled(
  disabledTools: ReadonlySet<string>,
  runtimeName: string,
  tool?: { serverName: string; name: string; serverId?: string }
): boolean {
  if (disabledTools.has(runtimeName) || disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${runtimeName}`)) return true
  if (!tool) return false
  const serverId = tool.serverId ?? tool.serverName
  const functionCallName = buildFunctionCallToolName(tool.serverName, tool.name)
  // Pre-readable-name exclusions may carry the function-call form built from the server id
  // (camel-cased UUID segment); the readable alias above no longer reconstructs it.
  const legacyFunctionCallName = buildFunctionCallToolName(serverId, tool.name)
  const serverToolName = `mcp__${serverId}__${tool.name}`
  const serverNamedTool = `mcp__${tool.serverName}__${tool.name}`
  // Stored exclusions may carry the pre-readable-name runtime form, built from the server id
  // with Pi sanitization (UUID hyphens become underscores); keep matching it after the rename.
  // Tools whose sanitized names collided (sync-write vs sync_write) were registered under the
  // hash-suffixed form, so match that variant too or the exclusion silently stops applying.
  const legacyRuntimeNames = [
    buildLegacyPiMcpToolName(serverId, tool.name),
    buildLegacyPiMcpToolName(serverId, tool.name, true)
  ]
  const readableRuntimeNames = [
    buildPiMcpToolName(tool.serverName, tool.name, false, serverId),
    buildPiMcpToolName(tool.serverName, tool.name, true, serverId)
  ]
  const strippedLegacy = new Set<string>()
  for (const entry of disabledTools) {
    if (entry.startsWith(LEGACY_DSH_TOOL_PREFIX)) strippedLegacy.add(entry.slice(LEGACY_DSH_TOOL_PREFIX.length))
  }
  return (
    disabledTools.has(functionCallName) ||
    disabledTools.has(legacyFunctionCallName) ||
    legacyRuntimeNames.some((name) => disabledTools.has(name)) ||
    readableRuntimeNames.some((name) => disabledTools.has(name)) ||
    isAgentMcpToolDisabled(serverToolName, disabledTools, serverId) ||
    (strippedLegacy.size > 0 &&
      (isAgentMcpToolDisabled(serverToolName, strippedLegacy, serverId) ||
        legacyRuntimeNames.some((name) => strippedLegacy.has(name)) ||
        readableRuntimeNames.some((name) => strippedLegacy.has(name)) ||
        strippedLegacy.has(functionCallName) ||
        strippedLegacy.has(legacyFunctionCallName))) ||
    disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${functionCallName}`) ||
    disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${legacyFunctionCallName}`) ||
    disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${serverToolName}`) ||
    disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${serverNamedTool}`)
  )
}
