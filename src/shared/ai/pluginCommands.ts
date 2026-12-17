import type {
  AgentPageContext,
  CreateAgentSessionInput,
  WorkspaceEnvironmentProgress
} from '@cherrystudio/protocol/domain/agent-session'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import {
  sessionInput,
  summarizeAgents,
  toSessionSummary,
  toWorkspaceSummary,
  withPageContext
} from '@shared/ai/pluginAgent'
import type { AiStreamOpenRequest } from '@shared/ai/transport'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { AGENTS_MAX_LIMIT, type AgentEntity } from '@shared/data/api/schemas/agents'
import {
  CreateAgentSessionSchema,
  type CreateAgentSessionDto,
  type AgentSessionEntity
} from '@shared/data/api/schemas/agentSessions'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentWorkspaceEntity,
  RegisterAgentWorkspaceSchema
} from '@shared/data/api/schemas/agentWorkspaces'
import { agentRequestSchemas } from '@shared/ipc/schemas/agent'

const provisionSchema = agentRequestSchemas['agent.workspace.environment.create_session'].input
type Provision = ReturnType<typeof provisionSchema.parse>
type StreamKey = ReturnType<typeof AGENT_SESSION_STREAM_TOPIC_CACHE_KEY>
type Submit = Extract<AiStreamOpenRequest, { trigger: 'submit-message' }>
type Result<T> = T | Promise<T>

interface PluginCommandTransport {
  listAgents(limit: number): Result<readonly AgentEntity[]>
  getSession(id: string): Result<AgentSessionEntity>
  createSession(input: CreateAgentSessionDto): Result<AgentSessionEntity>
  provision(
    input: Provision,
    progress: (value: WorkspaceEnvironmentProgress) => void
  ): { result: Promise<AgentSessionEntity>; cancel: () => void }
  listWorkspaces(): Result<readonly AgentWorkspaceEntity[]>
  registerWorkspace(input: ReturnType<typeof RegisterAgentWorkspaceSchema.parse>): Result<AgentWorkspaceEntity>
  submit(id: string, request: Submit): Promise<{ mode: string }>
  streamTopic(key: StreamKey): string | null | undefined
  cancel(id: string, topic: string): Promise<void>
}

export function resolveSessionStream(id: string, read: PluginCommandTransport['streamTopic']) {
  return read(AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(id)) ?? buildAgentSessionTopicId(id)
}

export function createPluginCommands(transport: PluginCommandTransport) {
  return {
    agent: {
      async list() {
        return summarizeAgents(await transport.listAgents(AGENTS_MAX_LIMIT))
      },
      sessions: {
        async get(id: string) {
          try {
            return toSessionSummary(await transport.getSession(id))
          } catch (error) {
            if (isDataApiNotFoundError(error)) return null
            throw error
          }
        },
        create(input: CreateAgentSessionInput, progress: (value: WorkspaceEnvironmentProgress) => void) {
          if (!input.provisioner) {
            const dto = CreateAgentSessionSchema.parse(sessionInput(input))
            return { result: Promise.resolve(transport.createSession(dto)).then(toSessionSummary) }
          }
          const { pluginId, provisionerId, options: config } = input.provisioner
          const request = provisionSchema.parse({
            operationId: crypto.randomUUID(),
            agentId: input.agentId,
            name: input.name,
            workspaceId: input.workspaceId,
            pluginId,
            provisionerId,
            options: config
          })
          const { result, cancel } = transport.provision(request, progress)
          return { result: result.then(toSessionSummary), cancel }
        }
      },
      turns: {
        async submit(id: string, text: string, context?: readonly AgentPageContext[]) {
          const result = await transport.submit(id, {
            trigger: 'submit-message',
            topicId: buildAgentSessionTopicId(id),
            userMessageParts: withPageContext([{ type: 'text', text }], context)
          })
          return result.mode !== 'blocked'
        },
        async cancel(id: string) {
          await transport.cancel(id, resolveSessionStream(id, transport.streamTopic))
        }
      }
    },
    workspace: {
      async list() {
        return (await transport.listWorkspaces())
          .filter((w) => w.type === AGENT_WORKSPACE_TYPE.USER)
          .map(toWorkspaceSummary)
      },
      async register(path: string, name?: string) {
        return toWorkspaceSummary(
          await transport.registerWorkspace(RegisterAgentWorkspaceSchema.parse({ path, ...(name ? { name } : {}) }))
        )
      }
    }
  }
}
