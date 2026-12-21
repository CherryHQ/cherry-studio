/** The shared endpoint binds trusted factories once per connection, with the session's permissions. */
import { McpServer } from '@modelcontextprotocol/server'

import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { EventsServerExtension } from '@main/ai/mcp/extensions/events'
import { InMemoryTaskStore, TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { type AutonomyToolsContext, registerAutonomyTools } from '@main/ai/mcp/servers/cherryAutonomyTools'
import type { CherryDocumentContext } from '@main/ai/mcp/servers/cherryDocumentTools'
import { cherryInternalEventBus } from '@main/ai/mcp/servers/cherryInternalEvents'
import { type KnowledgeToolsContext, hasKnowledgeAccess } from '@main/ai/mcp/servers/cherryKnowledgeTools'
import { cherryToolProviders } from '@main/services/plugins/builtin/cherryTools'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { builtinMcpGuidance, resolveCherryMcp } from '@main/services/plugins/builtinAgentPlugins'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'

export type CherryToolsOptions = AutonomyToolsContext &
  KnowledgeToolsContext &
  CherryDocumentContext & {
    channelLinked?: boolean
    /** When supplied, the runtime already resolved tool aliases, restrictions and per-Agent overrides. */
    resolvedGuidance?: string
    resolvedMcp?: ReturnType<typeof resolveCherryMcp>
  }

function cherryToolInstructions(
  options: CherryToolsOptions,
  knowledgeAvailable: boolean,
  { tools, instructions }: ReturnType<typeof resolveCherryMcp>
) {
  if (options.resolvedGuidance !== undefined)
    return [instructions, options.resolvedGuidance].filter(Boolean).join('\n\n') || undefined
  const available = new Set(Object.values(tools).flat())
  const guidance = builtinMcpGuidance({
    referenceTool: (server, tool) => (server === 'cherry-tools' && available.has(tool) ? tool : undefined),
    channelLinked: options.channelLinked,
    includeKnowledgeCitations: knowledgeAvailable,
    genUiTool: available.has(GEN_UI_TOOL_NAME) ? GEN_UI_TOOL_NAME : undefined
  })
  return [instructions, ...guidance.map(([, , text]) => text)].filter(Boolean).join('\n\n') || undefined
}

const sharedCherryBuiltinTaskStore = new InMemoryTaskStore()

/** Process-scoped SEP-2663 store shared by in-process cherry-tools connections so detached tasks survive session close. */
export function getCherryBuiltinTaskStore(): InMemoryTaskStore {
  return sharedCherryBuiltinTaskStore
}

export function closeCherryBuiltinTaskStore(): void {
  sharedCherryBuiltinTaskStore.close()
}

export function createCherryToolsServer(options: CherryToolsOptions): McpServer {
  const tasksExtension = new TasksServerExtension(sharedCherryBuiltinTaskStore)
  const eventsExtension = new EventsServerExtension(cherryInternalEventBus)
  const knowledgeAvailable = hasKnowledgeAccess(options.getKnowledgeAccess())
  const resolved =
    options.resolvedMcp ?? resolveCherryMcp(options, knowledgeAvailable, options.trustedNotifyChannels.length > 0)
  const server = new McpServer(
    { name: 'cherry-tools', version: '1.0.0' },
    {
      instructions: cherryToolInstructions(options, knowledgeAvailable, resolved),
      extensions: [tasksExtension, eventsExtension]
    }
  )
  const prevOnClose = server.server.onclose
  server.server.onclose = () => {
    eventsExtension.close()
    prevOnClose?.()
  }
  for (const key of resolved.providers) {
    cherryToolProviders[key](server, options, tasksExtension)
  }
  registerAutonomyTools(server, options, tasksExtension, resolved.sessionProviders)
  return withComponentPreferences(server, 'cherry-tools', { hostTools: MCP_TASK_TOOL_NAMES })
}
