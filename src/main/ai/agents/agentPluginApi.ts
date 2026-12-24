import { randomUUID } from 'node:crypto'

import * as z from 'zod'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type {
  AgentHostContract,
  AgentSessionSummary,
  AgentSummary,
  CreateAgentSessionInput
} from '@cherrystudio/plugin-sdk/api'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { workspaceEnvironmentService, WorkspaceEnvironmentErrorCode } from '@main/ai/agents/WorkspaceEnvironmentService'
import { AiStreamAdmissionError, type MainDispatchRequest } from '@main/ai/streamManager'
import { defineHostOperation, type HostDomainRouter } from '@main/services/plugins/host/runtime'
import { withPageContext } from '@shared/ai/agentPageContext'
import { resolveSessionStream } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { isSelectableAgent } from '@shared/ai/localAgent'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { type AgentEntity, AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'
import {
  type AgentSessionEntity,
  getSessionWorkingDirectory,
  SessionNameEntitySchema
} from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { IpcError } from '@shared/ipc/errors/IpcError'

const SessionIdInputSchema = z.strictObject({
  sessionId: z.string().min(1).max(200)
})

const ProvisionerInputSchema = z.strictObject({
  pluginId: z.string().min(1).max(128),
  provisionerId: z.string().min(1).max(200),
  options: z.json()
})

const CreateSessionInputSchema = z.union([
  z.strictObject({
    agentId: z.string().min(1).max(200),
    name: SessionNameEntitySchema,
    workspaceId: z.undefined().optional(),
    provisioner: z.undefined().optional()
  }),
  z.strictObject({
    agentId: z.string().min(1).max(200),
    name: SessionNameEntitySchema,
    workspaceId: z.string().min(1).max(200),
    provisioner: ProvisionerInputSchema.optional()
  })
]) satisfies z.ZodType<CreateAgentSessionInput>

const SubmitTurnInputSchema = z.strictObject({
  sessionId: z.string().min(1).max(200),
  text: z.string(),
  context: z.array(z.strictObject({ id: z.string(), content: z.string() })).optional()
})

function toAgentSummary(agent: AgentEntity): AgentSummary {
  return { id: agent.id, name: agent.name, model: agent.model ?? null }
}

function toSessionSummary(session: AgentSessionEntity): AgentSessionSummary {
  return {
    id: session.id,
    agentId: session.agentId,
    name: session.name,
    workspaceId: session.workspaceId ?? null,
    workspacePath: getSessionWorkingDirectory(session) ?? null,
    environmentId: session.environmentId ?? null,
    environmentName: session.environment?.name ?? null,
    updatedAt: session.updatedAt
  }
}

function mapEnvironmentError(error: unknown): never {
  if (error instanceof IpcError) {
    if (error.code === WorkspaceEnvironmentErrorCode.CANCELLED) {
      throw new PluginError(PluginErrorCode.CANCELLED, error.message, { outcome: 'unknown' })
    }
    if (error.code === WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, error.message, { outcome: 'response-received' })
    }
    if (error.code === WorkspaceEnvironmentErrorCode.IN_USE) {
      throw new PluginError(PluginErrorCode.CONFLICT, error.message, { outcome: 'response-received' })
    }
  }
  throw error
}

export const agentPluginApi: HostDomainRouter<AgentHostContract> = {
  list: defineHostOperation<AgentHostContract['list']>({
    input: z.void(),
    handler: () =>
      agentService.listAgents({ limit: AGENTS_MAX_LIMIT }).agents.filter(isSelectableAgent).map(toAgentSummary)
  }),
  sessions: {
    get: defineHostOperation<AgentHostContract['sessions']['get']>({
      input: SessionIdInputSchema,
      handler: ({ sessionId }) => {
        try {
          return toSessionSummary(agentSessionService.getConversationById(sessionId))
        } catch (error) {
          if (isDataApiNotFoundError(error)) return null
          throw error
        }
      }
    }),
    create: defineHostOperation<AgentHostContract['sessions']['create']>({
      input: CreateSessionInputSchema,
      handler: async (input, ctx) => {
        ctx.signal.throwIfAborted()
        if (!input.provisioner) {
          return toSessionSummary(
            agentSessionService.create({
              agentId: input.agentId,
              name: input.name,
              workspace: input.workspaceId
                ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: input.workspaceId }
                : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
            })
          )
        }

        const operationId = randomUUID()
        const onAbort = () => workspaceEnvironmentService.cancel(operationId)
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        try {
          const created = await workspaceEnvironmentService.createSession(
            {
              operationId,
              agentId: input.agentId,
              name: input.name,
              workspaceId: input.workspaceId,
              pluginId: input.provisioner.pluginId,
              provisionerId: input.provisioner.provisionerId,
              options: input.provisioner.options
            },
            ctx.onProgress
          )
          return toSessionSummary(created)
        } catch (error) {
          mapEnvironmentError(error)
        } finally {
          ctx.signal.removeEventListener('abort', onAbort)
        }
      }
    })
  },
  turns: {
    submit: defineHostOperation<AgentHostContract['turns']['submit']>({
      input: SubmitTurnInputSchema,
      handler: async ({ sessionId, text, context }, ctx) => {
        agentSessionService.getConversationById(sessionId)
        const dispatchRequest: MainDispatchRequest = {
          trigger: 'submit-message',
          topicId: buildAgentSessionTopicId(sessionId),
          userMessageParts: withPageContext([{ type: 'text', text }], context),
          ...(ctx.interaction.kind === 'headless'
            ? { headless: true }
            : { interactionWindowId: ctx.interaction.windowId })
        }
        try {
          const result = await application.get('AiStreamManager').dispatchCommand(dispatchRequest)
          return result.mode !== 'blocked'
        } catch (error) {
          if (error instanceof AiStreamAdmissionError) {
            throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, error.reason, {
              outcome: 'response-received',
              data: { reason: error.reason }
            })
          }
          throw error
        }
      }
    }),
    cancel: defineHostOperation<AgentHostContract['turns']['cancel']>({
      input: SessionIdInputSchema,
      handler: async ({ sessionId }) => {
        agentSessionService.getConversationById(sessionId)
        const topic = resolveSessionStream(sessionId, (key) => application.get('CacheService').getShared(key))
        await application.get('AiStreamManager').abortAndDrain(topic, 'user-requested')
      }
    })
  }
}
