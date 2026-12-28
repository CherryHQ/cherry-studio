import { useMemo } from 'react'

import { useAgent } from '@renderer/hooks/agent/useAgent'
import type { AgentSessionSource } from '@renderer/hooks/agent/useSession'
import { useModelById } from '@renderer/hooks/useModel'
import { parseAgentConfiguration } from '@renderer/utils/agent/utils'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'
import type { Model } from '@shared/data/types/model'

export interface AgentConversationResources {
  agent?: AgentEntity
  agentLoading: boolean
  model?: Model
  modelLoading: boolean
}

export interface AgentConversationBootstrap {
  session: AgentSessionEntity | null
  sessionLoading: boolean
  sessionSource: AgentSessionSource
  resources: AgentConversationResources
}

interface UseAgentConversationBootstrapOptions {
  session: AgentSessionEntity | null
  sessionLoading: boolean
  sessionSource: AgentSessionSource
  agentHint?: AgentEntity | Pick<AgentEntity, 'id' | 'model'>
}

function isFullAgentHint(hint: UseAgentConversationBootstrapOptions['agentHint']): hint is AgentEntity {
  return Boolean(hint && 'type' in hint && 'name' in hint)
}

/**
 * Page-owned read model for the active agent conversation.
 *
 * The list agent provides an optimistic fallback while the canonical by-id agent query is still
 * resolving so switching between agents does not blank top-bar controls or delay model lookup.
 * Once the by-id query resolves (or returns NOT_FOUND), its value is authoritative.
 */
export function useAgentConversationBootstrap({
  session,
  sessionLoading,
  sessionSource,
  agentHint
}: UseAgentConversationBootstrapOptions): AgentConversationBootstrap {
  const agentId = session?.agentId ?? null
  const { agent: canonicalAgent, error: agentError, isLoading: canonicalAgentLoading } = useAgent(agentId)
  const isAgentNotFound = isDataApiNotFoundError(agentError)
  const optimisticHintAgent = useMemo<AgentEntity | undefined>(() => {
    if (!agentId || !isFullAgentHint(agentHint) || agentHint.id !== agentId) return undefined
    return {
      ...agentHint,
      configuration: parseAgentConfiguration(agentHint.configuration, {
        entityId: agentHint.id,
        entityType: 'agent'
      })
    }
  }, [agentHint, agentId])
  const agent = canonicalAgent ?? (!isAgentNotFound && canonicalAgentLoading ? optimisticHintAgent : undefined)
  const agentLoading = !agent && canonicalAgentLoading
  const hintedModelId = agentHint?.id === agentId ? agentHint.model : undefined
  // The list hint only covers the agent query's loading window: once it resolves,
  // its value wins even when null, so a model-less agent never revives the hint.
  const modelId =
    session?.model ?? (canonicalAgent ? canonicalAgent.model : canonicalAgentLoading ? hintedModelId : undefined)
  const { model, isLoading: modelLoading } = useModelById(modelId)

  const resources = useMemo<AgentConversationResources>(
    () => ({ agent, agentLoading, model, modelLoading }),
    [agent, agentLoading, model, modelLoading]
  )

  return useMemo(
    () => ({ session, sessionLoading, sessionSource, resources }),
    [resources, session, sessionLoading, sessionSource]
  )
}
