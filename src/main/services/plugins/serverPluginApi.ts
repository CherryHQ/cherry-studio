import { application } from '@application'
import { createPluginApi, type ServerPluginApi } from '@cherrystudio/plugin-sdk/api'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { resolveSessionStream } from '@shared/ai/agentSessionStreamTopic'
import {
  sessionInput,
  provisionInput,
  readSessionSummary,
  summarizeAgents,
  summarizeWorkspaces,
  toSessionSummary,
  toWorkspaceSummary,
  submissionRequest
} from '@shared/ai/pluginAgent'
import { AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'
import { RegisterAgentWorkspaceSchema } from '@shared/data/api/schemas/agentWorkspaces'

export function createServerPluginApi(signal: AbortSignal): ServerPluginApi {
  return createPluginApi(
    {
      listAgents: async () => summarizeAgents(agentService.listAgents({ limit: AGENTS_MAX_LIMIT }).agents),
      getSession: (id) => readSessionSummary(() => agentSessionService.getConversationById(id)),
      createSession: async (input) => toSessionSummary(agentSessionService.create(sessionInput(input))),
      provision(request, progress) {
        const input = provisionInput(request)
        return {
          result: workspaceEnvironmentService.createSession(input, progress).then(toSessionSummary),
          cancel: () => workspaceEnvironmentService.cancel(input.operationId)
        }
      },
      listWorkspaces: async () => summarizeWorkspaces(agentWorkspaceService.list()),
      async registerWorkspace(path, name) {
        const input = RegisterAgentWorkspaceSchema.parse({ path, name })
        return toWorkspaceSummary(
          application.get('AgentWorkspaceStorageService').registerWorkspace(input.path, { name: input.name })
        )
      },
      async submit(id, text, context) {
        agentSessionService.getConversationById(id)
        return application
          .get('AiStreamManager')
          .dispatchCommand({ ...submissionRequest(id, text, context), headless: true })
      },
      async cancel(id) {
        agentSessionService.getConversationById(id)
        const topic = resolveSessionStream(id, (key) => application.get('CacheService').getShared(key))
        await application.get('AiStreamManager').abortAndDrain(topic, 'user-requested')
      }
    },
    signal
  )
}
