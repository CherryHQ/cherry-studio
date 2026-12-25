import { MessagesSquare } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { AGENT_DELEGATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { stripCherryBuiltinPrefixes } from '@shared/ai/tools/cherryToolIdentity'

import {
  getSessionDeliveryFailureReason,
  getSessionDeliveryProblem,
  getSessionDeliveryStatus
} from './agent/sessionDeliveryStatus'
import { SessionTargetLink } from './agent/SessionTargetLink'
import { getSessionToolTargets, parseSessionSendResult, type SessionToolTarget } from './agent/sessionToolResult'
import { useLiveSessionDelivery } from './agent/useLiveSessionDelivery'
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
          return <SessionSendResultCard key={target.renderKey} view={view} target={target} />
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

function SessionSendResultCard({ view, target }: { view: ToolCallView; target: SessionToolTarget }) {
  const { t } = useTranslation()
  // The tool output is frozen at accept time, so read the live delivery
  // projection (DataApi) like the expanded tool card. Without this the
  // persistent card keeps saying "Sent to" after an admission failure when
  // tool history is collapsed.
  const result = parseSessionSendResult(getToolCallRawOutput(view))
  const originSessionId = result?.originSessionId ?? result?.delivery?.sender?.sessionId
  const requestId = result?.requestId
  const { live } = useLiveSessionDelivery(originSessionId, requestId)
  const liveDelivery = live?.delivery
  const isLiveFailed = liveDelivery?.status === 'failed' || liveDelivery?.outcome === 'failed'
  // A failed outcome outranks the row status: a consumed row reporting the
  // target's failure is still a failure, not a completed send.
  const displayStatus = isLiveFailed ? 'failed' : (liveDelivery?.status ?? target.deliveryStatus)
  const displayOutcome = liveDelivery?.outcome ?? target.outcome
  const label = displayStatus ? getSessionDeliveryStatus(displayStatus, t) : t(KIND_LABEL_KEYS.send)
  const sessionName = target.sessionName || t('message.tools.sessionCreate.untitled')
  const targetLabel = [target.agentName, sessionName].filter(Boolean).join(' / ')
  // Fall back to the mapped failure copy when the row carries no error text so
  // a failed delivery never renders its label with an empty explanation.
  const errorText = isLiveFailed ? getSessionDeliveryFailureReason(liveDelivery, t) : undefined
  const problem = isLiveFailed ? undefined : getSessionDeliveryProblem(displayStatus, displayOutcome, t)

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
          <span className="min-w-0 truncate text-error-subtle-foreground text-xs" title={errorText}>
            {errorText}
          </span>
        ) : null}
      </div>
    </div>
  )
}
