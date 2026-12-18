import { MousePointerClick } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

import { useOptionalMessageListActions } from '../MessageListProvider'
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
  const actions = useOptionalMessageListActions()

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
