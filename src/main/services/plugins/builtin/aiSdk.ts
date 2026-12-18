import { createAutomationReplToolEntries } from '@main/ai/tools/adapters/aiSdk/builtin/AutomationReplTools'
import { createGenUiToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/GenUiTool'
import { createKbListToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeListTool'
import { createKbManageToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeManageTool'
import { createKbReadToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeReadTool'
import { createKbSearchToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/KnowledgeSearchTool'
import { createGenerateImageToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/PaintingTool'
import { createWebFetchToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/WebFetchTool'
import { createWebSearchToolEntry } from '@main/ai/tools/adapters/aiSdk/builtin/WebSearchTool'

import { builtinAgentPlugins } from '../builtinAgentPlugins'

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
  return [...new Set(keys)].flatMap((key) => factories[key]())
}
