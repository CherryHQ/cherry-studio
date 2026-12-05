import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { hasPreAdmissionFailureProof, isDeliveryErrorRetryable } from '@shared/ai/agentSessionDelivery'
import { extractAgentSessionId } from '@shared/ai/agentSessionTopic'

import type { MessageListItem } from '../types'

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

export function AgentSessionDeliveryFailureNotice({ message }: { message: MessageListItem }) {
  const { t } = useTranslation()
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<string>()
  const delivery = message.delivery
  if (!delivery) return null
  const failed = delivery.status === 'failed' || delivery.outcome === 'failed'
  if (!failed) return null

  const reasonKey = getDeliveryFailureMessageKey(delivery.error?.code)
  const reason =
    reasonKey === 'agent.session_delivery.error.generic' && delivery.error?.message
      ? delivery.error.message
      : t(reasonKey)
  // Only rows still in failed status can requeue. A result row reporting the target's
  // failure (accepted + outcome failed) has nothing to retry from this session, and
  // neither do permanent failures the service refuses to retry, failures recorded
  // after admission (retrying would run the input twice), legacy interruptions
  // without pre-admission proof, nor attempts that already produced a follow-up.
  const canRetry =
    delivery.status === 'failed' &&
    isDeliveryErrorRetryable(delivery.error?.code) &&
    hasPreAdmissionFailureProof(delivery) &&
    !delivery.retriedAsRequestId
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
      <div className="font-medium">{t('agent.session_delivery.failed.message')}</div>
      <div className="mt-0.5 break-words">{reason}</div>
      {delivery.error?.code ? (
        <div className="mt-0.5 font-mono text-[10px] opacity-70">{delivery.error.code}</div>
      ) : null}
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
