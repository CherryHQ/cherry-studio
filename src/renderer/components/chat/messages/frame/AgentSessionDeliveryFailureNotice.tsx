import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { hasPreAdmissionFailureProof, isDeliveryErrorRetryable } from '@shared/ai/agentSessionDelivery'
import { extractAgentSessionId } from '@shared/ai/agentSessionTopic'

import { getDeliveryFailureMessageKey } from '../tools/agent/sessionDeliveryStatus'
import type { MessageListItem } from '../types'

export function AgentSessionDeliveryFailureNotice({ message }: { message: MessageListItem }) {
  const { t } = useTranslation()
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<string>()
  const delivery = message.delivery
  if (!delivery) return null
  const failed = delivery.status === 'failed' || delivery.outcome === 'failed'
  if (!failed) return null

  // A completion result row keeps its frozen reported error; a sender-side
  // dispatch failure is recorded separately and is what this notice explains.
  const dispatchFailure = delivery.dispatchFailure
  const shownError = dispatchFailure ?? delivery.error
  const reasonKey = getDeliveryFailureMessageKey(shownError?.code)
  const reason =
    reasonKey === 'agent.session_delivery.error.generic' && shownError?.message ? shownError.message : t(reasonKey)
  // A failure recorded after admission means the target turn started and then
  // failed: headline it as a run failure, not as a turn that never ran.
  const failureHeadlineKey = dispatchFailure
    ? dispatchFailure.admittedBeforeFailure
      ? 'agent.session_delivery.error.generic'
      : 'agent.session_delivery.failed.message'
    : hasPreAdmissionFailureProof(delivery)
      ? 'agent.session_delivery.failed.message'
      : 'agent.session_delivery.error.generic'
  // Request rows requeue by minting a follow-up. A result row flips the same
  // row back only when its sender-side dispatch failure predates admission:
  // the reported target work already ran exactly once, and the receiver turn
  // never started. Permanent failures, post-admission failures, legacy
  // interruptions without proof, and retried attempts stay ineligible.
  // Legacy result rows carry a sender-side dispatch failure as the primary
  // error (recorded before `dispatchFailure` existed). On a finalized result
  // (`sourceMessageId` present) an explicit pre-admission marker with a
  // retryable code can only be that encoding, so flipping the same row is the
  // sender's only way to consume the completion callback.
  const legacyResultRowRetryable =
    !dispatchFailure &&
    delivery.sourceMessageId != null &&
    delivery.admittedBeforeFailure === false &&
    isDeliveryErrorRetryable(delivery.error?.code)
  const canRetryResultRow =
    delivery.status === 'failed' &&
    delivery.inReplyTo != null &&
    ((dispatchFailure != null &&
      !dispatchFailure.admittedBeforeFailure &&
      isDeliveryErrorRetryable(dispatchFailure.code)) ||
      legacyResultRowRetryable)
  const canRetry =
    canRetryResultRow ||
    (delivery.status === 'failed' &&
      delivery.inReplyTo == null &&
      isDeliveryErrorRetryable(delivery.error?.code) &&
      hasPreAdmissionFailureProof(delivery) &&
      !delivery.retriedAsRequestId)
  const sessionId = (() => {
    try {
      return extractAgentSessionId(message.topicId)
    } catch {
      return undefined
    }
  })()

  const retry = async () => {
    if (!sessionId || !canRetry || retrying) return
    setRetrying(true)
    setRetryError(undefined)
    try {
      const ok = await ipcApi.request('ai.agent.delivery.retry', { sessionId, messageId: message.id })
      if (!ok) setRetryError(t('agent.session_delivery.retry_failed'))
    } catch (cause) {
      setRetryError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div
      role="alert"
      className="mt-2 rounded-md border border-error-border bg-error-subtle px-2.5 py-2 text-error-subtle-foreground text-xs">
      <div className="font-medium">{t(failureHeadlineKey)}</div>
      {reason ? <div className="mt-0.5 break-words">{reason}</div> : null}
      {shownError?.code ? <div className="mt-0.5 font-mono text-[10px] opacity-70">{shownError.code}</div> : null}
      {retryError ? <div className="mt-1 break-words">{retryError}</div> : null}
      {sessionId && canRetry ? (
        <div className="mt-1.5">
          <Button variant="outline" size="sm" disabled={retrying} onClick={() => void retry()}>
            {retrying ? t('agent.session_delivery.retrying') : t('agent.session_delivery.retry')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
