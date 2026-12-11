import { ChevronDown } from 'lucide-react'
import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import type { ToolRenderItem } from '@renderer/components/chat/messages/tools/toolResponse'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import { cn } from '@renderer/utils/style'
import type { MessageRuntimeTiming } from '@shared/data/types/message'

import { useMessageDisclosureState } from '../hooks/useMessageDisclosureState'
import { useOptionalMessageRenderConfig } from '../MessageListProvider'
import { formatPlaceholderElapsed, usePlaceholderElapsedMs } from './PlaceholderBlock'
import { getToolFoldTitle, getToolGroupSemanticTitle, ToolBlockGroupHeaderContent } from './ToolBlockGroup'
import { useScrollAnchor } from './useScrollAnchor'

interface BaseProps {
  children: (isExpanded: boolean) => React.ReactNode
  groupId?: string | number
  showElapsed?: boolean
  message: MessageListItem
  toolItems: ToolRenderItem[]
  onFocusWithinChange?: (hasFocus: boolean) => void
}

type Props = BaseProps &
  (
    | { phase: 'active' }
    | {
        phase: 'completed'
        outcome: 'success' | 'error'
        defaultExpanded?: boolean
        /**
         * Preference-driven sync target for histories that contain reasoning.
         * `true` = auto-collapse OFF so the group must open; `false` = auto-collapse
         * ON so it must close; `undefined` = no reasoning present, leave manual state alone.
         */
        syncExpanded?: boolean
      }
  )

const PROCESS_GROUP_SPACING_CLASS_NAME = 'mb-2 [.block-wrapper+&]:mt-2'
const PROCESS_CONTENT_CLASS_NAME =
  'flex w-full flex-col gap-3 [&>.block-wrapper+.block-wrapper]:mt-0! [&>.block-wrapper:empty]:hidden [&>.block-wrapper]:mt-0! [&_.message-thought-container]:mt-0! [&_.message-thought-container]:mb-0!'
// Flat steps hang off a rail under the toggle's center; icons line up with the header text.
const FLAT_PROCESS_CONTENT_CLASS_NAME = 'ml-[9.5px] w-auto gap-0 border-l border-border/70 pl-[21.5px]'
const FLAT_TOGGLE_CLASS_NAME =
  'size-5 shrink-0 rounded-[5px] border border-border bg-background p-[3px] text-foreground-tertiary motion-safe:transition-transform'
const FLAT_TRIGGER_TOGGLE_CLASS_NAME =
  'gap-3 [&>svg]:size-5 [&>svg]:rounded-[5px] [&>svg]:border [&>svg]:border-border [&>svg]:bg-background [&>svg]:p-[3px] [&>svg]:text-foreground-tertiary [&>svg]:opacity-100'
// Rows fade in one after another while the group opens; delays cap so long lists still finish fast.
const FLAT_STEP_REVEAL_CLASS_NAME =
  'motion-safe:[&[data-flat-steps-reveal]_[data-flat-step]]:animate-in motion-safe:[&[data-flat-steps-reveal]_[data-flat-step]]:fade-in-0 motion-safe:[&[data-flat-steps-reveal]_[data-flat-step]]:slide-in-from-top-1 motion-safe:[&[data-flat-steps-reveal]_[data-flat-step]]:duration-200 motion-safe:[&[data-flat-steps-reveal]_[data-flat-step]]:[animation-fill-mode:both] motion-safe:[&[data-flat-steps-reveal]_[data-flat-step]]:[animation-delay:calc(var(--flat-step-index,0)*30ms)]'
const FLAT_STEP_REVEAL_MAX_INDEX = 12
const FLAT_STEP_REVEAL_MS = 700

/** Staggers the rows of a just-opened group; remounts (virtual scroll, reloads) stay static. */
function useStaggeredStepReveal(rootRef: React.RefObject<HTMLElement | null>, isExpanded: boolean) {
  const requestedRef = useRef(false)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!isExpanded || !requestedRef.current || !root) return
    requestedRef.current = false
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    root.querySelectorAll<HTMLElement>('[data-flat-step]').forEach((step, index) => {
      step.style.setProperty('--flat-step-index', String(Math.min(index, FLAT_STEP_REVEAL_MAX_INDEX)))
    })
    root.setAttribute('data-flat-steps-reveal', '')
    const timer = setTimeout(() => root.removeAttribute('data-flat-steps-reveal'), FLAT_STEP_REVEAL_MS)
    return () => {
      clearTimeout(timer)
      root.removeAttribute('data-flat-steps-reveal')
    }
  }, [isExpanded, rootRef])
  return () => {
    requestedRef.current = true
  }
}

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

/** Working time of a finished turn, excluding time spent waiting on approvals. */
function getCompletedElapsedMs(message: MessageListItem): number | undefined {
  const runtimeTiming = message.stats?.runtimeTiming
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
}

/** Folds a settled flat-step turn's whole working history behind one "worked for" header. */
export const TurnHistoryDisclosure = React.memo(function TurnHistoryDisclosure({
  children,
  message
}: {
  children: React.ReactNode
  message: MessageListItem
}) {
  const { t } = useTranslation()
  const [isExpanded, setIsExpanded] = useMessageDisclosureState('turn-history', false)
  const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()
  const elapsedMs = getCompletedElapsedMs(message)
  const label =
    elapsedMs === undefined
      ? t('message.tools.processed')
      : t('message.tools.flat.workedFor', { time: formatPlaceholderElapsed(elapsedMs, t) })

  return (
    <div
      ref={anchorRef}
      data-testid="turn-history"
      className={cn('w-full max-w-full', PROCESS_GROUP_SPACING_CLASS_NAME)}>
      <button
        type="button"
        data-testid="turn-history-trigger"
        data-turn-history-toggle={message.id}
        aria-expanded={isExpanded}
        onClick={() =>
          withScrollAnchor(() => setIsExpanded(!isExpanded), { enterReadingMode: !isExpanded, settleAfterMs: 220 })
        }
        className="group/tool-group-trigger flex min-h-7 w-fit max-w-full items-center gap-3 rounded bg-transparent py-0.5 text-left text-[13px] text-foreground-tertiary select-none hover:text-foreground focus-visible:bg-accent/50 focus-visible:outline-none">
        <ChevronDown aria-hidden="true" className={cn(FLAT_TOGGLE_CLASS_NAME, !isExpanded && '-rotate-90')} />
        <span className="truncate">{label}</span>
      </button>
      {isExpanded && (
        <div
          data-testid="turn-history-content"
          className="flex w-full flex-col pt-2 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200">
          {children}
        </div>
      )}
    </div>
  )
})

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

const FLAT_SUMMARY_MAX_ACTIVITIES = 3

/** Summarizes a finished flat tool group with up to 3 distinct semantic activities (e.g. `Ran tools 4 times · View repo, Check changes`). */
export function formatFlatProcessSummary(
  toolItems: readonly ToolRenderItem[],
  t: ReturnType<typeof useTranslation>['t'],
  language?: string
): string {
  const baseLabel = t('message.tools.flat.groupHeader', { count: toolItems.length })
  const genericProcessed = t('message.tools.processed')
  const uniqueTitles: string[] = []
  const seen = new Set<string>()
  for (const item of toolItems) {
    const title = getToolFoldTitle(item, t).trim()
    if (!title || title === genericProcessed || seen.has(title)) continue
    seen.add(title)
    uniqueTitles.push(title)
  }
  if (uniqueTitles.length === 0) return baseLabel

  const lowerLang = language?.toLowerCase() ?? ''
  const separator = lowerLang.startsWith('zh') || lowerLang.startsWith('ja') ? '、' : ', '
  const displayed = uniqueTitles.slice(0, FLAT_SUMMARY_MAX_ACTIVITIES).join(separator)
  return `${baseLabel} · ${displayed}${uniqueTitles.length > FLAT_SUMMARY_MAX_ACTIVITIES ? '…' : ''}`
}

const ActiveProcessHeader = React.memo(function ActiveProcessHeader({
  createdAt,
  flatToolSteps = false,
  startedAtMs,
  toolItems
}: {
  createdAt: string
  flatToolSteps?: boolean
  startedAtMs?: number
  toolItems: ToolRenderItem[]
}) {
  const { t } = useTranslation()
  const effectiveCreatedAt = useMemo(() => {
    if (startedAtMs !== undefined && Number.isFinite(startedAtMs)) {
      return new Date(startedAtMs).toISOString()
    }
    return createdAt
  }, [createdAt, startedAtMs])
  const elapsedMs = usePlaceholderElapsedMs(effectiveCreatedAt)
  const elapsedText = formatPlaceholderElapsed(elapsedMs, t)
  const activeItem = flatToolSteps
    ? (toolItems.findLast(
        (item) =>
          item.toolResponse.status !== 'done' &&
          item.toolResponse.status !== 'error' &&
          item.toolResponse.status !== 'cancelled'
      ) ?? toolItems.at(-1))
    : undefined
  const summary = activeItem
    ? getToolGroupSemanticTitle(activeItem.toolResponse, 'invoking', t)
    : t('message.processing').replace(/(?:\.{3}|…)\s*$/u, '')

  return <ToolBlockGroupHeaderContent items={toolItems} elapsedText={elapsedText} summary={summary} preferSummary />
})

/** The top-level process group across both active and completed message phases. */
const MessageProcessGroup = React.memo(function MessageProcessGroup(props: Props) {
  const { children, groupId, message, showElapsed = true, toolItems, onFocusWithinChange } = props
  const { i18n, t } = useTranslation()
  const { flatToolSteps } = useOptionalMessageRenderConfig()
  const disclosureKey = groupId === undefined ? 'completed-process' : `completed-process:${groupId}`
  const [isExpanded, setIsExpanded] = useMessageDisclosureState(
    disclosureKey,
    props.phase === 'completed' && (props.defaultExpanded ?? false)
  )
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
  const [isLiveExpanded, setIsLiveExpanded] = useMessageDisclosureState(
    flatToolSteps && props.phase === 'active' ? `live-process:${groupId ?? ''}` : undefined,
    true
  )
  const requestStepReveal = useStaggeredStepReveal(
    anchorRef,
    flatToolSteps && (props.phase === 'active' ? isLiveExpanded : isExpanded)
  )
  const runtimeTiming = message.stats?.runtimeTiming
  const completedElapsedMs = useMemo(
    () => (props.phase === 'active' ? undefined : getCompletedElapsedMs(message)),
    [message, props.phase]
  )

  if (props.phase === 'active') {
    const liveHeaderContent = showElapsed ? (
      <ActiveProcessHeader
        createdAt={message.createdAt}
        flatToolSteps={flatToolSteps}
        startedAtMs={runtimeTiming?.startedAt}
        toolItems={toolItems}
      />
    ) : (
      <ToolBlockGroupHeaderContent items={toolItems} summary={t('message.tools.processed')} preferSummary />
    )
    return (
      <div
        ref={anchorRef}
        className={cn(
          'group/live-tool-group w-full max-w-full',
          PROCESS_GROUP_SPACING_CLASS_NAME,
          flatToolSteps && FLAT_STEP_REVEAL_CLASS_NAME
        )}
        onFocus={onFocusWithinChange && (() => onFocusWithinChange(true))}
        onBlur={
          onFocusWithinChange &&
          ((event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) onFocusWithinChange(false)
          })
        }
        data-testid="live-tool-group">
        {flatToolSteps ? (
          <button
            type="button"
            data-testid="live-tool-group-header"
            aria-expanded={isLiveExpanded}
            onClick={() => {
              if (!isLiveExpanded) requestStepReveal()
              withScrollAnchor(() => setIsLiveExpanded(!isLiveExpanded), {
                enterReadingMode: !isLiveExpanded,
                settleAfterMs: 220
              })
            }}
            className="group/tool-group-trigger flex min-h-7 w-fit max-w-full items-center gap-3 rounded bg-transparent py-0.5 text-left select-none focus-visible:bg-accent/50 focus-visible:outline-none">
            <ChevronDown aria-hidden="true" className={cn(FLAT_TOGGLE_CLASS_NAME, !isLiveExpanded && '-rotate-90')} />
            <div className="min-w-0 overflow-hidden">{liveHeaderContent}</div>
          </button>
        ) : (
          <div
            data-testid="live-tool-group-header"
            className="flex min-h-7 w-full items-center py-0.5 text-left select-none">
            <div className="min-w-0 flex-1 overflow-hidden">{liveHeaderContent}</div>
          </div>
        )}
        <div
          data-testid="live-tool-group-content"
          hidden={flatToolSteps && !isLiveExpanded}
          className={cn(PROCESS_CONTENT_CLASS_NAME, 'pt-2', flatToolSteps && FLAT_PROCESS_CONTENT_CLASS_NAME)}>
          {children(true)}
        </div>
      </div>
    )
  }

  const elapsedText =
    !showElapsed || completedElapsedMs === undefined ? undefined : formatPlaceholderElapsed(completedElapsedMs, t)
  const summary =
    props.outcome === 'error' && message.status !== 'paused'
      ? t('message.tools.error')
      : toolItems.length > 0
        ? flatToolSteps
          ? formatFlatProcessSummary(toolItems, t, i18n?.language)
          : t('message.tools.groupHeader', { count: toolItems.length })
        : t('message.tools.processed')
  const header = (
    <ToolBlockGroupHeaderContent items={toolItems} elapsedText={elapsedText} summary={summary} preferSummary />
  )

  return (
    <div
      ref={anchorRef}
      className={cn(
        'group/completed-tool-history w-full max-w-full',
        PROCESS_GROUP_SPACING_CLASS_NAME,
        flatToolSteps && FLAT_STEP_REVEAL_CLASS_NAME
      )}>
      <Accordion
        type="single"
        collapsible
        value={isExpanded ? 'history' : ''}
        onValueChange={(value) => {
          if (value === 'history') requestStepReveal()
          withScrollAnchor(() => setIsExpanded(value === 'history'), {
            enterReadingMode: value === 'history',
            settleAfterMs: 220
          })
        }}>
        <AccordionItem value="history" className="border-0 first:border-t-0">
          <AccordionTrigger
            data-testid="completed-process-trigger"
            className={cn(
              'group/tool-group-trigger h-auto min-h-7 w-fit max-w-full flex-none justify-start gap-1.5 rounded bg-transparent px-0 py-0.5 text-left font-normal shadow-none select-none hover:no-underline focus-visible:bg-accent/50 focus-visible:outline-none [&>svg]:size-3.5 [&>svg]:-rotate-90 [&>svg]:opacity-60 motion-safe:[&>svg]:transition-transform motion-reduce:[&>svg]:transition-none [&[data-state=open]>svg]:rotate-0',
              flatToolSteps && ['flex-row-reverse', FLAT_TRIGGER_TOGGLE_CLASS_NAME]
            )}>
            <div className="min-w-0 overflow-hidden">{header}</div>
          </AccordionTrigger>
          <AccordionContent
            data-testid="tool-history-content"
            className={cn(
              PROCESS_CONTENT_CLASS_NAME,
              'px-0 pt-2 pb-0 text-inherit',
              flatToolSteps && FLAT_PROCESS_CONTENT_CLASS_NAME
            )}
            contentClassName="text-inherit motion-safe:data-[state=open]:[animation-duration:200ms] motion-safe:data-[state=closed]:[animation-duration:160ms] motion-reduce:animate-none">
            <CompletedProcessContent render={children} />
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
})

export default MessageProcessGroup
