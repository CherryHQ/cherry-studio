import type { TFunction } from 'i18next'

import type { AgentSessionDeliveryStatus, AgentSessionDeliveryOutcome } from '@shared/ai/agentSessionDelivery'

const DELIVERY_STATUS_LABEL_KEYS = {
  accepted: 'agent.session_delivery.status.accepted',
  consumed: 'agent.session_delivery.status.consumed',
  delivering: 'agent.session_delivery.status.delivering',
  failed: 'agent.session_delivery.status.failed'
} as const

export function getSessionDeliveryStatus(status: string | undefined, t: TFunction) {
  if (status && Object.hasOwn(DELIVERY_STATUS_LABEL_KEYS, status)) {
    return t(DELIVERY_STATUS_LABEL_KEYS[status as AgentSessionDeliveryStatus])
  }
  return t('message.tools.pending')
}

export function getSessionDeliveryProblem(
  status: string | undefined,
  outcome: AgentSessionDeliveryOutcome | null | undefined,
  t: TFunction
) {
  if (status === 'failed') return t('agent.session_delivery.status.failed')
  if (status !== 'consumed') return undefined
  if (outcome === 'failed') return t('agent.session_delivery.execution_failed')
  if (outcome === 'interrupted') return t('agent.session_delivery.execution_interrupted')
  return undefined
}
