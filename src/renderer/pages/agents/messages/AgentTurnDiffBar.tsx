import { ArrowUpRight, FileDiff } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import type { DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import { Button } from '@cherrystudio/ui'
import type { AgentTurnDiffSummary } from '@renderer/components/chat/messages/tools/model/agentTurnDiffModel'
import { getPathBasename } from '@renderer/components/chat/panes/artifactPanePath'

const MAX_VISIBLE_FILE_CHIPS = 3

export interface AgentTurnDiffBarProps {
  summary: Pick<AgentTurnDiffSummary, 'turnId' | 'files' | 'partial' | 'totalAdditions' | 'totalDeletions'>
  onReview: (target: DiffReviewTarget) => void
}

export const AgentTurnDiffBar = memo(function AgentTurnDiffBar({ summary, onReview }: AgentTurnDiffBarProps) {
  const { t } = useTranslation()
  const visibleFiles = summary.files.slice(0, MAX_VISIBLE_FILE_CHIPS)
  const hiddenCount = Math.max(0, summary.files.length - visibleFiles.length)

  return (
    <div
      data-testid={`agent-turn-diff-bar-${summary.turnId}`}
      className="mt-2.5 mb-1 flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-background-subtle/50 px-3 py-1.5 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5 font-medium text-foreground">
          <FileDiff size={14} className="text-muted-foreground" aria-hidden />
          <span>
            {summary.partial
              ? t('agent.diff.partial')
              : t('agent.diff.turn_bar.files_changed', { count: summary.files.length })}
          </span>
        </span>
        {(!summary.partial || summary.totalAdditions > 0 || summary.totalDeletions > 0) && (
          <span
            title={t('agent.diff.cumulative')}
            className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
            <span className="text-success">+{summary.totalAdditions}</span>
            <span className="text-destructive">-{summary.totalDeletions}</span>
          </span>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {visibleFiles.map((file) => (
            <button
              key={file.path}
              type="button"
              title={file.path}
              onClick={() => onReview({ kind: 'turn', turnId: summary.turnId, filePath: file.path })}
              className="max-w-44 cursor-pointer truncate rounded border border-border-subtle bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground">
              {getPathBasename(file.path) || file.path}
            </button>
          ))}
          {hiddenCount > 0 ? <span className="px-1 text-[11px] text-muted-foreground">+{hiddenCount}</span> : null}
        </div>
      </div>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 gap-1 px-2 text-xs"
        onClick={() => onReview({ kind: 'turn', turnId: summary.turnId })}>
        <span>{t('agent.diff.turn_bar.review')}</span>
        <ArrowUpRight size={13} aria-hidden />
      </Button>
    </div>
  )
})
