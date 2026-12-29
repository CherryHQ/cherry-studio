import { claudeUserFacingTools, type ClaudeToolCategory } from '@shared/ai/claudecode/toolRegistry'
import { PI_BUILTIN_TOOLS, PI_TOOL_RECALL_TOOL_NAME } from '@shared/ai/piBuiltinTools'
import { builtinToolLabelKey } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentType } from '@shared/data/types/agent'

export interface AgentNativeToolRow {
  id: string
  labelKey: string
  descriptionKey: string
  labelFallback?: string
  descriptionFallback?: string
  category: ClaudeToolCategory
}

/** Tools shipped by the runtime itself; Cherry built-in plugin tools come from `builtinPluginTools`. */
export function getAgentNativeTools(agentType: AgentType, platform?: string): AgentNativeToolRow[] {
  if (agentType === 'claude-code') {
    return claudeUserFacingTools()
      .filter((tool) => !tool.name.startsWith('mcp__'))
      .map((tool) => ({
        id: tool.name,
        labelKey: builtinToolLabelKey(tool.localName),
        descriptionKey: `agent.tools.builtin.${tool.localName}.description`,
        labelFallback: tool.localName,
        descriptionFallback: tool.description,
        category: tool.category
      }))
  }
  if (agentType === 'pi-durable') {
    return PI_BUILTIN_TOOLS.filter(
      (tool) =>
        tool.name !== PI_TOOL_RECALL_TOOL_NAME &&
        (platform === undefined || !('platform' in tool) || tool.platform === platform)
    ).map((tool) => ({
      id: tool.name,
      labelKey: builtinToolLabelKey(tool.name),
      descriptionKey: `agent.tools.builtin.${tool.name}.description`,
      labelFallback: tool.name,
      category: tool.category
    }))
  }
  return []
}
