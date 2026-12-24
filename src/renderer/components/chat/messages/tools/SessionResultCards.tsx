import { MessagesSquare } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { AGENT_DELEGATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { stripCherryBuiltinPrefixes } from '@shared/ai/tools/cherryToolIdentity'

import { getSessionDeliveryStatus, getSessionDeliveryProblem } from './agent/sessionDeliveryStatus'
import { SessionTargetLink } from './agent/SessionTargetLink'
import { getSessionToolTargets, type SessionToolTarget } from './agent/sessionToolResult'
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
