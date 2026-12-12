import { MousePointerClick } from 'lucide-react'
import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Badge, Button, Tooltip } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { AGENT_DELEGATE_TOOL_NAME, SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

import { useOptionalMessageListActions } from '../MessageListProvider'
import {
  getSessionDeliveryStatus,
  getSessionToolTargets,
  parseSessionSendResult,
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

  if (
    [SESSION_SEND_TOOL_NAME, `mcp__cherry-tools__${SESSION_SEND_TOOL_NAME}`].includes(resolvedToolResponse.tool.name)
  ) {
    const sendResult = parseSessionSendResult(resolvedToolResponse.response)
    const senderSessionId = sendResult?.delivery?.sender?.sessionId
    const requestId = sendResult?.requestId
    if (senderSessionId && requestId && targets.length > 0) {
      return (
        <>
          {targets.map((target) => (
            <SessionSendResultCard
              key={target.renderKey}
              target={target}
              senderSessionId={senderSessionId}
              requestId={requestId}
            />
          ))}
        </>
      )
    }
  }

  if (targets.length === 0) return null

  return (
    <>
      {targets.map((target) => {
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
  target,
  senderSessionId,
  requestId
}: {
  target: SessionToolTarget
  senderSessionId: string
  requestId: string
}) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions()
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<string>()
  const { data, mutate } = useSWR(
    ['agent-session-delivery', senderSessionId, requestId],
    () => ipcApi.request('ai.agent.session.delivery.read', { senderSessionId, requestId }),
    { refreshInterval: (snapshot) => (snapshot?.terminal ? 0 : 1000) }
  )

  const failed = data?.delivery.status === 'failed' || data?.delivery.outcome === 'failed'
  const failureMessage = failed ? data?.delivery.error?.message : undefined
  const retryTargetSessionId = data?.targetSessionId ?? target.sessionId
  const label = failed ? t('message.tools.error') : t('message.tools.sessionSend.sent')
  const deliveryStatus = data?.delivery.status ? getSessionDeliveryStatus(data.delivery.status, t) : undefined
  const openLabel = t('message.tools.sessionCreate.open')
  const sessionName = target.sessionName || t('message.tools.sessionCreate.untitled')
  const targetLabel = [target.agentName, sessionName].filter(Boolean).join(' / ')
  const route = CONVERSATION_ROUTES[target.conversationType]

  const retry = async () => {
    if (retrying) return
    setRetrying(true)
    setRetryError(undefined)
    try {
      await ipcApi.request('ai.agent.session.delivery.retry', { sessionId: retryTargetSessionId, requestId })
      await mutate()
    } catch (cause) {
      setRetryError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div
      key={target.renderKey}
      className={`flex min-h-14 w-full min-w-0 flex-col gap-2 rounded-lg border bg-background px-3 py-2.5 ${
        failed ? 'border-error-border' : 'border-border'
      }`}>
      <div className="flex min-h-14 w-full min-w-0 items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background-subtle text-muted-foreground">
          <MousePointerClick aria-hidden="true" size={16} strokeWidth={1.8} />
        </span>
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="shrink-0 text-muted-foreground text-sm">{label}</span>
          <Tooltip content={targetLabel} classNames={{ placeholder: 'min-w-0' }}>
            <span className="block truncate font-medium text-foreground text-sm">{targetLabel}</span>
          </Tooltip>
          {deliveryStatus ? (
            <Badge
              variant="outline"
              className={`h-5 shrink-0 px-2 py-0 font-medium text-[11px] ${deliveryStatus.className}`}>
              {deliveryStatus.label}
            </Badge>
          ) : null}
        </div>
        {failed ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={retrying}
            onClick={() => void retry()}>
            {t('common.retry')}
          </Button>
        ) : null}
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
      {failureMessage ? (
        <div className="rounded-md border border-error-border bg-error-subtle px-2.5 py-2 text-error-subtle-foreground text-xs">
          {failureMessage}
        </div>
      ) : null}
      {retryError && !failureMessage ? (
        <div role="alert" className="text-error text-xs">
          {retryError}
        </div>
      ) : null}
    </div>
  )
}
