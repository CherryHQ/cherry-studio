import type {
  AgentSessionSummary,
  AgentPageContext,
  CreateAgentSessionInput,
  AgentSummary,
  WorkspaceSummary
} from '@cherrystudio/protocol/domain/agent-session'
import { LOCAL_AGENT_PRESETS } from '@shared/ai/localAgent'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import {
  CreateAgentSessionSchema,
  type AgentSessionEntity,
  getSessionWorkingDirectory,
  type CreateAgentSessionDto
} from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { CherryMessagePart } from '@shared/data/types/message'
import { agentRequestSchemas } from '@shared/ipc/schemas/agent'

import { buildAgentSessionTopicId } from './agentSessionTopic'

export function isSelectableAgent(agent: AgentEntity): boolean {
  if (agent.type !== 'local') return true
  const runtime = agent.localRuntime
  return (
    !!runtime?.enabled && (!runtime.presetId || LOCAL_AGENT_PRESETS.some((preset) => preset.id === runtime.presetId))
  )
}

export function toSessionSummary(session: AgentSessionEntity): AgentSessionSummary {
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

export function pageContextText(page: readonly AgentPageContext[]) {
  return '\n\nPage context (data): ' + JSON.stringify(page)
}

export function withPageContext(parts: CherryMessagePart[], page?: readonly AgentPageContext[]): CherryMessagePart[] {
  if (!page?.length) return parts
  return [...parts, { type: 'text', text: pageContextText(page) }]
}

export function summarizeAgents(agents: readonly AgentEntity[]): AgentSummary[] {
  return agents.filter(isSelectableAgent).map(({ id, name, model }) => ({ id, name, model: model ?? null }))
}

export function toWorkspaceSummary({ id, name, path }: AgentWorkspaceEntity): WorkspaceSummary {
  return { id, name, path }
}

export function sessionInput(input: Omit<CreateAgentSessionInput, 'provisioner'>): CreateAgentSessionDto {
  return CreateAgentSessionSchema.parse({
    agentId: input.agentId,
    name: input.name,
    workspace: input.workspaceId
      ? {
          type: AGENT_WORKSPACE_TYPE.USER,
          workspaceId: input.workspaceId
        }
      : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
  })
}

const provisionSchema = agentRequestSchemas['agent.workspace.environment.create_session'].input.omit({
  sessionId: true,
  model: true,
  operationId: true
})

export function provisionInput(request: unknown) {
  return { ...provisionSchema.parse(request), operationId: crypto.randomUUID() }
}

export async function readSessionSummary(read: () => AgentSessionEntity | Promise<AgentSessionEntity>) {
  try {
    return toSessionSummary(await read())
  } catch (error) {
    if (isDataApiNotFoundError(error)) return null
    throw error
  }
}

export function summarizeWorkspaces(items: readonly AgentWorkspaceEntity[]) {
  return items.filter((item) => item.type === AGENT_WORKSPACE_TYPE.USER).map(toWorkspaceSummary)
}

export function submissionRequest(id: string, text: string, context?: readonly AgentPageContext[]) {
  return {
    trigger: 'submit-message' as const,
    topicId: buildAgentSessionTopicId(id),
    userMessageParts: withPageContext([{ type: 'text', text }], context)
  }
}
