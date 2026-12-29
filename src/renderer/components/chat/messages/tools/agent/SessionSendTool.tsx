import { ArrowRight, Send } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { ipcApi } from '@renderer/ipc'
import { SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import type { ResolvedAgentToolPresentation, ToolInput, ToolOutput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import {
  getSessionDeliveryFailureReason,
  getSessionDeliveryProblem,
  getSessionDeliveryStatus,
  isAgentDeliveryMissing,
  shouldPollSessionDelivery
} from './sessionDeliveryStatus'
import { SessionTargetLink } from './SessionTargetLink'
import { parseSessionSendResult, type SessionSendResult } from './sessionToolResult'

interface SessionSendProps {
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  hasError?: boolean
  isStreaming?: boolean
  status?: ToolStatus
}

function useLiveDelivery(result: SessionSendResult | undefined) {
  const originSessionId = result?.originSessionId ?? result?.delivery?.sender?.sessionId
  const requestId = result?.requestId
  const { data: live } = useSWR(
    originSessionId && requestId ? ['agent-delivery', originSessionId, requestId] : null,
    () =>
      ipcApi
        .request('ai.agent.delivery.read', { originSessionId: originSessionId!, requestId: requestId! })
        // A deleted row can never come back: report it as an explicit miss so
        // the card stops polling and keeps the frozen accept-time presentation.
        // Other read errors keep SWR's default retry behavior for transient failures.
        .catch((error: unknown) => {
          if (isAgentDeliveryMissing(error)) return null
          throw error
        }),
    // Keep polling failed deliveries: a retry from the target window flips them
    // back to accepted, and a stopped cache would leave this card stale until
    // remount or focus. Permanent failures the service refuses to retry stop.
    {
      refreshInterval: (snapshot) => (snapshot === null ? 0 : shouldPollSessionDelivery(snapshot?.delivery) ? 1000 : 0)
    }
  )
  return live
}

function SessionSendHeader({
  result,
  targetId,
  hasError,
  isStreaming,
  status
}: Pick<SessionSendProps, 'hasError' | 'isStreaming' | 'status'> & { result?: SessionSendResult; targetId?: string }) {
  const { t } = useTranslation()
  // The frozen result only proves the accept-time state; poll the live row so
  // an admission failure (or a target-side retry) un-stales the header.
  const liveDelivery = useLiveDelivery(result)?.delivery
  const receiver = result?.delivery?.receiverSnapshot
  const toolFailed = hasError || status === 'error'
  const liveFailed = liveDelivery?.status === 'failed'
  const failed = toolFailed || liveFailed
  const action =
    status === 'cancelled'
      ? t('message.tools.cancelled')
      : failed
        ? t('message.tools.error')
        : isStreaming
          ? t('message.tools.sessionSend.sending')
          : t('message.tools.sessionSend.to')
  const available = !toolFailed && status !== 'cancelled'
  const delivery = available ? (liveDelivery?.status ?? result?.status) : undefined
  const sessionId = available ? result?.delivery?.receiver?.sessionId : undefined
  const sessionName =
    receiver?.sessionName?.trim() ||
    (receiver && sessionId && delivery !== 'failed' ? t('message.tools.sessionCreate.untitled') : targetId)
  const target = [receiver?.agentName?.trim(), sessionName].filter(Boolean).join(' / ')
  const problem = getSessionDeliveryProblem(delivery, liveDelivery?.outcome ?? result?.outcome, t)
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Send aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      {result?.senderLabel && target && delivery ? (
        <>
          <OverflowTitle title={result.senderLabel}>
            <span className="truncate">{result.senderLabel}</span>
          </OverflowTitle>
          <ArrowRight aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="sr-only">{action}</span>
        </>
      ) : (
        <span className="shrink-0">{action}</span>
      )}
      {target && <SessionTargetLink label={target} sessionId={sessionId} />}
      {delivery && delivery !== 'failed' && (
        <span className="shrink-0 text-xs text-muted-foreground">{getSessionDeliveryStatus(delivery, t)}</span>
      )}
      {problem && <span className="shrink-0 text-xs text-error">{problem}</span>}
    </span>
  )
}

function SessionSendBody({
  message,
  toolError,
  result
}: {
  message?: string
  toolError?: string
  result?: SessionSendResult
}) {
  const { t } = useTranslation()
  const liveDelivery = useLiveDelivery(result)?.delivery
  const isLiveFailed = liveDelivery?.status === 'failed' || liveDelivery?.outcome === 'failed'
  // Fall back to the mapped failure copy when the row carries no error text so
  // a failed delivery never renders with an empty explanation.
  const liveErrorText = isLiveFailed ? getSessionDeliveryFailureReason(liveDelivery, t) : undefined
  const error = toolError ?? liveErrorText
  if (!message && !error) return null
  return (
    <>
      {message && <div className="selectable whitespace-pre-wrap break-words text-sm leading-5">{message}</div>}
      {error && <div className="text-xs text-error">{error}</div>}
    </>
  )
}

export function SessionSendTool({
  input,
  output,
  hasError,
  isStreaming,
  status
}: SessionSendProps): ResolvedAgentToolPresentation {
  const result = parseSessionSendResult(output)
  const args = isPlainRecord(input) ? (input as Record<string, unknown>) : undefined
  const message = nonEmptyString(args?.message)
  const targetId = result?.delivery?.receiver?.sessionId || nonEmptyString(args?.target_session_id)
  const error = hasError || status === 'error' ? extractToolErrorText(output) : undefined
  return {
    interactiveHeader: true,
    key: SESSION_SEND_TOOL_NAME,
    header: (
      <SessionSendHeader
        result={result}
        targetId={targetId}
        hasError={hasError}
        isStreaming={isStreaming}
        status={status}
      />
    ),
    // Mount the body whenever a live read could later surface a failure, so
    // the body component (not this presentation factory) owns the SWR hook.
    renderBody:
      message || error || result?.requestId
        ? () => <SessionSendBody message={message} toolError={error} result={result} />
        : undefined,
    bodyClassName: 'max-h-[28rem] pl-5 py-1'
  }
}
