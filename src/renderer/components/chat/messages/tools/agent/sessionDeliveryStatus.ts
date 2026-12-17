import type { TFunction } from 'i18next'

import {
  hasPreAdmissionFailureProof,
  isDeliveryErrorRetryable,
  type AgentDelegationSnapshot,
  type AgentSessionDelivery,
  type AgentSessionDeliveryStatus
} from '@shared/ai/agentSessionDelivery'
import { isAgentDeliveryNotFoundError } from '@shared/ipc/errors/ai'

const ERROR_I18N_KEYS: Record<string, string> = {
  TARGET_UNAVAILABLE: 'agent.session_delivery.error.target_unavailable',
  TARGET_AGENT_DELETED: 'agent.session_delivery.error.target_agent_deleted',
  TARGET_SESSION_DELETED: 'agent.session_delivery.error.target_session_deleted',
  TARGET_SESSION_NOT_FOUND: 'agent.session_delivery.error.target_session_deleted',
  TARGET_SESSION_ORPHANED: 'agent.session_delivery.error.target_session_deleted',
  CALLER_SESSION_DELETED: 'agent.session_delivery.error.caller_session_deleted',
  DELIVERY_TURN_DELETED: 'agent.session_delivery.error.delivery_turn_deleted',
  SENDER_FORBIDDEN: 'agent.session_delivery.error.sender_forbidden',
  SESSION_TOOL_FORBIDDEN: 'agent.session_delivery.error.sender_forbidden',
  CANCELLED: 'agent.session_delivery.error.cancelled',
  TURN_START_INTERRUPTED: 'agent.session_delivery.error.interrupted',
  INTERNAL_ERROR: 'agent.session_delivery.error.generic'
}

export function getDeliveryFailureMessageKey(code?: string | null): string {
  if (code && ERROR_I18N_KEYS[code]) return ERROR_I18N_KEYS[code]
  return 'agent.session_delivery.error.generic'
}

/**
 * Failure text for the sender cards. The frozen tool result already carries the
 * service message, so keep showing it when present; fall back to the mapped
 * copy when the row carries no error text so a failed delivery never shows an
 * empty failure indication.
 */
export function getSessionDeliveryFailureReason(
  delivery: Pick<AgentSessionDelivery, 'error'> | null | undefined,
  t: TFunction
): string | undefined {
  if (!delivery) return undefined
  if (delivery.error?.message) return delivery.error.message
  return t(getDeliveryFailureMessageKey(delivery.error?.code))
}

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

/**
 * A delivery row deleted before the sender card ever read it can never come
 * back: stop both the refresh interval and SWR's error retries for it. Other
 * read errors keep the default retry behavior for transient failures.
 */
export function isAgentDeliveryMissing(error: unknown): boolean {
  return isAgentDeliveryNotFoundError(error)
}

/**
 * The delegation card resolves the live retry through the original receipt, so
 * a retryable terminal failure must keep polling: otherwise a retry from a
 * detached target window leaves the mounted card stale until refocus/remount.
 */
export function shouldPollDelegationRead(
  snapshot?: Pick<AgentDelegationSnapshot, 'terminal' | 'delivery'> | null
): boolean {
  if (!snapshot) return true
  if (!snapshot.terminal) return true
  return shouldPollSessionDelivery(snapshot.delivery)
}
