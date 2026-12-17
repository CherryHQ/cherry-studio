import type {
  AgentSessionSummary,
  AgentPageContext,
  CreateAgentSessionInput,
  AgentSummary,
  WorkspaceSummary
} from '@cherrystudio/protocol/domain/agent-session'
import { LOCAL_AGENT_PRESETS } from '@shared/ai/localAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import {
  type AgentSessionEntity,
  getSessionWorkingDirectory,
  type CreateAgentSessionDto
} from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { CherryMessagePart } from '@shared/data/types/message'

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

export function sessionInput(input: CreateAgentSessionInput): CreateAgentSessionDto {
  return {
    agentId: input.agentId,
    name: input.name,
    workspace: input.workspaceId
      ? {
          type: AGENT_WORKSPACE_TYPE.USER,
          workspaceId: input.workspaceId
        }
      : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
  }
}
