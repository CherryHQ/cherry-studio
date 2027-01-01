import { platform } from '@renderer/utils/platform'
import { getAgentNativeTools } from '@shared/ai/agentNativeTools'
import {
  AGENT_RUNTIME_CAPABILITIES,
  resolveEffectiveLocalRuntimeCapabilities
} from '@shared/ai/agentRuntimeCapabilities'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import {
  BUILTIN_PLUGIN_TOOL_CATALOG,
  BUILTIN_PLUGIN_TOOL_GROUPS,
  type BuiltinPluginToolPreference
} from '@shared/ai/builtinPluginTools'
import type { ClaudeToolCategory } from '@shared/ai/claudecode/toolRegistry'
import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import type { LocalAgentBrowserControlMode } from '@shared/ai/localAgent'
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
  browserControl?: LocalAgentBrowserControlMode
  /** When false, matches Base Local Singleton D1 exposure (0 default domains, only knowledge when bound). */
  isCustomProfile?: boolean
} | null

const CUSTOM_LOCAL_BUILTIN_SERVERS = new Set(['workspace', 'schedules', 'gen-ui', 'knowledge'])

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

  const isBaseLocal = agentType === 'local' && localRuntime?.isCustomProfile === false

  const groups: AgentBuiltinToolRow[] = BUILTIN_PLUGIN_TOOL_GROUPS.filter((group) => {
    if (agentType !== 'local') return true
    if (group.id === COMPUTER_USE_TOOL_GROUP) return false
    if (group.id === BROWSER_TOOL_GROUP && localCaps && !localCaps.supportsBrowserMcp) return false
    return true
  }).map((group) => ({ ...group }))
  const pluginTools: AgentBuiltinToolRow[] = BUILTIN_PLUGIN_TOOL_CATALOG.filter((entry) => {
    if (!hasKnowledgeScope && entry.requiresKnowledgeScope) return false
    if (agentType !== 'local') return true
    if (isBaseLocal) return entry.server === 'knowledge'
    return CUSTOM_LOCAL_BUILTIN_SERVERS.has(entry.server)
  }).map((entry) => ({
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
