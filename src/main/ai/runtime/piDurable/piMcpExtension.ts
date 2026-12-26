import { createHash } from 'node:crypto'

import { resolveAgentMcpToolExposure, resolveMountedMcpServers } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { t } from '@main/i18n'
import { READ_FILE_TOOL_NAME, TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'
import { CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { buildFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { resolveLinkedNotifyChannel } from '../linkedNotifyChannel'

export function canReadPiDelegatedAttachments(sessionId: string, agent: AgentEntity): boolean {
  const options = { channelLinked: resolveLinkedNotifyChannel(sessionId, agent.id) !== null }
  const serverName = CHERRY_MCP_SERVER.FILES
  if (!resolveMountedMcpServers(agent, options).has(serverName)) return false
  const exposure = resolveAgentMcpToolExposure(agent, options)
  const disabled = new Set((agent.disabledTools ?? []).map(normalizePiDisabledToolId))
  return [TO_MARKDOWN_TOOL_NAME, READ_FILE_TOOL_NAME].some(
    (name) =>
      exposure.allowsTool(serverName, name) &&
      !isPiToolDisabled(disabled, buildPiMcpToolName(serverName, name), { serverName, name })
  )
}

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
export function buildPiMcpToolName(serverName: string, toolName: string, collides = false): string {
  const name = `mcp__${serverName}__${toolName}`.replace(/[^A-Za-z0-9_]/g, '_')
  if (name.length <= 64 && !collides) return name
  const hash = createHash('sha256').update(`${serverName}\0${toolName}`).digest('hex').slice(0, 8)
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
  const serverToolName = `mcp__${serverId}__${tool.name}`
  const serverNamedTool = `mcp__${tool.serverName}__${tool.name}`
  const strippedLegacy = new Set<string>()
  for (const entry of disabledTools) {
    if (entry.startsWith(LEGACY_DSH_TOOL_PREFIX)) strippedLegacy.add(entry.slice(LEGACY_DSH_TOOL_PREFIX.length))
  }
  return (
    disabledTools.has(functionCallName) ||
    isAgentMcpToolDisabled(serverToolName, disabledTools, serverId) ||
    (strippedLegacy.size > 0 && isAgentMcpToolDisabled(serverToolName, strippedLegacy, serverId)) ||
    disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${functionCallName}`) ||
    disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${serverToolName}`) ||
    disabledTools.has(`${LEGACY_DSH_TOOL_PREFIX}${serverNamedTool}`)
  )
}
