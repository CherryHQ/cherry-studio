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
  builtinAgentPlugins,
  builtinToolAccess,
  isPluginToolEnabled,
  browserPlugin,
  computerUsePlugin
} from '../builtinAgentPlugins'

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
  const available = (scope: ToolApplyScope, access = builtinToolAccess(server, name)) => {
    if (entry.applies && !entry.applies(scope)) return false
    if (automation)
      return Boolean(
        (scope.browserEnabled && isPluginToolEnabled(browserPlugin, name)) ||
        (scope.computerUseEnabled && isPluginToolEnabled(computerUsePlugin, name))
      )
    return access?.enabled ?? true
  }
  return {
    ...entry,
    applies: (scope) => available(scope),
    buildTool(scope) {
      const tool = { ...(entry.buildTool?.(scope) ?? entry.tool) }
      const auto = builtinToolAccess(server, name)?.autoApprove
      if (auto !== undefined) tool.needsApproval = !auto
      const execute = tool.execute
      if (execute) {
        tool.execute = (input, options) => {
          const access = builtinToolAccess(server, name)
          if (!available(scope, access) || (!tool.needsApproval && access?.autoApprove === false)) {
            throw new Error(name + ' disabled or requires new approval')
          }
          return execute(input, options)
        }
      }
      return tool
    }
  }
}
