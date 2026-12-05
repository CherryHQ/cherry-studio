import type { TFunction } from 'i18next'

import {
  hasPreAdmissionFailureProof,
  isDeliveryErrorRetryable,
  type AgentSessionDeliveryStatus
} from '@shared/ai/agentSessionDelivery'

const DELIVERY_STATUS_LABEL_KEYS = {
  accepted: 'agent.session_delivery.status.accepted',
  consumed: 'agent.session_delivery.status.consumed',
  delivering: 'agent.session_delivery.status.delivering',
  failed: 'agent.session_delivery.status.failed'
} as const

const DELIVERY_STATUS_CLASS_NAMES: Record<AgentSessionDeliveryStatus, string> = {
  accepted: 'border-info-border bg-info-subtle text-info-subtle-foreground',
  consumed: 'border-success-border bg-success-subtle text-success-subtle-foreground',
  delivering: 'border-info-border bg-info-subtle text-info-subtle-foreground',
  failed: 'border-error-border bg-error-subtle text-error-subtle-foreground'
}

export function getSessionDeliveryStatus(status: string | undefined, t: TFunction) {
  if (status && Object.hasOwn(DELIVERY_STATUS_LABEL_KEYS, status)) {
    const deliveryStatus = status as AgentSessionDeliveryStatus
    return {
      className: DELIVERY_STATUS_CLASS_NAMES[deliveryStatus],
      label: t(DELIVERY_STATUS_LABEL_KEYS[deliveryStatus])
    }
  }

  return {
    className: DELIVERY_STATUS_CLASS_NAMES.accepted,
    label: t('message.tools.pending')
  }
}

/**
 * Sender cards poll the live delivery read so a target-side retry un-stales them.
 * Keep polling failed deliveries that retry can still flip back to accepted, but
 * stop for consumed rows and for permanent failures the service refuses to retry.
 */
export function shouldPollSessionDelivery(
  delivery?: {
    status?: string | null
    error?: { code?: string | null } | null
    admittedBeforeFailure?: boolean | null
  } | null
): boolean {
  const status = delivery?.status
  // No snapshot yet: keep polling until the first read lands.
  if (!status) return true
  if (status === 'consumed') return false
  if (status === 'failed' && !isDeliveryErrorRetryable(delivery?.error?.code ?? null)) return false
  // A failure recorded after admission can never flip back via retry, nor can a
  // legacy interruption without pre-admission proof.
  if (status === 'failed' && !hasPreAdmissionFailureProof(delivery)) return false
  return true
}
