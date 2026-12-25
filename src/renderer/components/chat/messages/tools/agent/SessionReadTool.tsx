import { MessagesSquare } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { SESSION_READ_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import type { ResolvedAgentToolPresentation, ToolInput, ToolOutput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import { SessionTargetLink } from './SessionTargetLink'
import { parseSessionReadDetail, type SessionReadMessage } from './sessionToolResult'

interface SessionReadProps {
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  hasError?: boolean
  isStreaming?: boolean
  status?: ToolStatus
}

interface SessionReadInput {
  sessionId?: string
  messageId?: string
  toolCallId?: string
}

function getReadInput(input: SessionReadProps['input']): SessionReadInput {
  if (!isPlainRecord(input)) return {}
  const record = input as Record<string, unknown>
  return {
    sessionId: nonEmptyString(record.session_id),
    messageId: nonEmptyString(record.message_id),
    toolCallId: nonEmptyString(record.tool_call_id)
  }
}

function getRoleLabel(role: string | undefined, t: ReturnType<typeof useTranslation>['t']): string {
  if (role === 'user') return t('common.you')
  if (role === 'assistant') return t('common.assistant')
  return role || t('message.tools.labels.tool')
}

function SessionReadHeader({
  sessionId,
  sessionName,
  conversationType,
  messageId,
  toolCallId,
  done
}: {
  sessionId?: string
  sessionName?: string
  conversationType?: 'agent' | 'assistant'
  messageId?: string
  toolCallId?: string
  done: boolean
}) {
  const { t } = useTranslation()
  const label = done ? t('message.tools.sessionRead.read') : t('agent.tools.builtin.session_read.label')
  const targetLabel = sessionName?.trim() || sessionId || t('message.tools.sessionCreate.untitled')
  const secondary = [messageId, toolCallId].filter(Boolean).join(' · ')
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <MessagesSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0">{label}</span>
      <SessionTargetLink
        label={targetLabel}
        sessionId={conversationType ? sessionId : undefined}
        conversationType={conversationType}
      />
      {secondary && (
        <OverflowTitle title={secondary}>
          <span className="block truncate font-mono text-foreground-tertiary text-xs">{secondary}</span>
        </OverflowTitle>
      )}
    </span>
  )
}

function SessionReadBody({ messages }: { messages: SessionReadMessage[] }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-2">
      {messages.map((message, index) => (
        <div
          key={message.id ?? `${message.role ?? 'message'}-${index}`}
          className="rounded-md border border-border-subtle bg-background-subtle px-2.5 py-2">
          <div className="mb-1 text-muted-foreground text-xs">{getRoleLabel(message.role, t)}</div>
          <div className="selectable whitespace-pre-wrap break-words text-foreground text-xs leading-5">
            {message.text}
          </div>
        </div>
      ))}
    </div>
  )
}

function extractToolResultText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (!isPlainRecord(value)) return undefined
  if (Array.isArray(value.content)) {
    const text = value.content
      .map((block) => (isPlainRecord(block) && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim()
    return text || undefined
  }
  return undefined
}

export function SessionReadTool({
  input,
  output,
  hasError = false,
  isStreaming = false,
  status
}: SessionReadProps): ResolvedAgentToolPresentation {
  const readInput = getReadInput(input)
  const detail = parseSessionReadDetail(output)
  const errorText = hasError || status === 'error' ? extractToolErrorText(output) : undefined
  const done = !hasError && !isStreaming && status !== 'error' && status !== 'cancelled'
  const toolResultText = extractToolResultText(detail?.toolResult)
  const hasBody = Boolean(detail?.messages.length || toolResultText || errorText)

  return {
    interactiveHeader: true,
    key: SESSION_READ_TOOL_NAME,
    header: (
      <SessionReadHeader
        sessionId={detail?.sessionId ?? readInput.sessionId}
        sessionName={detail?.sessionName}
        conversationType={detail?.conversationType}
        messageId={readInput.messageId}
        toolCallId={readInput.toolCallId}
        done={done}
      />
    ),
    renderBody: hasBody
      ? () => (
          <div className="flex flex-col gap-2">
            {detail?.messages.length ? <SessionReadBody messages={detail.messages} /> : null}
            {toolResultText ? (
              <pre className="selectable whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-background-subtle p-2.5 font-sans text-xs leading-5 text-foreground">
                {toolResultText}
              </pre>
            ) : null}
            {errorText ? <div className="text-xs text-error">{errorText}</div> : null}
          </div>
        )
      : undefined,
    bodyClassName: 'max-h-[28rem] pl-5 py-1'
  }
}
