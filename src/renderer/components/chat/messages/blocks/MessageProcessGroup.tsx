import { Brain } from 'lucide-react'
import React, { useCallback, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import type { ToolRenderItem } from '@renderer/components/chat/messages/tools/toolResponse'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import { useProjectionPartValue } from '@renderer/hooks/agent/useProjectionPart'
import type { CherryMessagePart, MessageRuntimeTiming } from '@shared/data/types/message'

import { useMessageDisclosureState } from '../hooks/useMessageDisclosureState'
import { formatPlaceholderElapsed, usePlaceholderElapsedMs } from './PlaceholderBlock'
import { ToolBlockGroupHeaderContent } from './ToolBlockGroup'
import { digestToolItems, isStreamingThinkingPart, type ToolGroupDigest } from './toolGroupDigest'
import { useScrollAnchor } from './useScrollAnchor'

interface BaseProps {
  children: (isExpanded: boolean) => React.ReactNode
  digest?: ToolGroupDigest
  groupId?: string | number
  showElapsed?: boolean
  message: MessageListItem
  thinkingPart?: { part: CherryMessagePart; partId?: string }
  toolItems: ToolRenderItem[]
  onFocusWithinChange?: (hasFocus: boolean) => void
}

type Props = BaseProps &
  (
    | {
        phase: 'active'
        defaultExpanded?: boolean
      }
    | {
        phase: 'completed'
        outcome: 'success' | 'error'
        collapsedContent?: React.ReactNode
        defaultExpanded?: boolean
        /**
         * Preference-driven sync target for histories that contain reasoning.
         * `true` = auto-collapse OFF so the group must open; `false` = auto-collapse
         * ON so it must close; `undefined` = no reasoning present, leave manual state alone.
         */
        syncExpanded?: boolean
      }
  )

const ACTIVE_THINKING_ICON = <Brain aria-hidden="true" className="size-3.5" />
const PROCESS_GROUP_SPACING_CLASS_NAME = 'mb-2 [.block-wrapper+&]:mt-2'
const PROCESS_CONTENT_CLASS_NAME =
  'flex w-full flex-col gap-3 [&>.block-wrapper+.block-wrapper]:mt-0! [&>.block-wrapper:empty]:hidden [&>.block-wrapper]:mt-0! [&_.message-thought-container]:mt-0! [&_.message-thought-container]:mb-0!'

function getApprovalWaitDurationMs(runtimeTiming: MessageRuntimeTiming): number {
  const completedAt = runtimeTiming.completedAt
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

/**
 * Radix `AccordionContent` mounts its children only while the item is open (and
 * during the close animation), so this component never renders for a collapsed
 * group. The render function therefore always receives `true`: passing the live
 * `isExpanded` value would blank the content while the close animation runs.
 */
const CompletedProcessContent = React.memo(function CompletedProcessContent({
  render
}: {
  render: (isExpanded: boolean) => React.ReactNode
}) {
  return <>{render(true)}</>
})

const ActiveProcessHeader = React.memo(function ActiveProcessHeader({
  createdAt,
  digest,
  startedAtMs,
  thinkingPart,
  toolItems
}: {
  createdAt: string
  digest?: ToolGroupDigest
  startedAtMs?: number
  thinkingPart?: { part: CherryMessagePart; partId?: string }
  toolItems: ToolRenderItem[]
}) {
  const { t } = useTranslation()
  const isThinking = useProjectionPartValue(thinkingPart?.partId, thinkingPart?.part, isStreamingThinkingPart)
  const effectiveCreatedAt = useMemo(() => {
    if (startedAtMs !== undefined && Number.isFinite(startedAtMs)) {
      return new Date(startedAtMs).toISOString()
    }
    return createdAt
  }, [createdAt, startedAtMs])
  const elapsedMs = usePlaceholderElapsedMs(effectiveCreatedAt)
  const elapsedText = formatPlaceholderElapsed(elapsedMs, t)
  const summary = t('message.processing').replace(/(?:\.{3}|…)\s*$/u, '')

  return (
    <ToolBlockGroupHeaderContent
      items={toolItems}
      digest={digest}
      elapsedText={elapsedText}
      summary={summary}
      activityLabel={isThinking ? t('message.tools.thinkingHeader') : undefined}
      activityIcon={isThinking ? ACTIVE_THINKING_ICON : undefined}
      isLiveProgress
      semanticToolTitle
      showContentIcon
      showLatestWhenComplete
    />
  )
})

/** The top-level process group across both active and completed message phases. */
const MessageProcessGroup = React.memo(function MessageProcessGroup(props: Props) {
  const { children, digest, groupId, message, showElapsed = true, thinkingPart, toolItems, onFocusWithinChange } = props
  const { t } = useTranslation()
  const disclosurePrefix = props.phase === 'active' ? 'live-process' : 'completed-process'
  const disclosureKey = groupId === undefined ? disclosurePrefix : `${disclosurePrefix}:${groupId}`
  // A reasoning-only active group keeps its preview visible, as before.
  const defaultExpanded =
    props.phase === 'active'
      ? toolItems.length === 0 || (props.defaultExpanded ?? false)
      : (props.defaultExpanded ?? false)
  const [isExpanded, setIsExpanded] = useMessageDisclosureState(disclosureKey, defaultExpanded)
  const syncTarget = props.phase === 'completed' ? props.syncExpanded : undefined
  const [previousSyncTarget, setPreviousSyncTarget] = useMessageDisclosureState(
    syncTarget === undefined ? undefined : `${disclosureKey}-preference`,
    syncTarget ?? false
  )

  useEffect(() => {
    if (syncTarget === undefined) return
    if (previousSyncTarget !== syncTarget) setIsExpanded(syncTarget)
    setPreviousSyncTarget(syncTarget)
  }, [previousSyncTarget, setIsExpanded, setPreviousSyncTarget, syncTarget])
  const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()
  const effectiveDigest = useMemo(() => digest ?? digestToolItems(toolItems), [digest, toolItems])
  const runtimeTiming = message.stats?.runtimeTiming
  const completedElapsedMs = useMemo(() => {
    if (props.phase === 'active') return undefined
    if (runtimeTiming?.completedAt !== undefined) {
      const wallClockMs = Math.max(0, runtimeTiming.completedAt - runtimeTiming.startedAt)
      return Math.max(0, wallClockMs - getApprovalWaitDurationMs(runtimeTiming))
    }
    if (typeof message.stats?.timeCompletionMs === 'number') return message.stats.timeCompletionMs
    if (!message.updatedAt) return undefined

    const startedAt = Date.parse(message.createdAt)
    const finishedAt = Date.parse(message.updatedAt)
    if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt) || finishedAt < startedAt) return undefined
    return finishedAt - startedAt
  }, [message.createdAt, message.stats?.timeCompletionMs, message.updatedAt, props.phase, runtimeTiming])

  const handleFocus = useCallback(() => {
    onFocusWithinChange?.(true)
  }, [onFocusWithinChange])
  const handleBlur = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) onFocusWithinChange?.(false)
    },
    [onFocusWithinChange]
  )
  const handleCompletedValueChange = useCallback(
    (value: string) => {
      withScrollAnchor(() => setIsExpanded(value === 'history'), {
        enterReadingMode: value === 'history',
        settleAfterMs: 220
      })
    },
    [setIsExpanded, withScrollAnchor]
  )

  if (props.phase === 'active') {
    return (
      <div
        ref={anchorRef}
        className={`group/live-tool-group w-full max-w-full ${PROCESS_GROUP_SPACING_CLASS_NAME}`}
        onFocus={onFocusWithinChange ? handleFocus : undefined}
        onBlur={onFocusWithinChange ? handleBlur : undefined}
        data-testid="live-tool-group">
        <Accordion
          type="single"
          collapsible
          value={isExpanded ? 'live' : ''}
          onValueChange={(value) =>
            withScrollAnchor(() => setIsExpanded(value === 'live'), {
              enterReadingMode: value === 'live',
              settleAfterMs: 220
            })
          }>
          <AccordionItem value="live" className="border-0 first:border-t-0">
            <AccordionTrigger
              data-testid="live-tool-group-header"
              className="group/tool-group-trigger h-auto min-h-7 w-full max-w-full flex-none justify-start gap-1.5 rounded bg-transparent px-0 py-0.5 text-left font-normal shadow-none select-none hover:no-underline focus-visible:bg-accent/50 [&>svg]:size-3.5 [&>svg]:-rotate-90 [&>svg]:opacity-0 [&>svg]:transition-[transform,opacity] hover:[&>svg]:opacity-60 focus-visible:[&>svg]:opacity-60 [&[data-state=open]>svg]:rotate-0 [&[data-state=open]>svg]:opacity-60">
              <div className="min-w-0 flex-1 overflow-hidden">
                {showElapsed ? (
                  <ActiveProcessHeader
                    createdAt={message.createdAt}
                    digest={digest}
                    startedAtMs={runtimeTiming?.startedAt}
                    thinkingPart={thinkingPart}
                    toolItems={toolItems}
                  />
                ) : (
                  <ToolBlockGroupHeaderContent
                    items={toolItems}
                    digest={effectiveDigest}
                    summary={t('message.tools.processed')}
                    preferSummary={effectiveDigest.total === 0}
                    semanticToolTitle
                    showContentIcon
                    showLatestWhenComplete
                  />
                )}
              </div>
            </AccordionTrigger>
            <AccordionContent
              data-testid="live-tool-group-content"
              className={`${PROCESS_CONTENT_CLASS_NAME} px-0 pt-2 pb-0 text-inherit`}
              contentClassName="text-inherit motion-safe:data-[state=open]:[animation-duration:200ms] motion-safe:data-[state=closed]:[animation-duration:160ms] motion-reduce:animate-none">
              <CompletedProcessContent render={children} />
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </div>
    )
  }

  const elapsedText =
    !showElapsed || completedElapsedMs === undefined ? undefined : formatPlaceholderElapsed(completedElapsedMs, t)
  const hasToolOutcome = effectiveDigest.total > 0
  const isTurnError = props.outcome === 'error' && message.status !== 'paused'
  const summary =
    isTurnError && !hasToolOutcome
      ? t('message.tools.error')
      : hasToolOutcome
        ? t('message.tools.groupHeader', { count: effectiveDigest.total })
        : t('message.tools.processed')
  const header = (
    <ToolBlockGroupHeaderContent
      items={toolItems}
      digest={effectiveDigest}
      elapsedText={elapsedText}
      summary={summary}
      suppressErrorBadge={message.status === 'paused'}
      preferSummary={!hasToolOutcome}
      semanticToolTitle
      showContentIcon
      showLatestWhenComplete
    />
  )

  return (
    <div
      ref={anchorRef}
      className={`group/completed-tool-history w-full max-w-full ${PROCESS_GROUP_SPACING_CLASS_NAME}`}>
      <Accordion
        type="single"
        collapsible
        value={isExpanded ? 'history' : ''}
        onValueChange={handleCompletedValueChange}>
        <AccordionItem value="history" className="border-0 first:border-t-0">
          <AccordionTrigger
            data-testid="completed-process-trigger"
            className="group/tool-group-trigger h-auto min-h-7 w-fit max-w-full flex-none justify-start gap-1.5 rounded bg-transparent px-0 py-0.5 text-left font-normal shadow-none select-none hover:no-underline focus-visible:bg-accent/50 [&>svg]:size-3.5 [&>svg]:-rotate-90 [&>svg]:opacity-60 motion-safe:[&>svg]:transition-transform motion-reduce:[&>svg]:transition-none [&[data-state=open]>svg]:rotate-0">
            <div className="min-w-0 overflow-hidden">{header}</div>
          </AccordionTrigger>
          <AccordionContent
            data-testid="tool-history-content"
            className={`${PROCESS_CONTENT_CLASS_NAME} px-0 pt-2 pb-0 text-inherit`}
            contentClassName="text-inherit motion-safe:data-[state=open]:[animation-duration:200ms] motion-safe:data-[state=closed]:[animation-duration:160ms] motion-reduce:animate-none">
            <CompletedProcessContent render={children} />
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      {!isExpanded && props.collapsedContent}
    </div>
  )
})

export default MessageProcessGroup
