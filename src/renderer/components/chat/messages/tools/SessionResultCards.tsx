import { MousePointerClick } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Tooltip } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { AGENT_DELEGATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

import { useOptionalMessageListActions } from '../MessageListProvider'
import {
  getSessionDeliveryFailureReason,
  getSessionDeliveryStatus,
  getSessionToolTargets,
  isAgentDeliveryMissing,
  parseSessionSendResult,
  shouldPollSessionDelivery,
  type SessionToolTarget
} from './agent'
import { AgentDelegationCard } from './AgentDelegationCard'
import type { ToolResponseLike } from './toolResponse'
import { useToolResponsePreview } from './useToolResponsePreview'

const KIND_LABEL_KEYS = {
  create: 'message.tools.sessionCreate.created',
  read: 'message.tools.sessionRead.read',
  search: 'message.tools.sessionSearch.found',
  send: 'message.tools.sessionSend.sent'
} as const satisfies Record<SessionToolTarget['kind'], string>

export const SessionResultCards = React.memo(function SessionResultCards({
  toolResponses
}: {
  toolResponses: ToolResponseLike[]
}) {
  return (
    <div className="mt-3 flex w-[calc(100%-2.5rem)] flex-col gap-2 empty:hidden" data-testid="session-result-cards">
      {toolResponses.map((toolResponse) => (
        <SessionToolResultCards key={toolResponse.toolCallId ?? toolResponse.id} toolResponse={toolResponse} />
      ))}
    </div>
  )
})

function SessionToolResultCards({ toolResponse }: { toolResponse: ToolResponseLike }) {
  const { toolResponse: resolvedToolResponse } = useToolResponsePreview(toolResponse)
  const targets = getSessionToolTargets(resolvedToolResponse)
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions()

  if (
    [AGENT_DELEGATE_TOOL_NAME, `mcp__cherry-tools__${AGENT_DELEGATE_TOOL_NAME}`].includes(
      resolvedToolResponse.tool.name
    )
  )
    return <AgentDelegationCard output={resolvedToolResponse.response} />

  if (targets.length === 0) return null

  return (
    <>
      {targets.map((target) => {
        if (target.kind === 'send') {
          return <SessionSendResultCard key={target.renderKey} toolResponse={resolvedToolResponse} target={target} />
        }
        const label = t(KIND_LABEL_KEYS[target.kind])
        const openLabel = t('message.tools.sessionCreate.open')
        const sessionName = target.sessionName || t('message.tools.sessionCreate.untitled')
        const targetLabel = [target.agentName, sessionName].filter(Boolean).join(' / ')
        const route = CONVERSATION_ROUTES[target.conversationType]

        return (
          <div
            key={target.renderKey}
            className="flex min-h-14 w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-background px-3 py-2.5">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background-subtle text-muted-foreground">
              <MousePointerClick aria-hidden="true" size={16} strokeWidth={1.8} />
            </span>
            <div className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="shrink-0 text-muted-foreground text-sm">{label}</span>
              <Tooltip content={targetLabel} classNames={{ placeholder: 'min-w-0' }}>
                <span className="block truncate font-medium text-foreground text-sm">{targetLabel}</span>
              </Tooltip>
            </div>
            {actions?.navigateToRoute ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                aria-label={`${openLabel}: ${targetLabel}`}
                onClick={() =>
                  void actions.navigateToRoute?.({
                    path: route.path,
                    query: { [route.keyParam]: target.sessionId }
                  })
                }>
                {openLabel}
              </Button>
            ) : null}
          </div>
        )
      })}
    </>
  )
}

function SessionSendResultCard({
  toolResponse,
  target
}: {
  toolResponse: ToolResponseLike
  target: SessionToolTarget
}) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions()
  // The tool output is frozen at accept time, so poll the same live delivery read
  // model as the expanded tool card. Without this the persistent card keeps saying
  // "Sent to" after an admission failure when tool history is collapsed.
  const result = parseSessionSendResult(toolResponse.response)
  const originSessionId = result?.originSessionId ?? result?.delivery?.sender?.sessionId
  const requestId = result?.requestId
  const { data: live } = useSWR(
    originSessionId && requestId ? ['agent-delivery', originSessionId, requestId] : null,
    () =>
      ipcApi
        .request('ai.agent.delivery.read', { originSessionId: originSessionId!, requestId: requestId! })
        // A deleted row can never come back: report it as an explicit miss so
        // the card stops polling and keeps the frozen "Sent to". Other read
        // errors keep SWR's default retry behavior for transient failures.
        .catch((error: unknown) => {
          if (isAgentDeliveryMissing(error)) return null
          throw error
        }),
    // Permanent failures the service refuses to retry stop polling instead of
    // refreshing forever; retryable failures keep polling so a target-side retry
    // un-stales this card.
    {
      refreshInterval: (snapshot) => (snapshot === null ? 0 : shouldPollSessionDelivery(snapshot?.delivery) ? 1000 : 0)
    }
  )
  const liveDelivery = live?.delivery
  const isLiveFailed = liveDelivery?.status === 'failed' || liveDelivery?.outcome === 'failed'
  // A failed outcome outranks the row status: a consumed row reporting the
  // target's failure is still a failure, not a completed send.
  const displayStatus = liveDelivery?.outcome === 'failed' ? 'failed' : liveDelivery?.status
  const label = isLiveFailed
    ? displayStatus
      ? getSessionDeliveryStatus(displayStatus, t).label
      : t('message.tools.error')
    : t(KIND_LABEL_KEYS.send)
  // Fall back to the mapped failure copy when the row carries no error text so
  // a failed delivery never renders its label with an empty explanation.
  const errorText = isLiveFailed ? getSessionDeliveryFailureReason(liveDelivery, t) : undefined
  const openLabel = t('message.tools.sessionCreate.open')
  const sessionName = target.sessionName || t('message.tools.sessionCreate.untitled')
  const targetLabel = [target.agentName, sessionName].filter(Boolean).join(' / ')
  const route = CONVERSATION_ROUTES[target.conversationType]

  return (
    <div className="flex min-h-14 w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-background px-3 py-2.5">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background-subtle text-muted-foreground">
        <MousePointerClick aria-hidden="true" size={16} strokeWidth={1.8} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="shrink-0 text-muted-foreground text-sm">{label}</span>
          <Tooltip content={targetLabel} classNames={{ placeholder: 'min-w-0' }}>
            <span className="block truncate font-medium text-foreground text-sm">{targetLabel}</span>
          </Tooltip>
        </div>
        {errorText ? (
          <span className="truncate text-error-subtle-foreground text-xs" title={errorText}>
            {errorText}
          </span>
        ) : null}
      </div>
      {actions?.navigateToRoute ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          aria-label={`${openLabel}: ${targetLabel}`}
          onClick={() =>
            void actions.navigateToRoute?.({
              path: route.path,
              query: { [route.keyParam]: target.sessionId }
            })
          }>
          {openLabel}
        </Button>
      ) : null}
    </div>
  )
}
