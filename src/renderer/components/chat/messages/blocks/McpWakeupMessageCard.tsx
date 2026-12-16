import { AlertCircle, CheckCircle2, Radio, XCircle } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Markdown } from '@cherrystudio/ui'

import { MessageDisclosure } from './MessageDisclosure'
import MessageTimelineMarker from './MessageTimelineMarker'

export interface ParsedMcpEventPayload {
  eventId: string
  occurredAt: string
  dataText: string
}

export interface ParsedMcpEventsBatchWakeup {
  kind: 'events'
  subscriptionId: string
  scope: 'session' | 'agent'
  serverName: string
  serverId: string
  eventName: string
  count: number
  truncated: boolean
  instruction: string
  payloads: ParsedMcpEventPayload[]
}

export interface ParsedMcpTaskWakeup {
  kind: 'task'
  taskId: string
  serverName: string
  serverId: string
  toolName: string
  status: string
  statusMessage?: string
  errorText?: string
  resultText?: string
}

export type ParsedMcpWakeupMessage = ParsedMcpEventsBatchWakeup | ParsedMcpTaskWakeup

// Keep untrusted MCP payloads read-only: strip clickable links and remote image fetches.
const untrustedMarkdownComponents: React.ComponentProps<typeof Markdown>['components'] = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>
}

function tryJsonParseString(raw: string): string {
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : raw
  } catch {
    return raw
  }
}

function prettyPayloadText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return trimmed
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTaskResultDisplay(raw: string): { kind: 'markdown'; text: string } | { kind: 'code'; text: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { kind: 'code', text: '' }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (
      isPlainRecord(parsed) &&
      Array.isArray(parsed.content) &&
      parsed.content.length > 0 &&
      parsed.structuredContent === undefined
    ) {
      const allTextBlocks = parsed.content.every(
        (item): item is { type: 'text'; text: string } =>
          isPlainRecord(item) && item.type === 'text' && typeof item.text === 'string'
      )
      if (allTextBlocks) {
        const joinedText = (parsed.content as Array<{ text: string }>)
          .map((item) => item.text.trim())
          .filter(Boolean)
          .join('\n\n')
        if (joinedText) {
          return { kind: 'markdown', text: joinedText }
        }
      }
    }
  } catch {
    // Non-JSON task outputs fall through to raw text/code rendering.
  }
  return { kind: 'code', text: prettyPayloadText(raw) }
}

function parseEventsBatch(content: string): ParsedMcpEventsBatchWakeup | null {
  if (!content.startsWith('[HOST MCP EVENTS BATCH]')) return null
  const lines = content.split(/\r?\n/)
  const metaLine = lines[1] ?? ''
  const metaMatch = metaLine.match(
    /^subscriptionId=(\S+)\s+scope=(session|agent)\s+server="([^"]*)"\s+\(([^)]*)\)\s+event="([^"]*)"\s+count=(\d+)/
  )
  if (!metaMatch) return null

  const [, subscriptionId, scope, serverName, serverId, eventName, countStr] = metaMatch
  const truncated = lines.some((line) => line.startsWith('WARNING: truncated=true'))
  const instructionLine = lines.find((line) => line.startsWith('Subscription instruction: '))
  const instruction = instructionLine
    ? tryJsonParseString(instructionLine.slice('Subscription instruction: '.length))
    : ''

  const payloads: ParsedMcpEventPayload[] = []
  const payloadRe =
    /<untrusted-mcp-event-payload\s+eventId="([^"]*)"\s+occurredAt="([^"]*)">\n?([\s\S]*?)\n?<\/untrusted-mcp-event-payload>/g
  let match: RegExpExecArray | null
  while ((match = payloadRe.exec(content)) !== null) {
    payloads.push({
      eventId: match[1] ?? '',
      occurredAt: match[2] ?? '',
      dataText: prettyPayloadText(match[3] ?? '')
    })
  }

  return {
    kind: 'events',
    subscriptionId,
    scope: scope as 'session' | 'agent',
    serverName,
    serverId,
    eventName,
    count: Number.parseInt(countStr, 10) || payloads.length,
    truncated,
    instruction,
    payloads
  }
}

function parseTaskNotification(content: string): ParsedMcpTaskWakeup | null {
  if (!content.startsWith('[HOST MCP TASK NOTIFICATION]')) return null
  const lines = content.split(/\r?\n/)
  const metaLine = lines[1] ?? ''
  const metaMatch = metaLine.match(/^taskId=(\S+)\s+server="([^"]*)"\s+\(([^)]*)\)\s+tool="([^"]*)"\s+status=(\S+)/)
  if (!metaMatch) return null

  const [, taskId, serverName, serverId, toolName, status] = metaMatch
  const statusMsgLine = lines.find((line) => line.startsWith('statusMessage='))
  const errorLine = lines.find((line) => line.startsWith('error='))

  let resultText: string | undefined
  const resultMarkerIndex = content.search(/\nResult(?: preview \([^)]*\))?:\n/)
  if (resultMarkerIndex !== -1) {
    const afterMarker = content.slice(resultMarkerIndex).replace(/^\nResult(?: preview \([^)]*\))?:\n/, '')
    const hintSplit = afterMarker.split(/\n\nContinue your work with the user based on this task outcome\./)
    resultText = prettyPayloadText(hintSplit[0] ?? '')
  }

  return {
    kind: 'task',
    taskId,
    serverName,
    serverId,
    toolName,
    status,
    ...(statusMsgLine ? { statusMessage: tryJsonParseString(statusMsgLine.slice('statusMessage='.length)) } : {}),
    ...(errorLine ? { errorText: tryJsonParseString(errorLine.slice('error='.length)) } : {}),
    ...(resultText ? { resultText } : {})
  }
}

/** Parse host-injected MCP event batch or background task wakeup envelopes into structured UI models. */
export function parseMcpWakeupMessage(content: string): ParsedMcpWakeupMessage | null {
  if (!content) return null
  if (content.startsWith('[HOST MCP EVENTS BATCH]')) return parseEventsBatch(content)
  if (content.startsWith('[HOST MCP TASK NOTIFICATION]')) return parseTaskNotification(content)
  return null
}

function formatTimestamp(raw: string): string {
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) return raw
  return new Date(parsed).toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
}

function taskStatusBadge(status: string, t: (key: string) => string) {
  if (status === 'completed') {
    return (
      <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-[11px] leading-none">
        {t('settings.mcp.tasks.completed')}
      </Badge>
    )
  }
  if (status === 'failed') {
    return (
      <Badge variant="destructive" className="h-4.5 shrink-0 px-1.5 text-[11px] leading-none">
        {t('settings.mcp.tasks.failed')}
      </Badge>
    )
  }
  if (status === 'cancelled') {
    return (
      <Badge variant="outline" className="h-4.5 shrink-0 px-1.5 text-[11px] leading-none">
        {t('settings.mcp.tasks.cancelled')}
      </Badge>
    )
  }
  return (
    <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-[11px] leading-none">
      {status}
    </Badge>
  )
}

function taskStatusIcon(status: string) {
  if (status === 'completed') return <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-success" />
  if (status === 'failed') return <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
  return <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
}

const TIMELINE_PILL_TRIGGER_CLASS =
  'min-h-6 max-w-[min(36rem,85%)] shrink-0 rounded-full px-2.5 py-0.5 text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground'

const EXPANDED_PANEL_CLASS =
  'mx-auto mb-2 max-h-[min(28rem,55dvh)] w-full max-w-[min(42rem,100%)] space-y-2.5 overflow-auto rounded-lg border border-border-subtle bg-muted/40 px-3.5 py-2.5 text-xs'

/**
 * Centered timeline marker replacing raw `[HOST MCP EVENTS BATCH]` / `[HOST MCP TASK NOTIFICATION]`
 * framing prompts in chat history while preserving full inspectability on expand.
 */
export function McpWakeupMessageCard({
  id,
  wakeup
}: {
  id: string
  wakeup: ParsedMcpWakeupMessage
}): React.ReactElement {
  const { t } = useTranslation()

  if (wakeup.kind === 'events') {
    const title = `${wakeup.serverName} · ${wakeup.eventName}`
    return (
      <MessageDisclosure.Root
        disclosureKey={`mcp-wakeup-events:${id}`}
        messageId={id}
        defaultExpanded={false}
        expandInCapture
        data-testid={`mcp-wakeup-events-${id}`}>
        <MessageTimelineMarker>
          <MessageDisclosure.Trigger className={TIMELINE_PILL_TRIGGER_CLASS}>
            <Radio aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
            <span className="min-w-0 truncate font-medium">{title}</span>
            <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-[11px] leading-none">
              {t('settings.mcp.events.wakeup_count', { count: wakeup.count })}
            </Badge>
            {wakeup.truncated && (
              <Badge variant="destructive" className="h-4.5 shrink-0 px-1.5 text-[11px] leading-none">
                {t('settings.mcp.events.wakeup_truncated_badge')}
              </Badge>
            )}
          </MessageDisclosure.Trigger>
        </MessageTimelineMarker>
        <MessageDisclosure.Content className={EXPANDED_PANEL_CLASS}>
          {wakeup.instruction && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('settings.mcp.events.detail.instruction')}
              </div>
              <p className="whitespace-pre-wrap text-foreground">{wakeup.instruction}</p>
            </div>
          )}
          {wakeup.truncated && (
            <div className="rounded-md border border-warning-border bg-warning-subtle px-2.5 py-1.5 text-warning-subtle-foreground">
              {t('settings.mcp.events.wakeup_truncated')}
            </div>
          )}
          {wakeup.payloads.length > 0 && (
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('settings.mcp.events.untrusted_payload_label')}
              </div>
              {wakeup.payloads.map((item, idx) => (
                <div
                  key={item.eventId || idx}
                  className="space-y-1 border-t border-border-subtle/70 pt-2 first:border-t-0 first:pt-0">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span className="truncate font-mono">{item.eventId}</span>
                    <span className="shrink-0">{formatTimestamp(item.occurredAt)}</span>
                  </div>
                  {item.dataText && (
                    <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-words font-(family-name:--code-font-family) text-xs text-foreground">
                      {item.dataText}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </MessageDisclosure.Content>
      </MessageDisclosure.Root>
    )
  }

  const title = `${wakeup.serverName} · ${wakeup.toolName}`
  const taskResultDisplay = wakeup.resultText ? parseTaskResultDisplay(wakeup.resultText) : null
  const showFallbackTitle = !wakeup.statusMessage && !taskResultDisplay && !wakeup.errorText

  return (
    <MessageDisclosure.Root
      disclosureKey={`mcp-wakeup-task:${id}`}
      messageId={id}
      defaultExpanded={false}
      expandInCapture
      data-testid={`mcp-wakeup-task-${id}`}>
      <MessageTimelineMarker>
        <MessageDisclosure.Trigger className={TIMELINE_PILL_TRIGGER_CLASS}>
          {taskStatusIcon(wakeup.status)}
          <span className="min-w-0 truncate font-medium">{title}</span>
          {taskStatusBadge(wakeup.status, t)}
        </MessageDisclosure.Trigger>
      </MessageTimelineMarker>
      <MessageDisclosure.Content className={EXPANDED_PANEL_CLASS}>
        {wakeup.errorText && (
          <div className="rounded-md border border-error-border bg-error-subtle px-2.5 py-1.5 text-error-subtle-foreground">
            {wakeup.errorText}
          </div>
        )}
        {wakeup.statusMessage && (
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              {t('settings.mcp.tasks.wakeup_title')}
            </span>
            <p className="m-0 text-foreground">{wakeup.statusMessage}</p>
          </div>
        )}
        {showFallbackTitle && (
          <div className="text-[11px] font-medium text-muted-foreground">{t('settings.mcp.tasks.wakeup_title')}</div>
        )}
        {taskResultDisplay &&
          (taskResultDisplay.kind === 'markdown' ? (
            <div className="prose-sm text-foreground">
              <Markdown
                id={`mcp-task-result-${id}`}
                components={untrustedMarkdownComponents}
                footnoteLabel={t('common.footnotes')}>
                {taskResultDisplay.text}
              </Markdown>
            </div>
          ) : (
            <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-words font-(family-name:--code-font-family) text-xs text-foreground">
              {taskResultDisplay.text}
            </pre>
          ))}
      </MessageDisclosure.Content>
    </MessageDisclosure.Root>
  )
}
