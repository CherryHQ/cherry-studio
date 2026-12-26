import type { TFunction } from 'i18next'

import type { ActionAvailabilityInput } from '@renderer/components/chat/actions/menuPresentation'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import type { AgentSessionForkAvailabilityDecision, AgentSessionForkFailureReason } from '@shared/ai/agentSessionFork'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'

export function agentSessionForkAvailability(
  t: TFunction,
  message: MessageListItem,
  actions?: AgentSessionHistoryActions,
  availability?: AgentSessionForkAvailabilityDecision
): ActionAvailabilityInput {
  if (message.role !== 'assistant') return false
  const failure =
    message.isRunBoundary === false || message.status !== 'success'
      ? 'not_turn_boundary'
      : actions
        ? actions.fork
        : 'unsupported_checkpoint'
  if (failure) return { visible: true, enabled: false, reason: agentSessionForkReasonLabel(t, failure) }
  if (!availability) return { visible: true, enabled: false }
  if (availability.enabled !== false) return { visible: true, enabled: true }
  return {
    visible: true,
    enabled: false,
    reason: agentSessionForkReasonLabel(t, availability.reason)
  }
}

/** Static keys keep runtime errors visible to the translation tooling. */
export function agentSessionForkReasonLabel(t: TFunction, reason: AgentSessionForkFailureReason): string {
  switch (reason) {
    case 'cancelled':
      return t('message.tools.cancelled')
    case 'runtime_unsupported':
      return t('agent_session_fork.runtime_unsupported')
    case 'legacy_history':
      return t('agent_session_fork.legacy_history')
    case 'not_turn_boundary':
      return t('agent_session_fork.not_turn_boundary')
    case 'history_missing':
      return t('agent_session_fork.history_missing')
    case 'history_corrupt':
      return t('agent_session_fork.history_corrupt')
    case 'unsupported_checkpoint':
      return t('agent_session_fork.unsupported_checkpoint')
    case 'source_changed':
    case 'history_changed':
      return t('agent_session_fork.history_changed')
    case 'workspace_changed':
      return t('agent_session_fork.workspace_changed')
    case 'workspace_unsupported_file':
      return t('agent_session_fork.workspace_unsupported_file')
    case 'source_missing':
    case 'operation_failed':
      return t('agent_session_fork.operation_failed')
  }
}
