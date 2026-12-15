import { Send } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Badge } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'

import type { ResolvedAgentToolPresentation, ToolInput, ToolOutput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import {
  getSessionDeliveryFailureReason,
  getSessionDeliveryStatus,
  isAgentDeliveryMissing,
  shouldPollSessionDelivery
} from './sessionDeliveryStatus'
import { parseSessionSendResult } from './sessionToolResult'

interface SessionSendInput {
  message?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getInput(input: ToolInput | Record<string, unknown> | undefined): SessionSendInput {
  if (!isRecord(input)) return {}
  const record = input as Record<string, unknown>
  return {
    message: typeof record.message === 'string' ? record.message : undefined
  }
}

interface SessionSendProps {
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  hasError?: boolean
  isStreaming?: boolean
  status?: ToolStatus
}

function useLiveDelivery(originSessionId: string | undefined, requestId: string | undefined) {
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
    // Keep polling failed deliveries: a retry from the target window flips them back to
    // accepted, and a stopped cache would leave this card stale until remount or focus.
    // Permanent failures the service refuses to retry stop polling instead.
    {
      refreshInterval: (snapshot) => (snapshot === null ? 0 : shouldPollSessionDelivery(snapshot?.delivery) ? 1000 : 0)
    }
  )
  return live?.delivery
}

function isLiveDeliveryFailed(
  liveDelivery: ReturnType<typeof useLiveDelivery>
): liveDelivery is NonNullable<ReturnType<typeof useLiveDelivery>> {
  return liveDelivery?.status === 'failed' || liveDelivery?.outcome === 'failed'
}

function SessionSendHeader({ output, hasError = false, isStreaming = false, status }: SessionSendProps) {
  const { t } = useTranslation()
  const result = parseSessionSendResult(output)
  const targetSessionName = result
    ? result.delivery?.receiverSnapshot?.sessionName?.trim() || t('message.tools.sessionCreate.untitled')
    : undefined
  const targetAgentName = result?.delivery?.receiverSnapshot?.agentName?.trim()
  const targetLabel = [targetAgentName, targetSessionName].filter(Boolean).join(' / ')
  const liveDelivery = useLiveDelivery(
    result?.originSessionId ?? result?.delivery?.sender?.sessionId,
    result?.requestId
  )
  const actionLabel = isStreaming
    ? t('message.tools.sessionSend.sending')
    : status === 'cancelled'
      ? t('message.tools.cancelled')
      : hasError || status === 'error' || isLiveDeliveryFailed(liveDelivery)
        ? t('message.tools.error')
        : t('message.tools.sessionSend.sent')

  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-info-subtle text-info-subtle-foreground">
        <Send aria-hidden="true" size={12} strokeWidth={1.9} />
      </span>
      <span className="shrink-0">{actionLabel}</span>
      {targetLabel ? (
        <span className="truncate text-foreground" title={targetLabel}>
          {targetLabel}
        </span>
      ) : null}
    </div>
  )
}

function SessionSendBody({ input, output, hasError = false }: SessionSendProps) {
  const { t } = useTranslation()
  const sessionInput = getInput(input)
  const result = parseSessionSendResult(output)
  const originSessionId = result?.originSessionId ?? result?.delivery?.sender?.sessionId
  const requestId = result?.requestId
  const liveDelivery = useLiveDelivery(originSessionId, requestId)
  // A failed outcome outranks the row status: a consumed row reporting the
  // target's failure is still a failure, not a completed send.
  const liveStatus = liveDelivery?.outcome === 'failed' ? 'failed' : (liveDelivery?.status ?? result?.status)
  const isLiveFailed = isLiveDeliveryFailed(liveDelivery)
  const targetSessionName = result
    ? result.delivery?.receiverSnapshot?.sessionName?.trim() || t('message.tools.sessionCreate.untitled')
    : undefined
  const targetAgentName = result?.delivery?.receiverSnapshot?.agentName?.trim()
  const targetLabel = [targetAgentName, targetSessionName].filter(Boolean).join(' / ')
  const message = sessionInput.message?.trim()
  const toolErrorText = hasError ? extractToolErrorText(output) : undefined
  // Fall back to the mapped failure copy when the row carries no error text so
  // a failed delivery never renders its badge with an empty explanation.
  const liveErrorText = isLiveFailed ? getSessionDeliveryFailureReason(liveDelivery, t) : undefined
  const errorText = toolErrorText ?? liveErrorText
  const deliveryStatus = liveStatus ? getSessionDeliveryStatus(liveStatus, t) : undefined

  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-info-border bg-info-subtle text-info-subtle-foreground">
          <Send aria-hidden="true" size={13} strokeWidth={2} />
        </span>
        <div className="min-w-0 flex-1">
          {targetLabel ? (
            <>
              <div className="text-foreground-tertiary text-xs">{t('message.tools.sessionSend.to')}</div>
              <div className="truncate font-medium text-foreground text-sm" title={targetLabel}>
                {targetLabel}
              </div>
            </>
          ) : null}
          {message ? (
            <div className="selectable mt-2 line-clamp-4 whitespace-pre-wrap break-words text-foreground text-sm leading-5">
              {message}
            </div>
          ) : null}
        </div>
        {deliveryStatus ? (
          <Badge
            variant="outline"
            className={`h-5 shrink-0 px-2 py-0 font-medium text-[11px] ${deliveryStatus.className}`}>
            {deliveryStatus.label}
          </Badge>
        ) : null}
      </div>

      {errorText ? (
        <div className="mt-3 rounded-md border border-error-border bg-error-subtle px-2.5 py-2 text-error-subtle-foreground text-xs">
          {errorText}
        </div>
      ) : null}
    </div>
  )
}

export function SessionSendTool({
  input,
  output,
  hasError = false,
  isStreaming = false,
  status
}: SessionSendProps): ResolvedAgentToolPresentation {
  return {
    key: SESSION_SEND_TOOL_NAME,
    header: <SessionSendHeader output={output} hasError={hasError} isStreaming={isStreaming} status={status} />,
    renderBody: () => <SessionSendBody input={input} output={output} hasError={hasError} />,
    bodyClassName: 'max-h-[28rem] border border-border-subtle bg-background-subtle px-3 py-3'
  }
}
