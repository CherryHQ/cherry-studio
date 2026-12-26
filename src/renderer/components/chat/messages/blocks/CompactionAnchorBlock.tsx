import { Loader2 } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { HoverCard, HoverCardContent, HoverCardTrigger, Markdown } from '@cherrystudio/ui'
import { useProjectionPartValue } from '@renderer/hooks/agent/useProjectionPart'
import type { CompactionAnchorData } from '@shared/ai/compaction'
import type { CherryMessagePart } from '@shared/data/types/message'

import MessageTimelineMarker from './MessageTimelineMarker'

const compactionData = (part: CherryMessagePart | undefined) =>
  part?.type === 'data-compaction-anchor' ? part.data : undefined

// Hover previews stay read-only and display image descriptions without loading images.
const summaryMarkdownComponents: React.ComponentProps<typeof Markdown>['components'] = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>
}

interface Props {
  partId?: string
  /** Absent for anchors persisted before the part carried a payload. */
  data?: CompactionAnchorData
}

/**
 * Timeline marker for a compacted stretch of conversation.
 *
 * Two states share one part id, so the same element goes from spinner to
 * settled rule instead of stacking two anchors:
 * - `compacting` — a summarize round-trip is in flight. Turn-start compaction
 *   runs BEFORE the model stream opens, so without this the turn looks stalled.
 * - `done` — the dashed rule, optionally annotated with what the fold saved.
 *
 * A payload-less part (older messages, or the agent-session anchor before it
 * carried status) renders the settled rule — the historical behaviour.
 */
const CompactionAnchorBlock: React.FC<Props> = ({ data: fallback, partId }) => {
  const data = useProjectionPartValue(partId, undefined, compactionData) ?? fallback
  const { t } = useTranslation()
  const markdownId = React.useId()

  // A fold that changed nothing settles as `skipped`: clear the spinner, but draw no
  // marker — an untouched history must not read as a completed compaction (#17837).
  if (data?.status === 'skipped') return null
  const failed = data?.status === 'failed'

  /** Tokens the fold reclaimed, when the path could measure both ends. */
  const saved =
    data?.preTokens !== undefined && data?.postTokens !== undefined && data.preTokens > data.postTokens
      ? data.preTokens - data.postTokens
      : undefined
  const compacting = data?.status === 'compacting'
  const summary = data?.status === 'done' ? data.summary?.trim() : undefined
  const label = compacting
    ? t('chat.compaction.compacting')
    : saved === undefined
      ? t('chat.compaction.compacted_plain')
      : t('chat.compaction.compacted', { count: saved })
  const caption = failed ? (
    <span role="alert" className="text-warning">
      {data.reason === 'model-unavailable'
        ? t('chat.compaction.model_unavailable')
        : t('chat.compaction.failed_continuing')}
    </span>
  ) : summary ? (
    <HoverCard openDelay={160} closeDelay={160}>
      <HoverCardTrigger asChild>
        <span
          tabIndex={0}
          className="shrink-0 cursor-help rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {label}
        </span>
      </HoverCardTrigger>
      <HoverCardContent
        role="tooltip"
        sideOffset={8}
        className="max-h-80 w-96 max-w-[calc(100vw-2rem)] overflow-auto text-sm">
        <Markdown id={markdownId} components={summaryMarkdownComponents} footnoteLabel={t('common.footnotes')}>
          {summary}
        </Markdown>
      </HoverCardContent>
    </HoverCard>
  ) : (
    <span className="shrink-0">{label}</span>
  )

  // An in-loop fold happens between tool calls of one continuous loop, so it
  // renders as a row INSIDE the process group (like a tool entry) rather than a
  // full-width rule that would cut the group in half.
  if (data?.phase === 'in-loop') {
    return (
      <div
        className="flex items-center gap-2 py-0.5 text-xs text-muted-foreground"
        role={compacting ? 'status' : undefined}
        aria-live={compacting ? 'polite' : undefined}>
        {compacting ? (
          <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden />
        ) : (
          <span className="size-1.5 shrink-0 rounded-full bg-border" aria-hidden />
        )}
        {caption}
      </div>
    )
  }

  return (
    <MessageTimelineMarker busy={compacting}>
      {compacting && <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden />}
      {failed || compacting || summary || saved !== undefined || data?.phase === 'agent-session' ? (
        caption
      ) : (
        <span className="size-1.5 shrink-0 rounded-full bg-border" aria-hidden />
      )}
    </MessageTimelineMarker>
  )
}

export default React.memo(CompactionAnchorBlock)
