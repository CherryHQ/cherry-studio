import { bindBuiltinChatTool } from '@main/ai/toolApproval/chatGate'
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
import {
  browserPlugin,
  builtinAgentPlugins,
  computerUsePlugin,
  isPluginToolEnabled
} from '@main/services/plugins/builtinAgentPlugins'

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
  const seen = new Set<keyof typeof factories>()
  const entries: ToolEntry[] = []
  for (const plugin of builtinAgentPlugins) {
    if (!('aiSdk' in plugin)) continue
    const serverName = plugin.mcpServers[0]?.name
    if (!serverName) continue
    for (const key of plugin.aiSdk) {
      // Browser and Computer Use share a single automation REPL server.
      if (seen.has(key)) continue
      seen.add(key)
      const produced = factories[key]()
      const list = Array.isArray(produced) ? produced : [produced]
      entries.push(...list.map((entry) => withPreferences(entry, serverName)))
    }
  }
  return entries
}

// Materialize tool approval per request, before deferred tools are selected.
function withPreferences(entry: ToolEntry, serverName: string): ToolEntry {
  const automation = entry.namespace === 'automation'
  const server = automation ? 'automation' : serverName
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
      const tool = entry.buildTool?.(scopeForTool(scope)) ?? entry.tool
      return bindBuiltinChatTool(server, name, entry.name, tool, () => available(scope))
    }
  }
}
