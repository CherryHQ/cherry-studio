import { ArrowUpRight, Clock, type LucideIcon, Pause, Play, Send, Square, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { SubagentControlAction, SubagentControlToolCall } from '@cherrystudio/agent-runtime/tools'
import { cn } from '@renderer/utils/style'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import { PlaceholderShimmerText } from '../../blocks/PlaceholderShimmerText'
import { useOptionalMessageListActions } from '../../MessageListProvider'
import type { ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'

export function getSubagentControlActionIcon(action: SubagentControlAction): LucideIcon {
  switch (action) {
    case 'message':
      return Send
    case 'wait':
      return Clock
    case 'resume':
      return Play
    case 'interrupt':
      return Pause
    case 'stop':
      return Square
    case 'list':
      return Users
  }
}

export function getSubagentControlActionLabelKey(action: SubagentControlAction): string {
  switch (action) {
    case 'message':
      return 'message.tools.subagentControl.message'
    case 'wait':
      return 'message.tools.subagentControl.wait'
    case 'resume':
      return 'message.tools.subagentControl.resume'
    case 'interrupt':
      return 'message.tools.subagentControl.interrupt'
    case 'stop':
      return 'message.tools.subagentControl.stop'
    case 'list':
      return 'message.tools.subagentControl.list'
  }
}

function getFirstLinePreview(value: string | undefined): string | undefined {
  const firstLine = value
    ?.split(/\r?\n/)
    .find((line) => line.trim())
    ?.trim()
  return firstLine || undefined
}

interface SubagentEntry {
  id: string
  status?: string
  message?: string
}

function parseAgentStateEntries(output: unknown): SubagentEntry[] | undefined {
  if (!isPlainRecord(output)) return undefined
  const entries = Object.entries(output)
  if (entries.length === 0) return undefined
  const parsed: SubagentEntry[] = []
  for (const [id, value] of entries) {
    if (!isPlainRecord(value) || typeof value.status !== 'string' || !value.status.trim()) {
      return undefined
    }
    parsed.push({
      id,
      status: value.status.trim(),
      ...(nonEmptyString(value.message) && { message: nonEmptyString(value.message) })
    })
  }
  return parsed
}

function parseEntryArray(items: unknown[]): SubagentEntry[] | undefined {
  const parsed: SubagentEntry[] = []
  for (const item of items) {
    if (typeof item === 'string' && item.trim()) {
      parsed.push({ id: item.trim() })
      continue
    }
    if (!isPlainRecord(item)) return undefined
    const id = nonEmptyString(item.id) ?? nonEmptyString(item.name) ?? nonEmptyString(item.role)
    if (!id) return undefined
    const status = nonEmptyString(item.status) ?? nonEmptyString(item.state)
    const message = nonEmptyString(item.message) ?? nonEmptyString(item.description)
    parsed.push({
      id,
      ...(status && { status }),
      ...(message && { message })
    })
  }
  return parsed.length > 0 ? parsed : undefined
}

function parseSubagentListEntries(output: unknown): SubagentEntry[] | undefined {
  const stateMap = parseAgentStateEntries(output)
  if (stateMap) return stateMap
  if (Array.isArray(output)) return parseEntryArray(output)
  if (!isPlainRecord(output)) return undefined
  for (const key of ['subagents', 'agents', 'items']) {
    const candidate = output[key]
    if (Array.isArray(candidate)) {
      const parsed = parseEntryArray(candidate)
      if (parsed) return parsed
    }
  }
  return undefined
}

const TRIVIAL_LIST_ACKS = new Set(['ok', 'done', 'success', 'none', 'empty'])

function extractListTextLines(output: unknown): string[] | undefined {
  let rawText: string | undefined
  if (typeof output === 'string') {
    rawText = output
  } else if (Array.isArray(output)) {
    const parts = output
      .map((item) => (isPlainRecord(item) && item.type === 'text' ? nonEmptyString(item.text) : undefined))
      .filter((item): item is string => Boolean(item))
    if (parts.length > 0) rawText = parts.join('\n')
  } else if (isPlainRecord(output) && Array.isArray(output.content)) {
    const parts = output.content
      .map((item) => (isPlainRecord(item) && item.type === 'text' ? nonEmptyString(item.text) : undefined))
      .filter((item): item is string => Boolean(item))
    if (parts.length > 0) rawText = parts.join('\n')
  }
  if (!rawText) return undefined
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !TRIVIAL_LIST_ACKS.has(line.toLowerCase()))
  return lines.length > 0 ? lines : undefined
}

function getAgentStatePillClass(status: string): string {
  switch (status.toLowerCase()) {
    case 'completed':
      return 'bg-success-subtle text-success-subtle-foreground'
    case 'failed':
    case 'error':
    case 'declined':
      return 'bg-error-subtle text-error-subtle-foreground'
    case 'interrupted':
    case 'stopped':
      return 'bg-warning-subtle text-warning-subtle-foreground'
    case 'running':
    case 'in_progress':
    case 'inprogress':
      return 'bg-info-subtle text-info-subtle-foreground'
    default:
      return 'bg-background-subtle text-muted-foreground'
  }
}

function getHeaderPreview(
  tool: SubagentControlToolCall,
  actionLabel: string,
  entries: SubagentEntry[] | undefined,
  t: ReturnType<typeof useTranslation>['t']
): string | undefined {
  const explicitTitle = tool.title?.trim() && tool.title.trim() !== tool.rawName?.trim() ? tool.title.trim() : undefined
  const titlePreview =
    explicitTitle && explicitTitle.toLowerCase() !== actionLabel.toLowerCase() ? explicitTitle : undefined
  const singleTargetId = tool.targetIds?.length === 1 ? nonEmptyString(tool.targetIds[0]) : undefined
  const countPreview =
    tool.targetIds && tool.targetIds.length > 0
      ? t('message.tools.subagentControl.targetCount', { count: tool.targetIds.length })
      : undefined

  switch (tool.action) {
    case 'wait':
      return entries?.length
        ? t('message.tools.subagentControl.targetCount', { count: entries.length })
        : (nonEmptyString(tool.targetLabel) ?? titlePreview ?? countPreview)
    case 'list':
      return entries?.length ? t('message.tools.subagentControl.targetCount', { count: entries.length }) : titlePreview
    case 'stop':
    case 'interrupt':
    case 'resume':
      return nonEmptyString(tool.targetLabel) ?? singleTargetId ?? countPreview ?? titlePreview
    case 'message':
      return (
        nonEmptyString(tool.targetLabel) ??
        singleTargetId ??
        getFirstLinePreview(tool.message) ??
        titlePreview ??
        countPreview
      )
  }
}

function resolveControlErrorText(output: unknown, hasError?: boolean, toolStatus?: string): string | undefined {
  if (!hasError && toolStatus !== 'error' && toolStatus !== 'failed') return undefined
  return (
    extractToolErrorText(output) ??
    (isPlainRecord(output) ? (nonEmptyString(output.error) ?? nonEmptyString(output.message)) : undefined)
  )
}

function SubagentControlLabel({
  tool,
  entries,
  isWorking
}: {
  tool: SubagentControlToolCall
  entries?: SubagentEntry[]
  isWorking?: boolean
}) {
  const { t } = useTranslation()
  const Icon = getSubagentControlActionIcon(tool.action)
  const actionLabel = t(getSubagentControlActionLabelKey(tool.action))
  const preview = getHeaderPreview(tool, actionLabel, entries, t)
  const model = tool.action === 'message' ? nonEmptyString(tool.model) : undefined

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      {isWorking ? (
        <PlaceholderShimmerText className="shrink-0 font-normal text-muted-foreground">
          {actionLabel}
        </PlaceholderShimmerText>
      ) : (
        <span className="shrink-0 font-medium text-foreground">{actionLabel}</span>
      )}
      {preview &&
        (isWorking ? (
          <PlaceholderShimmerText className="truncate font-normal text-muted-foreground">
            {preview}
          </PlaceholderShimmerText>
        ) : (
          <span className="truncate font-normal text-muted-foreground">{preview}</span>
        ))}
      {model && <span className="shrink-0 text-xs font-normal text-foreground-tertiary">· {model}</span>}
    </span>
  )
}

function SubagentJumpAction({ tool, toolCallId }: { tool: SubagentControlToolCall; toolCallId?: string }) {
  const { t } = useTranslation()
  const messageListActions = useOptionalMessageListActions()
  if (!toolCallId || !tool.targetIds?.length || !messageListActions?.openAgentToolFlow) return null

  const flowTitle = tool.targetLabel?.trim() || tool.title?.trim() || t(getSubagentControlActionLabelKey(tool.action))

  return (
    <button
      type="button"
      onClick={() =>
        messageListActions.openAgentToolFlow?.({
          toolCallId,
          toolName: tool.rawName ?? tool.action,
          title: flowTitle
        })
      }
      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground">
      <span>{t('message.tools.subagentControl.openSubagent')}</span>
      <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
    </button>
  )
}

function isWorkingEntryStatus(status: string | undefined): boolean {
  if (!status) return false
  const normalized = status.trim().toLowerCase()
  return (
    normalized === 'running' || normalized === 'in_progress' || normalized === 'inprogress' || normalized === 'pending'
  )
}

function SubagentEntryList({ entries }: { entries: SubagentEntry[] }) {
  return (
    <div className="divide-y divide-border-subtle">
      {entries.map((entry) => {
        const working = isWorkingEntryStatus(entry.status)
        return (
          <div key={entry.id} className="flex items-center justify-between gap-3 py-1.5 first:pt-0 last:pb-0">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className={cn('truncate font-mono text-xs', working ? 'text-muted-foreground' : 'text-foreground')}
                title={entry.id}>
                {entry.id}
              </span>
              {entry.message &&
                (working ? (
                  <PlaceholderShimmerText className="truncate text-xs text-muted-foreground" title={entry.message}>
                    {entry.message}
                  </PlaceholderShimmerText>
                ) : (
                  <span className="truncate text-xs text-muted-foreground" title={entry.message}>
                    {entry.message}
                  </span>
                ))}
            </div>
            {entry.status && (
              <span
                className={cn(
                  'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
                  getAgentStatePillClass(entry.status)
                )}>
                {entry.status}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

function SubagentControlDetails({
  messageText,
  entries,
  listLines,
  errorText
}: {
  messageText?: string
  entries?: SubagentEntry[]
  listLines?: string[]
  errorText?: string
}) {
  return (
    <div className="space-y-2 text-xs">
      {messageText && (
        <div className="selectable whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">
          {messageText}
        </div>
      )}

      {entries && entries.length > 0 && <SubagentEntryList entries={entries} />}

      {listLines && listLines.length > 0 && (
        <div className="divide-y divide-border-subtle">
          {listLines.map((line, index) => (
            <div key={`${index}:${line}`} className="py-1.5 first:pt-0 last:pb-0 text-xs leading-5 text-foreground">
              {line}
            </div>
          ))}
        </div>
      )}

      {errorText && (
        <div className="rounded-md border border-error-border bg-error-subtle px-2.5 py-1.5 text-xs text-error-subtle-foreground">
          {errorText}
        </div>
      )}
    </div>
  )
}

export function presentSubagentControlTool({
  tool,
  output,
  toolCallId,
  hasError,
  status
}: {
  tool: SubagentControlToolCall
  output?: unknown
  toolCallId?: string
  hasError?: boolean
  status?: ToolStatus
}): ResolvedAgentToolPresentation {
  const effectiveOutput = output ?? tool.output
  const errorText = resolveControlErrorText(effectiveOutput, hasError, tool.status)
  const isWorking = !errorText && (status === 'streaming' || status === 'invoking' || status === 'pending')

  let messageText: string | undefined
  let entries: SubagentEntry[] | undefined
  let listLines: string[] | undefined

  switch (tool.action) {
    case 'message':
      messageText = nonEmptyString(tool.message)
      break
    case 'wait':
      entries = parseAgentStateEntries(effectiveOutput)
      break
    case 'list':
      entries = parseSubagentListEntries(effectiveOutput)
      if (!entries) listLines = extractListTextLines(effectiveOutput)
      break
    case 'stop':
    case 'interrupt':
    case 'resume':
      messageText = nonEmptyString(tool.message)
      break
  }

  const hasDetails = Boolean(
    !isWorking && (messageText || (entries && entries.length > 0) || (listLines && listLines.length > 0) || errorText)
  )

  return {
    key: `subagent_control:${tool.action}`,
    header: <SubagentControlLabel tool={tool} entries={entries} isWorking={isWorking} />,
    actions:
      toolCallId && tool.targetIds && tool.targetIds.length > 0 ? (
        <SubagentJumpAction tool={tool} toolCallId={toolCallId} />
      ) : undefined,
    renderBody: hasDetails
      ? () => (
          <SubagentControlDetails
            messageText={messageText}
            entries={entries}
            listLines={listLines}
            errorText={errorText}
          />
        )
      : undefined
  }
}
