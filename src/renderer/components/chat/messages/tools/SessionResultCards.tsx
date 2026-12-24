import { MessagesSquare } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { getSessionDeliveryStatus, getSessionDeliveryProblem } from './agent/sessionDeliveryStatus'
import { SessionTargetLink } from './agent/SessionTargetLink'
import {
  extractDelegationReceiptFromToolView,
  getSessionToolTargets,
  isDelegationToolCall,
  type SessionToolTarget
} from './agent/sessionToolResult'
import { AgentDelegationCard } from './AgentDelegationCard'
import { getToolCallRawOutput, type ToolCallView } from './model/toolCallView'
import { useToolCallPreview } from './useToolCallPreview'

const KIND_LABEL_KEYS = {
  create: 'message.tools.sessionCreate.created',
  read: 'message.tools.sessionRead.read',
  search: 'message.tools.sessionSearch.found',
  send: 'message.tools.sessionSend.sent'
} as const satisfies Record<SessionToolTarget['kind'], string>

function firstLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const line = value
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean)
  return line || undefined
}

function extractDelegationTitleHint(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const nested =
    typeof record.Arguments === 'object' && record.Arguments !== null && !Array.isArray(record.Arguments)
      ? (record.Arguments as Record<string, unknown>)
      : typeof record.arguments === 'object' && record.arguments !== null && !Array.isArray(record.arguments)
        ? (record.arguments as Record<string, unknown>)
        : undefined
  const raw = firstLine(record.title) ?? firstLine(nested?.title)
  if (!raw) return undefined
  return raw.length > 72 ? `${raw.slice(0, 71)}…` : raw
}

export const SessionResultCards = React.memo(function SessionResultCards({ toolCalls }: { toolCalls: ToolCallView[] }) {
  return (
    <div className="mt-2 flex w-full flex-col gap-2 empty:hidden" data-testid="session-result-cards">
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

  if (isDelegationToolCall(view)) {
    return (
      <AgentDelegationCard
        output={extractDelegationReceiptFromToolView(view) ?? getToolCallRawOutput(view)}
        titleHint={extractDelegationTitleHint(view.input)}
      />
    )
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
