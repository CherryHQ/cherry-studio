import {
  chatMcpDecision,
  checkChatMcpCall,
  sessionToolAccess,
  unavailableMcpTool
} from '@main/ai/toolApproval/mcpAccess'
import { createAutomationReplToolEntries } from '@main/ai/tools/adapters/aiSdk/builtin/AutomationReplTools'
import { createGenUiToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/GenUiTool'
import { createKbListToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeListTool'
import { createKbManageToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeManageTool'
import { createKbReadToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeReadTool'
import { createKbSearchToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeSearchTool'
import { createGenerateImageToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/PaintingTool'
import { createWebFetchToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/WebFetchTool'
import { createWebSearchToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/WebSearchTool'
import type { ToolApplyScope, ToolEntry } from '@main/ai/tools/adapters/aiSdk/types'

import { builtinAgentPlugins, isPluginToolEnabled, browserPlugin, computerUsePlugin } from '../builtinAgentPlugins'

// Keep executable adapters out of catalog imports. Each request still evaluates the entry's applies predicate.
const factories = {
  createAutomationReplToolEntries,
  createGenUiToolEntry,
  createKbListToolEntry,
  createKbManageToolEntry,
  createKbReadToolEntry,
  createKbSearchToolEntry,
  createGenerateImageToolEntry,
  createWebFetchToolEntry,
  createWebSearchToolEntry
}

export function createBuiltinPluginTools() {
  const keys = builtinAgentPlugins.flatMap((plugin) => ('aiSdk' in plugin ? [...plugin.aiSdk] : []))
  // Browser and Computer Use share a single REPL.
  return [...new Set(keys)].flatMap((key) => factories[key]()).map(withPreferences)
}

// Materialize tool approval per request, before deferred tools are selected.
function withPreferences(entry: ToolEntry): ToolEntry {
  const automation = entry.namespace === 'automation'
  const server = automation ? 'automation' : 'cherry-tools'
  const name = automation ? (entry.name === 'automation_repl_reset' ? 'reset' : 'js') : entry.name
  const scopeForTool = (scope: ToolApplyScope): ToolApplyScope =>
    automation
      ? {
          ...scope,
          browserEnabled: scope.browserEnabled && isPluginToolEnabled(browserPlugin, name),
          computerUseEnabled: scope.computerUseEnabled && isPluginToolEnabled(computerUsePlugin, name)
        }
      : scope
  const available = (scope: ToolApplyScope) => entry.applies?.(scopeForTool(scope)) ?? true
  return {
    ...entry,
    applies: available,
    buildTool(scope) {
      const tool = { ...(entry.buildTool?.(scopeForTool(scope)) ?? entry.tool) }
      const decision = chatMcpDecision(sessionToolAccess(server, name) ?? unavailableMcpTool)
      if (decision === 'block') return undefined
      tool.needsApproval = decision === 'ask'
      const execute = tool.execute
      if (execute) {
        tool.execute = (input, options) => {
          if (!available(scope)) throw new Error(name + ' disabled or requires new approval')
          checkChatMcpCall(sessionToolAccess(server, name) ?? unavailableMcpTool, tool.needsApproval === true)
          return execute(input, options)
        }
      }
      return tool
    }
  }
}
