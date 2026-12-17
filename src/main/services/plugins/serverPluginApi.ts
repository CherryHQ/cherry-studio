import { application } from '@application'
import { createPluginApi, type ServerPluginApi } from '@cherrystudio/plugin-sdk/api'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { createPluginCommands } from '@shared/ai/pluginCommands'

export function createServerPluginApi(signal: AbortSignal): ServerPluginApi {
  const commands = createPluginCommands({
    listAgents: (limit) => agentService.listAgents({ limit }).agents,
    getSession: (id) => agentSessionService.getConversationById(id),
    createSession: (input) => agentSessionService.create(input),
    provision: (input, progress) => ({
      result: workspaceEnvironmentService.createSession(input, progress),
      cancel: () => workspaceEnvironmentService.cancel(input.operationId)
    }),
    listWorkspaces: () => agentWorkspaceService.list(),
    registerWorkspace: ({ path, name }) =>
      application.get('AgentWorkspaceStorageService').registerWorkspace(path, { name }),
    streamTopic: (key) => application.get('CacheService').getShared(key),
    async submit(id, request) {
      agentSessionService.getConversationById(id)
      return application.get('AiStreamManager').dispatchCommand({ ...request, headless: true })
    },
    async cancel(id, topic) {
      agentSessionService.getConversationById(id)
      await application.get('AiStreamManager').abortAndDrain(topic, 'user-requested')
    }
  })
  return createPluginApi(commands, signal)
}
