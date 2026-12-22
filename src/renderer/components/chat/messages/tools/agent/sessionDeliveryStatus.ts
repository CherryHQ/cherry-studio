import type { TFunction } from 'i18next'

import {
  hasPreAdmissionFailureProof,
  isDeliveryErrorRetryable,
  type AgentDelegationSnapshot,
  type AgentSessionDelivery,
  type AgentSessionDeliveryOutcome,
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
 * empty failure indication. A completion result row whose sender-side dispatch
 * failed records that failure separately (`dispatchFailure`) while keeping the
 * reported target error frozen, so the dispatch failure is what explains a
 * failed row whose reported outcome did not fail.
 */
export function getSessionDeliveryFailureReason(
  delivery:
    | {
        error?: AgentSessionDelivery['error']
        dispatchFailure?: AgentSessionDelivery['dispatchFailure']
      }
    | null
    | undefined,
  t: TFunction
): string | undefined {
  if (!delivery) return undefined
  const shownError = delivery.dispatchFailure ?? delivery.error
  if (shownError?.message) return shownError.message
  return t(getDeliveryFailureMessageKey(shownError?.code))
}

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
