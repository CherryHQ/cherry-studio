import { FileDiff } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type { DiffFileSummary } from '@cherrystudio/protocol/ui/diff'
import { Button, ItemMedia, itemVariants, Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import type { AgentSessionTurnDiffModel } from '../../diff/agentTurnDiffModel'

type ChangeCategory = 'code' | 'tests' | 'docs' | 'other'
type BreakdownGroup = ChangeCategory | 'total'

interface GroupTotals {
  count: number
  additions: number
  deletions: number
  partial: boolean
}

const BREAKDOWN_LABEL_KEY: Record<
  BreakdownGroup,
  | 'agent.diff.breakdown.code'
  | 'agent.diff.breakdown.tests'
  | 'agent.diff.breakdown.docs'
  | 'agent.diff.breakdown.other'
  | 'agent.diff.breakdown.total'
> = {
  code: 'agent.diff.breakdown.code',
  tests: 'agent.diff.breakdown.tests',
  docs: 'agent.diff.breakdown.docs',
  other: 'agent.diff.breakdown.other',
  total: 'agent.diff.breakdown.total'
}

function classifyChangePath(path: string): ChangeCategory {
  if (/(^|\/)(__tests__|tests?|specs?|e2e)\/|[._-](test|spec)\.|(^|\/)test_/i.test(path)) return 'tests'
  if (/(^|\/)(docs?|documentation)\/|\.(mdx?|rst|adoc|txt)$|(^|\/)(readme|changelog|license)$/i.test(path)) {
    return 'docs'
  }
  if (
    /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|html?|py|rs|go|rb|php|java|kt|swift|[ch](pp)?|cs|dart|sql|sh|lua|scala|exs?|zig)$/i.test(
      path
    )
  ) {
    return 'code'
  }
  return 'other'
}

function computeTotals(files: readonly DiffFileSummary[], modelPartial: boolean): Record<BreakdownGroup, GroupTotals> {
  const empty = (): GroupTotals => ({ additions: 0, deletions: 0, count: 0, partial: false })
  const counts: Record<BreakdownGroup, GroupTotals> = {
    code: empty(),
    tests: empty(),
    docs: empty(),
    other: empty(),
    total: empty()
  }
  for (const file of files) {
    for (const group of [counts[classifyChangePath(file.path)], counts.total]) {
      group.count += 1
      group.additions += file.additions
      group.deletions += file.deletions
      if (file.partial) group.partial = true
    }
  }
  if (modelPartial) counts.total.partial = true
  return counts
}

export function AgentSessionChangesSummary({
  model,
  onOpenChanges
}: {
  model: Pick<AgentSessionTurnDiffModel, 'partial' | 'sessionFiles' | 'totalAdditions' | 'totalDeletions'>
  onOpenChanges?: () => void
}) {
  const { t } = useTranslation()
  const files = model.sessionFiles
  const counts = useMemo(() => computeTotals(files, model.partial), [files, model.partial])

  if (files.length === 0) return null

  const { additions, deletions, partial } = counts.total
  const hasTotals = additions > 0 || deletions > 0
  const title = t('agent.right_pane.tabs.changes')
  const scopeLabel = t('agent.diff.all_session_changes')
  const partialLabel = t('agent.diff.partial')
  const summaryDetail = partial
    ? hasTotals
      ? `${partialLabel} · ${t('agent.diff.summary', { count: files.length, additions, deletions })}`
      : `${t('agent.diff.turn_bar.files_changed', { count: files.length })} · ${partialLabel}`
    : t('agent.diff.summary', { count: files.length, additions, deletions })
  const label = `${title} ${scopeLabel} · ${summaryDetail}`

  const breakdownRows = (Object.entries(counts) as Array<[BreakdownGroup, GroupTotals]>).filter(
    ([group, stats]) => group === 'total' || stats.count > 0
  )

  const hint = (
    <div className="flex w-44 flex-col gap-1">
      {breakdownRows.map(([group, stats]) => {
        const rowHasTotals = stats.additions > 0 || stats.deletions > 0
        return (
          <div key={group} className="flex items-center gap-2 text-xs tabular-nums">
            <span className={group === 'total' ? 'flex-1 font-semibold' : 'flex-1 font-normal'}>
              {t(BREAKDOWN_LABEL_KEY[group])}
            </span>
            {stats.partial && !rowHasTotals ? (
              <span className="text-muted-foreground">{partialLabel}</span>
            ) : (
              <>
                <span className="text-success">+{stats.additions}</span>
                <span className="text-destructive">−{stats.deletions}</span>
              </>
            )}
          </div>
        )
      })}
      {partial && hasTotals ? <div className="pt-0.5 text-[11px] text-muted-foreground">{partialLabel}</div> : null}
    </div>
  )

  const button = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid="agent-session-changes-summary"
      aria-label={label}
      disabled={!onOpenChanges}
      onClick={onOpenChanges}
      className={cn(
        itemVariants({ size: 'compact' }),
        'h-auto w-full min-w-0 justify-start px-2 text-left font-normal hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover'
      )}>
      <ItemMedia variant="icon-compact">
        <FileDiff className="lucide-custom text-muted-foreground" />
      </ItemMedia>
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
        <span className="min-w-0 shrink truncate text-[13px] leading-5 font-normal text-foreground">{title}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{scopeLabel}</span>
      </span>
      {partial && !hasTotals ? (
        <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">{partialLabel}</span>
      ) : (
        <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
          {partial ? <span className="max-w-20 truncate text-[11px] text-muted-foreground">{partialLabel}</span> : null}
          <span className="text-success">+{additions}</span>
          <span className="text-destructive">−{deletions}</span>
        </span>
      )}
    </Button>
  )

  return (
    <div className="min-w-0 px-1 py-1">
      {onOpenChanges ? (
        <Tooltip asChild content={hint}>
          {button}
        </Tooltip>
      ) : (
        button
      )}
    </div>
  )
}
