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
import {
  allowsMcpTool,
  builtinMcpGuidance,
  sessionMcpPlugins,
  sessionMcpInstructions,
  enabledCherryToolPlugins
} from '@main/services/plugins/builtinAgentPlugins'
import { AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME, CONFIG_UPDATE_TOOL_NAME } from '@shared/ai/builtinTools'

export type CherryToolsOptions = AutonomyToolsContext &
  KnowledgeToolsContext &
  CherryDocumentContext & {
    channelLinked?: boolean
    /** When supplied, the runtime already resolved tool aliases, restrictions and per-Agent overrides. */
    resolvedGuidance?: string
  }

function cherryToolInstructions(options: CherryToolsOptions, knowledgeAvailable: boolean) {
  const base = sessionMcpInstructions(
    options.disabledTools,
    knowledgeAvailable,
    options.trustedNotifyChannels.length > 0
  )
  if (options.resolvedGuidance !== undefined)
    return [base, options.resolvedGuidance].filter(Boolean).join('\n\n') || undefined
  const available = new Set<string>(
    [
      ...sessionMcpPlugins(options.disabledTools, options.genUiEnabled, options.trustedNotifyChannels.length > 0),
      ...enabledCherryToolPlugins(options.disabledTools, knowledgeAvailable)
    ].flatMap(({ mcp }) => mcp.tools.filter((tool) => allowsMcpTool(mcp, tool, options.disabledTools)))
  )
  if (!options.resourceCreateEnabled) {
    available.delete(AGENT_CREATE_TOOL_NAME)
    available.delete(ASSISTANT_CREATE_TOOL_NAME)
  }
  if (!options.selfConfigEnabled) available.delete(CONFIG_UPDATE_TOOL_NAME)
  const guidance = builtinMcpGuidance({
    referenceTool: (server, tool) => (server === 'cherry-tools' && available.has(tool) ? tool : undefined),
    channelLinked: options.channelLinked,
    includeKnowledgeCitations: knowledgeAvailable,
    genUiTool: available.has(GEN_UI_TOOL_NAME) ? GEN_UI_TOOL_NAME : undefined
  })
  return [base, ...guidance.map(([, , text]) => text)].filter(Boolean).join('\n\n') || undefined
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
  const server = new McpServer(
    { name: 'cherry-tools', version: '1.0.0' },
    {
      instructions: cherryToolInstructions(options, knowledgeAvailable),
      extensions: [tasksExtension, eventsExtension]
    }
  )
  const prevOnClose = server.server.onclose
  server.server.onclose = () => {
    eventsExtension.close()
    prevOnClose?.()
  }
  // Runtimes need the full catalog to resolve aliases and retain restrictions during the turn.
  for (const { mcp } of enabledCherryToolPlugins(undefined, knowledgeAvailable)) {
    cherryToolProviders[mcp.register](server, options, tasksExtension)
  }
  registerAutonomyTools(server, options, tasksExtension)
  return withComponentPreferences(server, 'cherry-tools')
}
