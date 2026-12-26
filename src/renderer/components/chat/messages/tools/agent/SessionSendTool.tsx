import { ArrowRight, Send } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import type { ResolvedAgentToolPresentation, ToolInput, ToolOutput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import { getSessionDeliveryProblem, getSessionDeliveryStatus } from './sessionDeliveryStatus'
import { SessionTargetLink } from './SessionTargetLink'
import { parseSessionSendResult, type SessionSendResult } from './sessionToolResult'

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
  const receiver = result?.delivery?.receiverSnapshot
  const failed = hasError || status === 'error'
  const action =
    status === 'cancelled'
      ? t('message.tools.cancelled')
      : failed
        ? t('message.tools.error')
        : isStreaming
          ? t('message.tools.sessionSend.sending')
          : t('message.tools.sessionSend.to')
  const available = !failed && status !== 'cancelled'
  const delivery = available ? result?.status : undefined
  const sessionId = available ? result?.delivery?.receiver?.sessionId : undefined
  const sessionName =
    receiver?.sessionName?.trim() ||
    (receiver && sessionId && delivery !== 'failed' ? t('message.tools.sessionCreate.untitled') : targetId)
  const target = [receiver?.agentName?.trim(), sessionName].filter(Boolean).join(' / ')
  const problem = getSessionDeliveryProblem(delivery, result?.outcome, t)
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
