import { RefreshCw } from 'lucide-react'
import React, { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import type { ToolRenderItem } from '@renderer/components/chat/messages/tools/toolResponse'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import { useProjectionPartValue } from '@renderer/hooks/agent/useProjectionPart'
import type { CherryMessagePart, MessageRuntimeTiming } from '@shared/data/types/message'
import type { RetryPartData } from '@shared/data/types/uiParts'

import {
  CompactLivePreviewContext,
  DisclosureScopeContext,
  useMessageDisclosureState
} from '../hooks/useMessageDisclosureState'
import { formatPlaceholderElapsed, usePlaceholderElapsedMs } from './PlaceholderBlock'
import { PlaceholderShimmerText } from './PlaceholderShimmerText'
import { classifyToolActivity, digestToolItems, isStreamingThinkingPart, type ToolGroupDigest } from './toolGroupDigest'
import { RetryProgressBar, useRetryCountdown } from './useRetryCountdown'
import { useScrollAnchor } from './useScrollAnchor'

type ActiveRetryData = Extract<RetryPartData, { state: 'retrying' }>

interface Props {
  children: () => React.ReactNode
  digest?: ToolGroupDigest
  waitingForInput?: boolean
  syncReasoning?: boolean
  groupId?: string | number
  showElapsed?: boolean
  message: MessageListItem
  thinkingPart?: { part: CherryMessagePart; partId?: string }
  retry?: ActiveRetryData
  toolItems: ToolRenderItem[]
  phase: 'active' | 'completed'
  outcome?: 'success' | 'error'
  collapsedContent?: React.ReactNode
  defaultExpanded?: boolean
  containsChild?: (leafKey: string) => boolean
}

const PROCESS_GROUP_SPACING_CLASS_NAME = 'mb-2 [.block-wrapper+&]:mt-2'
const PROCESS_TRIGGER_BASE_CLASS_NAME =
  'group/tool-group-trigger h-auto w-fit max-w-full flex-none justify-start gap-1.5 rounded bg-transparent px-0 py-0.5 text-left font-normal shadow-none select-none hover:no-underline focus-visible:bg-accent/50 [&>svg]:size-3.5 [&>svg]:-rotate-90 [&>svg]:opacity-60 motion-safe:[&>svg]:transition-transform motion-reduce:[&>svg]:transition-none [&[data-state=open]>svg]:rotate-0'
const PROCESS_CONTENT_CLASS_NAME =
  'flex w-full flex-col gap-3 [&_.animate-spin]:animate-none [&_.animate-pulse]:animate-none [&>.block-wrapper+.block-wrapper]:mt-0! [&>.block-wrapper:empty]:hidden [&>.block-wrapper]:mt-0! [&_.message-thought-container]:mt-0! [&_.message-thought-container]:mb-0!'

function getApprovalWaitDurationMs(
  runtimeTiming: MessageRuntimeTiming,
  completedAt = runtimeTiming.completedAt
): number {
  if (completedAt === undefined) return 0
  const intervals = runtimeTiming.spans
    .filter((span) => span.kind === 'approval-wait')
    .map((span) => ({
      startedAt: Math.max(runtimeTiming.startedAt, span.startedAt),
      completedAt: Math.min(completedAt, span.completedAt ?? completedAt)
    }))
    .filter((span) => span.completedAt > span.startedAt)
    .sort((left, right) => left.startedAt - right.startedAt)

  let durationMs = 0
  let mergedStart: number | undefined
  let mergedEnd: number | undefined
  for (const interval of intervals) {
    if (mergedStart === undefined || mergedEnd === undefined) {
      mergedStart = interval.startedAt
      mergedEnd = interval.completedAt
    } else if (interval.startedAt <= mergedEnd) {
      mergedEnd = Math.max(mergedEnd, interval.completedAt)
    } else {
      durationMs += mergedEnd - mergedStart
      mergedStart = interval.startedAt
      mergedEnd = interval.completedAt
    }
  }
  if (mergedStart !== undefined && mergedEnd !== undefined) durationMs += mergedEnd - mergedStart
  return durationMs
}

// Keep expensive viewers lazy, including during the close transition.
const ProcessContent = React.memo(function ProcessContent({ render }: { render: () => React.ReactNode }) {
  return <>{render()}</>
})

function ActiveTime({ createdAt, timing }: { createdAt: string; timing?: MessageRuntimeTiming }) {
  const { t } = useTranslation()
  const start = timing?.startedAt ?? Date.parse(createdAt)
  const elapsed = usePlaceholderElapsedMs(Number.isFinite(start) ? new Date(start).toISOString() : createdAt)
  if (!Number.isFinite(start)) return null
  const wait = timing ? getApprovalWaitDurationMs(timing, start + elapsed) : 0
  return <> · {formatPlaceholderElapsed(Math.max(0, elapsed - wait), t)}</>
}

function ProcessHeader({
  digest,
  expanded,
  hasLivePreview = false,
  props
}: {
  digest: ToolGroupDigest
  expanded: boolean
  hasLivePreview?: boolean
  props: Props
}) {
  const { t } = useTranslation()
  const { thinkingPart, phase, message, retry, showElapsed = true } = props
  const thinking = useProjectionPartValue(thinkingPart?.partId, thinkingPart?.part, isStreamingThinkingPart)
  const active = phase === 'active'
  const waiting = digest.waitingItem?.view
  const running = digest.runningItem?.view
  const failed = props.outcome === 'error' || digest.errorCount > 0
  const paused = message.status === 'paused'
  const unknown = running && (!active || running.turnEnded || running.canonical?.turnEnded)
  const retrying = active && !!retry && !waiting && !props.waitingForInput && !paused
  const { remainingSeconds: retrySeconds } = useRetryCountdown(
    retrying ? retry.retryFrom : undefined,
    retrying ? retry.retryAt : undefined
  )
  const working =
    !unknown && active && (showElapsed || !!running || retrying) && !waiting && !props.waitingForInput && !paused
  const timing = message.stats?.runtimeTiming
  const elapsed =
    timing?.completedAt !== undefined
      ? timing.completedAt - timing.startedAt - getApprovalWaitDurationMs(timing)
      : (message.stats?.timeCompletionMs ?? Date.parse(message.updatedAt ?? '') - Date.parse(message.createdAt))
  let label = t('message.tools.processed')
  if (props.waitingForInput) label = t('chat.message.flow.status.awaiting_input')
  else if (waiting) {
    if (waiting.canonical?.kind === 'ask_user_question' || waiting.identity.displayName === 'AskUserQuestion')
      label = t('chat.message.flow.status.awaiting_input')
    else
      label =
        digest.waitingCount > 1
          ? t('message.tools.digest.waitingApprovalCount', { count: digest.waitingCount })
          : t('message.tools.digest.waitingApproval')
  } else if (retrying)
    label =
      retrySeconds !== undefined && retrySeconds > 0
        ? t('message.retry.status_in', { model: retry.modelId, attempt: retry.attempt, seconds: retrySeconds })
        : t('message.retry.status', { model: retry.modelId, attempt: retry.attempt })
  else if (working)
    label = thinking && !running ? t('stream.thinking') : t('message.processing').replace(/(?:\.{3}|…)\s*$/u, '')
  else if (unknown) label = t('local_agents.tool_result_unknown')
  else if (paused && (running || digest.total === 0)) label = t('message.tools.cancelled')
  else if (failed)
    label = digest.errorCount
      ? t('message.tools.digest.failedCount', { count: digest.errorCount })
      : t('message.tools.error')
  else if (digest.deniedCount) label = t('agent.toolPermission.decisionDenied')
  else if (digest.cancelledCount) label = t('message.tools.cancelled')

  let detail
  const activity = running ?? digest.lastCompletedItem?.view
  if (!expanded && working && !retrying && !hasLivePreview && activity) {
    const { bucket } = classifyToolActivity(activity)
    const actions = {
      read: 'message.tools.labels.readFile',
      edit: 'message.tools.labels.edit',
      shell: 'message.tools.labels.bash',
      search: 'message.tools.labels.search',
      web:
        activity.canonical?.kind === 'web_fetch' || activity.identity.displayName === 'WebFetch'
          ? 'message.tools.labels.webFetch'
          : 'message.tools.labels.webSearch',
      extension: 'message.tools.labels.tool',
      subagent: 'message.tools.activity.assistantTask',
      silent: 'message.tools.activity.plan'
    }
    detail =
      digest.runningCount > 1 ? t('message.tools.groupHeader', { count: digest.runningCount }) : t(actions[bucket])
  }
  return (
    <span
      data-testid="process-header"
      data-live-progress={working}
      className="flex min-w-0 items-center gap-1.5 text-[13px] font-normal text-muted-foreground">
      {retrying && <RefreshCw aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />}
      {working ? (
        <PlaceholderShimmerText className="shrink-0 tabular-nums">{label}</PlaceholderShimmerText>
      ) : (
        <span className="truncate">{label}</span>
      )}
      {showElapsed && !waiting && !props.waitingForInput && (
        <span className="shrink-0 tabular-nums">
          {active ? (
            <ActiveTime createdAt={message.createdAt} timing={timing} />
          ) : (
            Number.isFinite(elapsed) && elapsed >= 0 && <> · {formatPlaceholderElapsed(elapsed, t)}</>
          )}
        </span>
      )}
      {detail && <span className="truncate text-foreground-tertiary">{detail}</span>}
    </span>
  )
}

/** Keep the same trigger, timer and disclosure identity as steps arrive and settle. */
const MessageProcessGroup = React.memo(function MessageProcessGroup(props: Props) {
  const { t } = useTranslation()
  const { children, digest, groupId, toolItems, message, retry } = props
  const active = props.phase === 'active'
  const effectiveDigest = useMemo(() => digest ?? digestToolItems(toolItems), [digest, toolItems])
  const disclosureKey = groupId === undefined ? 'completed-process' : `completed-process:${groupId}`
  const failure = active && message.status !== 'paused' && props.outcome === 'error'
  const retryReason = active && retry?.reason?.trim() ? retry.reason.trim() : undefined
  const { remainingSeconds: retrySeconds, progress: retryProgress } = useRetryCountdown(
    active && retry ? retry.retryFrom : undefined,
    active && retry ? retry.retryAt : undefined
  )
  const retryLabel =
    active && retry
      ? retrySeconds !== undefined && retrySeconds > 0
        ? t('message.retry.status_in', { model: retry.modelId, attempt: retry.attempt, seconds: retrySeconds })
        : t('message.retry.status', { model: retry.modelId, attempt: retry.attempt })
      : undefined
  const hasLivePreview = active && Boolean(props.collapsedContent)
  return (
    <ProcessDisclosure
      disclosureKey={disclosureKey}
      messageId={message.id}
      active={active}
      syncReasoning={props.syncReasoning}
      defaultExpanded={props.defaultExpanded || failure}
      containsChild={props.containsChild}
      header={(expanded) => (
        <ProcessHeader props={props} digest={effectiveDigest} expanded={expanded} hasLivePreview={hasLivePreview} />
      )}
      statusNote={
        retryReason || retryProgress !== undefined ? (
          <div className="flex flex-col gap-1">
            {retryProgress !== undefined && retryLabel && (
              <RetryProgressBar progress={retryProgress} label={retryLabel} testId="process-retry-progress" />
            )}
            {retryReason && (
              <div
                data-testid="process-retry-reason"
                title={retryReason}
                className="truncate pl-5 text-xs leading-5 text-foreground-tertiary">
                {retryReason}
              </div>
            )}
          </div>
        ) : null
      }
      collapsedContent={props.collapsedContent}>
      {children}
    </ProcessDisclosure>
  )
})

export function ProcessDisclosure({
  disclosureKey,
  messageId,
  active,
  variant = 'group',
  syncReasoning,
  defaultExpanded,
  containsChild,
  header,
  statusNote,
  collapsedContent,
  children
}: {
  disclosureKey: string
  messageId?: string
  active?: boolean
  variant?: 'group' | 'subfold' | 'stretch'
  syncReasoning?: boolean
  defaultExpanded?: boolean
  containsChild?: (leafKey: string) => boolean
  header: (expanded: boolean) => React.ReactNode
  statusNote?: React.ReactNode
  collapsedContent?: React.ReactNode
  children: () => React.ReactNode
}) {
  const parent = React.use(DisclosureScopeContext)
  const scope = parent ? parent + '\0' + disclosureKey : disclosureKey
  const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()
  const [focused, setFocused] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [expanded, setIsExpanded] = useMessageDisclosureState(
    disclosureKey,
    !!defaultExpanded || focused || selecting,
    messageId,
    containsChild
  )
  const [previousPreference, setPreference] = useMessageDisclosureState(
    syncReasoning === undefined ? undefined : `reasoning-preference:${disclosureKey}`,
    syncReasoning,
    messageId
  )
  useEffect(() => {
    if (syncReasoning === undefined) return
    if (previousPreference !== syncReasoning) setIsExpanded(syncReasoning)
    setPreference(syncReasoning)
  }, [previousPreference, setIsExpanded, setPreference, syncReasoning])
  const isExpanded = expanded

  useEffect(() => {
    if (!isExpanded) return
    const node = anchorRef.current
    const doc = node?.ownerDocument
    const check = () => {
      const selection = doc?.getSelection()
      setSelecting(!!node && !!selection && !selection.isCollapsed && selection.containsNode(node, true))
    }
    doc?.addEventListener('selectionchange', check)
    return () => doc?.removeEventListener('selectionchange', check)
  }, [anchorRef, isExpanded])

  // Apply entry transitions only to new rows inserted into an already open live group.
  useEffect(() => {
    const node = anchorRef.current
    if (!active || !node || !isExpanded) return
    const frame = requestAnimationFrame(() => node.setAttribute('data-live-rows', ''))
    return () => {
      cancelAnimationFrame(frame)
      node.removeAttribute('data-live-rows')
    }
  }, [active, anchorRef, isExpanded])

  const isSubfold = variant === 'subfold'
  const isStretch = variant === 'stretch'
  const isCompact = isSubfold || isStretch

  return (
    <div
      data-expands-down
      ref={anchorRef}
      onFocus={() => setFocused(isExpanded)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
      data-testid={isStretch ? 'tool-stretch' : isSubfold ? 'tool-subfold' : active ? 'live-tool-group' : undefined}
      className={
        isCompact ? 'w-full max-w-full' : `message-process w-full max-w-full ${PROCESS_GROUP_SPACING_CLASS_NAME}`
      }>
      <Accordion
        type="single"
        collapsible
        value={isExpanded ? 'history' : ''}
        onValueChange={(value) => withScrollAnchor(() => setIsExpanded(!!value), { settleAfterMs: 220 })}>
        <AccordionItem value="history" className="border-0 first:border-t-0">
          <AccordionTrigger
            data-testid={
              isStretch
                ? 'tool-stretch-trigger'
                : isSubfold
                  ? 'tool-subfold-trigger'
                  : active
                    ? 'live-tool-group-header'
                    : 'completed-process-trigger'
            }
            className={`${PROCESS_TRIGGER_BASE_CLASS_NAME} ${isCompact ? 'min-h-6' : 'min-h-7'}`}>
            {header(isExpanded)}
          </AccordionTrigger>
          {statusNote}
          <AccordionContent
            data-testid={
              isStretch
                ? 'tool-stretch-content'
                : isSubfold
                  ? 'tool-subfold-content'
                  : active
                    ? 'live-tool-group-content'
                    : 'tool-history-content'
            }
            className={
              isCompact
                ? 'ml-[6.5px] flex min-w-0 flex-col gap-2 border-l border-border/60 pt-1.5 pb-0.5 pl-3.5 text-inherit'
                : `${PROCESS_CONTENT_CLASS_NAME} px-0 pt-2 pb-0 text-inherit`
            }
            contentClassName="text-inherit motion-safe:data-[state=open]:[animation-duration:180ms] motion-safe:data-[state=closed]:[animation-duration:160ms] motion-reduce:animate-none">
            <DisclosureScopeContext value={scope}>
              <ProcessContent render={children} />
            </DisclosureScopeContext>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      {!isExpanded &&
        collapsedContent &&
        (active ? (
          <DisclosureScopeContext value={scope}>
            <CompactLivePreviewContext value={true}>
              <div data-testid="live-process-latest-row" className={`${PROCESS_CONTENT_CLASS_NAME} pt-1.5`}>
                {collapsedContent}
              </div>
            </CompactLivePreviewContext>
          </DisclosureScopeContext>
        ) : (
          collapsedContent
        ))}
    </div>
  )
}

export default MessageProcessGroup
