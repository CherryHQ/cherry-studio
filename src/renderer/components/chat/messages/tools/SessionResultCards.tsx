import { MessagesSquare } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { ipcApi } from '@renderer/ipc'
import { AGENT_DELEGATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { stripCherryBuiltinPrefixes } from '@shared/ai/tools/cherryToolIdentity'

import {
  getSessionDeliveryProblem,
  getSessionDeliveryStatus,
  isAgentDeliveryMissing,
  shouldPollSessionDelivery
} from './agent/sessionDeliveryStatus'
import { SessionTargetLink } from './agent/SessionTargetLink'
import { getSessionToolTargets, parseSessionSendResult, type SessionToolTarget } from './agent/sessionToolResult'
import { AgentDelegationCard } from './AgentDelegationCard'
import { getToolCallRawOutput, type ToolCallView } from './model/toolCallView'
import { useToolCallPreview } from './useToolCallPreview'

const KIND_LABEL_KEYS = {
  create: 'message.tools.sessionCreate.created',
  read: 'message.tools.sessionRead.read',
  search: 'message.tools.sessionSearch.found',
  send: 'message.tools.sessionSend.sent'
} as const satisfies Record<SessionToolTarget['kind'], string>

export const SessionResultCards = React.memo(function SessionResultCards({ toolCalls }: { toolCalls: ToolCallView[] }) {
  return (
    <div className="mt-1 flex w-full flex-col gap-1 empty:hidden" data-testid="session-result-cards">
      {toolCalls.map((view) => (
        <SessionToolResultCards key={view.identity.toolCallId || view.id} view={view} />
      ))}
    </div>
  )
})

function SessionToolResultCards({ view: originalView }: { view: ToolCallView }) {
  const { view } = useToolCallPreview(originalView)
  const targets = getSessionToolTargets(view)
  const { t } = useTranslation()

  if (stripCherryBuiltinPrefixes(view.identity.wireName) === AGENT_DELEGATE_TOOL_NAME) {
    return <AgentDelegationCard output={getToolCallRawOutput(view)} />
  }

  if (targets.length === 0) return null

  return (
    <>
      {targets.map((target) => {
        if (target.kind === 'send') {
          return <SessionSendResultRow key={target.renderKey} view={view} target={target} />
        }
        const problem = getSessionDeliveryProblem(target.deliveryStatus, target.outcome, t)
        const label = target.deliveryStatus
          ? getSessionDeliveryStatus(target.deliveryStatus, t)
          : t(KIND_LABEL_KEYS[target.kind])
        const sessionName = target.sessionName || t('message.tools.sessionCreate.untitled')
        const targetLabel = [target.agentName, sessionName].filter(Boolean).join(' / ')

        return (
          <div key={target.renderKey} className="flex min-h-8 w-full min-w-0 items-center gap-1.5">
            <MessagesSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-1 items-baseline gap-2">
              <span
                className={
                  target.deliveryStatus === 'failed'
                    ? 'shrink-0 text-xs text-error'
                    : 'shrink-0 text-muted-foreground text-[13px]'
                }>
                {label}
              </span>
              <SessionTargetLink
                label={targetLabel}
                sessionId={target.sessionId}
                conversationType={target.conversationType}
              />
              {problem && target.deliveryStatus !== 'failed' && (
                <span className="shrink-0 text-xs text-error">{problem}</span>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
}

function SessionSendResultRow({ view, target }: { view: ToolCallView; target: SessionToolTarget }) {
  const { t } = useTranslation()
  // The tool output is frozen at accept time, so poll the same live delivery
  // read as the expanded tool card. Without this the persistent card keeps
  // saying "Sent to" after an admission failure when tool history is collapsed.
  const result = parseSessionSendResult(getToolCallRawOutput(view))
  const originSessionId = result?.originSessionId ?? result?.delivery?.sender?.sessionId
  const requestId = result?.requestId
  const { data: live } = useSWR(
    originSessionId && requestId ? ['agent-delivery', originSessionId, requestId] : null,
    () =>
      ipcApi
        .request('ai.agent.delivery.read', { originSessionId: originSessionId!, requestId: requestId! })
        // A deleted row can never come back: report it as an explicit miss so
        // the card stops polling and keeps the frozen presentation. Other read
        // errors keep SWR's default retry behavior for transient failures.
        .catch((error: unknown) => {
          if (isAgentDeliveryMissing(error)) return null
          throw error
        }),
    // Permanent failures the service refuses to retry stop polling instead of
    // refreshing forever; retryable failures keep polling so a target-side
    // retry un-stales this card.
    {
      refreshInterval: (snapshot) => (snapshot === null ? 0 : shouldPollSessionDelivery(snapshot?.delivery) ? 1000 : 0)
    }
  )
  const liveDelivery = live?.delivery
  const isLiveFailed = liveDelivery?.status === 'failed' || liveDelivery?.outcome === 'failed'
  const displayStatus = isLiveFailed
    ? liveDelivery?.outcome === 'failed' && liveDelivery?.status !== 'failed'
      ? liveDelivery?.status
      : 'failed'
    : (liveDelivery?.status ?? target.deliveryStatus)
  const label = displayStatus ? getSessionDeliveryStatus(displayStatus, t) : t(KIND_LABEL_KEYS.send)
  const problem = getSessionDeliveryProblem(displayStatus, liveDelivery?.outcome ?? target.outcome, t)
  // Show the specific failure reason when the live row carries one; a consumed
  // failure without error text already reads as "Execution failed" above.
  const errorText = isLiveFailed ? liveDelivery?.error?.message : undefined
  const sessionName = target.sessionName || t('message.tools.sessionCreate.untitled')
  const targetLabel = [target.agentName, sessionName].filter(Boolean).join(' / ')

  return (
    <div className="flex min-h-8 w-full min-w-0 items-center gap-1.5">
      <MessagesSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        <span
          className={
            displayStatus === 'failed' ? 'shrink-0 text-xs text-error' : 'shrink-0 text-muted-foreground text-[13px]'
          }>
          {label}
        </span>
        <SessionTargetLink
          label={targetLabel}
          sessionId={target.sessionId}
          conversationType={target.conversationType}
        />
        {problem && displayStatus !== 'failed' && <span className="shrink-0 text-xs text-error">{problem}</span>}
        {errorText ? (
          <span className="min-w-0 truncate text-xs text-error" title={errorText}>
            {errorText}
          </span>
        ) : null}
      </div>
    </div>
  )
}
