import { platform } from '@renderer/utils/platform'
import { getAgentNativeTools } from '@shared/ai/agentNativeTools'
import {
  AGENT_RUNTIME_CAPABILITIES,
  resolveEffectiveLocalRuntimeCapabilities
} from '@shared/ai/agentRuntimeCapabilities'
import {
  BUILTIN_PLUGIN_TOOL_CATALOG,
  BUILTIN_PLUGIN_TOOL_GROUPS,
  type BuiltinPluginToolPreference
} from '@shared/ai/builtinPluginTools'
import type { ClaudeToolCategory } from '@shared/ai/claudecode/toolRegistry'
import { buildRawMcpToolName } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentType } from '@shared/data/types/agent'
import type { SettingsPath } from '@shared/data/types/settingsPath'

export interface AgentBuiltinToolRow {
  id: string
  pluginId?: string
  labelKey: string
  descriptionKey: string
  labelFallback?: string
  descriptionFallback?: string
  category?: ClaudeToolCategory
  kind?: 'group'
  groupTitleKey?: string
  preference?: BuiltinPluginToolPreference
  settingsPath?: SettingsPath
}

export type LocalBuiltinToolsRuntimeScope = {
  presetId?: string
} | null

/** Edit-dialog catalog: runtime-native tools plus tools from Cherry's built-in plugins. */
export function getAgentBuiltinTools(
  agentType: AgentType,
  hasKnowledgeScope: boolean,
  localRuntime?: LocalBuiltinToolsRuntimeScope
): AgentBuiltinToolRow[] {
  const caps = AGENT_RUNTIME_CAPABILITIES[agentType]
  const native: AgentBuiltinToolRow[] = getAgentNativeTools(agentType, platform)
  if (!caps.mcp && !caps.knowledgeBases) return native

  const localCaps =
    agentType === 'local' && localRuntime != null ? resolveEffectiveLocalRuntimeCapabilities(localRuntime) : undefined
  if (localCaps && !localCaps.supportsSessionMcp) return native

  const groups: AgentBuiltinToolRow[] = BUILTIN_PLUGIN_TOOL_GROUPS.map((group) => ({ ...group }))
  const pluginTools: AgentBuiltinToolRow[] = BUILTIN_PLUGIN_TOOL_CATALOG.filter(
    (entry) => hasKnowledgeScope || !entry.requiresKnowledgeScope
  ).map((entry) => ({
    id: buildRawMcpToolName(entry.server, entry.tool),
    labelKey: entry.labelKey ?? `agent.tools.builtin.${entry.tool}.label`,
    descriptionKey: entry.descriptionKey ?? `agent.tools.builtin.${entry.tool}.description`,
    labelFallback: entry.tool,
    category: entry.category,
    preference: entry.preference,
    settingsPath: entry.settingsPath
  }))

  return [...groups, ...native, ...pluginTools]
}
