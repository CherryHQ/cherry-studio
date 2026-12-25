import { ArrowRight, Send } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import type { ResolvedAgentToolPresentation, ToolInput, ToolOutput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import {
  getSessionDeliveryFailureReason,
  getSessionDeliveryProblem,
  getSessionDeliveryStatus
} from './sessionDeliveryStatus'
import { SessionTargetLink } from './SessionTargetLink'
import { parseSessionSendResult, type SessionSendResult } from './sessionToolResult'
import { useLiveSessionDelivery } from './useLiveSessionDelivery'

interface SessionSendProps {
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  hasError?: boolean
  isStreaming?: boolean
  status?: ToolStatus
}

function SessionSendHeader({
  result,
  targetId,
  hasError,
  isStreaming,
  status
}: Pick<SessionSendProps, 'hasError' | 'isStreaming' | 'status'> & { result?: SessionSendResult; targetId?: string }) {
  const { t } = useTranslation()
  // The tool output is frozen at accept time, so poll the live delivery
  // projection (DataApi): an admission failure after accept must surface on
  // the sender header instead of keeping the "Sent to" success claim.
  const originSessionId = result?.originSessionId ?? result?.delivery?.sender?.sessionId
  const requestId = result?.requestId
  const { live } = useLiveSessionDelivery(originSessionId, requestId)
  const liveDelivery = live?.delivery
  const isLiveFailed = liveDelivery?.status === 'failed' || liveDelivery?.outcome === 'failed'
  const receiver = result?.delivery?.receiverSnapshot
  const failed = hasError || status === 'error' || isLiveFailed
  const action =
    status === 'cancelled'
      ? t('message.tools.cancelled')
      : failed
        ? t('message.tools.error')
        : isStreaming
          ? t('message.tools.sessionSend.sending')
          : t('message.tools.sessionSend.to')
  const available = !hasError && status !== 'error' && status !== 'cancelled'
  // A failed outcome outranks the row status: a consumed row reporting the
  // target's failure is still a failure, not a completed send.
  const effectiveStatus = isLiveFailed ? 'failed' : (liveDelivery?.status ?? result?.status)
  const effectiveOutcome = liveDelivery?.outcome ?? result?.outcome
  const delivery = available ? effectiveStatus : undefined
  const sessionId = available ? result?.delivery?.receiver?.sessionId : undefined
  const sessionName =
    receiver?.sessionName?.trim() ||
    (receiver && sessionId && delivery !== 'failed' ? t('message.tools.sessionCreate.untitled') : targetId)
  const target = [receiver?.agentName?.trim(), sessionName].filter(Boolean).join(' / ')
  const problem = getSessionDeliveryProblem(delivery, effectiveOutcome, t)
  // Fall back to the mapped failure copy when the row carries no error text so
  // a failed delivery never renders its badge with an empty explanation.
  const failureReason = isLiveFailed ? getSessionDeliveryFailureReason(liveDelivery, t) : undefined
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
      {failureReason && (
        <span className="min-w-0 truncate text-xs text-error" title={failureReason}>
          {failureReason}
        </span>
      )}
    </span>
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
    renderBody:
      message || error
        ? () => (
            <>
              {message && <div className="selectable whitespace-pre-wrap break-words text-sm leading-5">{message}</div>}
              {error && <div className="text-xs text-error">{error}</div>}
            </>
          )
        : undefined,
    bodyClassName: 'max-h-[28rem] pl-5 py-1'
  }
}
