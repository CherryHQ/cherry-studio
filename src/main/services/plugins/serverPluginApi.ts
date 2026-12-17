import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { createPluginApi, type ServerPluginApi } from '@cherrystudio/plugin-sdk/api'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import {
  sessionInput,
  summarizeAgents,
  toSessionSummary,
  toWorkspaceSummary,
  withPageContext
} from '@shared/ai/pluginAgent'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'
import { CreateAgentSessionSchema } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'

export function createServerPluginApi(signal: AbortSignal): ServerPluginApi {
  const host: ServerPluginApi = {
    agent: {
      async list() {
        return summarizeAgents(agentService.listAgents({ limit: AGENTS_MAX_LIMIT }).agents)
      },
      sessions: {
        async get(id) {
          try {
            return toSessionSummary(agentSessionService.getConversationById(id))
          } catch (error) {
            if (isDataApiNotFoundError(error)) return null
            throw error
          }
        },
        async create(input, options) {
          options?.signal?.throwIfAborted()
          const dto = CreateAgentSessionSchema.parse(sessionInput(input))
          if (!input.provisioner) return toSessionSummary(agentSessionService.create(dto))
          const operationId = randomUUID()
          const cancel = () => {
            workspaceEnvironmentService.cancel(operationId)
          }
          signal.addEventListener('abort', cancel, { once: true })
          options?.signal?.addEventListener('abort', cancel, { once: true })
          try {
            const { pluginId, provisionerId, options: config } = input.provisioner
            const created = await workspaceEnvironmentService.createSession(
              {
                operationId,
                agentId: input.agentId,
                name: input.name,
                workspaceId: input.workspaceId,
                pluginId,
                provisionerId,
                options: config
              },
              (progress) => {
                if (!signal.aborted && !options?.signal?.aborted) options?.onProgress?.(progress)
              }
            )
            return toSessionSummary(created)
          } finally {
            signal.removeEventListener('abort', cancel)
            options?.signal?.removeEventListener('abort', cancel)
          }
        }
      },
      turns: {
        async submit(id, text, context) {
          agentSessionService.getConversationById(id)
          const result = await application.get('AiStreamManager').dispatchCommand({
            trigger: 'submit-message',
            topicId: buildAgentSessionTopicId(id),
            headless: true,
            userMessageParts: withPageContext([{ type: 'text', text }], context)
          })
          return result.mode !== 'blocked'
        },
        async cancel(id) {
          agentSessionService.getConversationById(id)
          const topic =
            application.get('CacheService').getShared(AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(id)) ??
            buildAgentSessionTopicId(id)
          await application.get('AiStreamManager').abortAndDrain(topic, 'user-requested')
        }
      }
    },
    workspace: {
      async list() {
        return agentWorkspaceService
          .list()
          .filter((w) => w.type === AGENT_WORKSPACE_TYPE.USER)
          .map(toWorkspaceSummary)
      },
      async register(path, name) {
        return toWorkspaceSummary(
          application
            .get('AgentWorkspaceStorageService')
            .registerWorkspace(AbsoluteFilePathSchema.parse(path), { name })
        )
      }
    }
  }
  return createPluginApi(host, () => signal.throwIfAborted())
}
