import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  XCircle
} from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'

import { Badge, Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'

import type { AccountPullRequestDetail, PullRequestCheck } from '../server/rpcContract'
import { CheckStateIcon } from './githubVisuals'
import {
  type ChecksSummary,
  formatCheckDuration,
  groupChecks,
  groupChecksByWorkflow,
  summarizeChecks
} from './prReviewLogic'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export type LoadCheckLogFn = (
  check: PullRequestCheck
) => Promise<{ readonly log: string; readonly truncated: boolean; readonly scope: 'job' | 'run' }>

interface CheckLogEntry {
  readonly loading: boolean
  readonly log?: string
  readonly truncated?: boolean
  readonly scope?: 'job' | 'run'
  readonly error?: string
}

type CheckFilterKey = 'all' | 'failed' | 'pending' | 'passed' | 'skipped'

const STATE_LABEL_KEYS: Record<PullRequestCheck['normalizedState'], string> = {
  FAILURE: 'pr.checks.state.failure',
  CANCELLED: 'pr.checks.state.cancelled',
  PENDING: 'pr.checks.state.pending',
  SUCCESS: 'pr.checks.state.success',
  SKIPPED: 'pr.checks.state.skipped',
  NEUTRAL: 'pr.checks.state.neutral'
}

function useCheckLogs(onLoadCheckLog?: LoadCheckLogFn) {
  const [expandedLogs, setExpandedLogs] = useState<Record<string, CheckLogEntry>>({})

  const toggleCheckLog = useCallback(
    async (check: PullRequestCheck) => {
      if (!onLoadCheckLog || !check.runId) return
      if (expandedLogs[check.id]) {
        setExpandedLogs((prev) => {
          const next = { ...prev }
          delete next[check.id]
          return next
        })
        return
      }
      setExpandedLogs((prev) => ({ ...prev, [check.id]: { loading: true } }))
      try {
        const res = await onLoadCheckLog(check)
        setExpandedLogs((prev) => ({
          ...prev,
          [check.id]: { loading: false, log: res.log, truncated: res.truncated, scope: res.scope }
        }))
      } catch (err) {
        setExpandedLogs((prev) => ({
          ...prev,
          [check.id]: { loading: false, error: err instanceof Error ? err.message : String(err) }
        }))
      }
    },
    [expandedLogs, onLoadCheckLog]
  )

  return { expandedLogs, toggleCheckLog }
}

function formatSummaryLine(counts: ChecksSummary, t: TranslateFn): string {
  return counts.skipped > 0
    ? t('pr.checks.summary_with_skipped', {
        failed: counts.failed,
        pending: counts.pending,
        passed: counts.passed,
        skipped: counts.skipped
      })
    : t('pr.checks.summary', {
        failed: counts.failed,
        pending: counts.pending,
        passed: counts.passed
      })
}

function OverallStatusIcon({ counts, size = 'sm' }: { readonly counts: ChecksSummary; readonly size?: 'sm' | 'md' }) {
  const cls = size === 'md' ? 'size-4 shrink-0' : 'size-3.5 shrink-0'
  if (counts.failed > 0) return <XCircle className={`${cls} text-error`} />
  if (counts.pending > 0) return <Loader2 className={`${cls} animate-spin text-warning`} />
  return <CheckCircle2 className={`${cls} text-success`} />
}

function PopoverCheckRow({
  check,
  onOpenUrl,
  t
}: {
  readonly check: PullRequestCheck
  readonly onOpenUrl: (url: string) => void
  readonly t: TranslateFn
}) {
  const url = check.detailsUrl
  const duration = formatCheckDuration(check.startedAt, check.completedAt)
  return (
    <button
      type="button"
      disabled={!url}
      onClick={() => url && onOpenUrl(url)}
      className="group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors enabled:hover:bg-resource-list-row-hover disabled:cursor-default">
      <CheckStateIcon state={check.normalizedState} />
      <span className="min-w-0 flex-1 truncate text-foreground" title={check.workflowName ?? check.name}>
        {check.name}
      </span>
      {duration && (
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{duration}</span>
      )}
      <span className="shrink-0 text-muted-foreground">{t(STATE_LABEL_KEYS[check.normalizedState])}</span>
      {url && <ExternalLink className="size-3 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100" />}
    </button>
  )
}

function CheckDetailRow({
  check,
  showWorkflow,
  logEntry,
  onToggleLog,
  onOpenUrl,
  onCopyText,
  t
}: {
  readonly check: PullRequestCheck
  readonly showWorkflow: boolean
  readonly logEntry?: CheckLogEntry
  readonly onToggleLog?: (check: PullRequestCheck) => void
  readonly onOpenUrl: (url: string) => void
  readonly onCopyText?: (text: string) => void
  readonly t: TranslateFn
}) {
  const [copiedLog, setCopiedLog] = useState(false)
  const duration = formatCheckDuration(check.startedAt, check.completedAt)
  const canViewLog = Boolean(onToggleLog && check.runId)

  const handleCopyLog = (text: string) => {
    if (!onCopyText) return
    onCopyText(text)
    setCopiedLog(true)
    setTimeout(() => setCopiedLog(false), 1500)
  }

  return (
    <div className="rounded-lg px-2.5 py-2 transition-colors hover:bg-resource-list-row-hover">
      <div className="flex items-center gap-2 text-xs">
        <CheckStateIcon state={check.normalizedState} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-foreground" title={check.name}>
              {check.name}
            </span>
            {showWorkflow && check.workflowName && (
              <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground">
                {check.workflowName}
              </Badge>
            )}
          </div>
          {check.description && (
            <div className="mt-0.5 truncate text-[11px] text-muted-foreground" title={check.description}>
              {check.description}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {duration && <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{duration}</span>}
          <span className="text-[11px] text-muted-foreground">{t(STATE_LABEL_KEYS[check.normalizedState])}</span>
          {canViewLog && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              aria-expanded={Boolean(logEntry)}
              onClick={() => onToggleLog?.(check)}>
              <ChevronRight className={`size-3 transition-transform duration-150 ${logEntry ? 'rotate-90' : ''}`} />
              <span>{t('pr.checks.view_log')}</span>
            </Button>
          )}
          {check.detailsUrl && (
            <Tooltip content={t('pr.open_in_browser')} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('pr.open_in_browser')}
                className="size-6 text-muted-foreground hover:text-foreground"
                onClick={() => onOpenUrl(check.detailsUrl!)}>
                <ExternalLink className="size-3" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      {logEntry && (
        <div className="mt-2 rounded-md border border-border-subtle bg-muted p-2.5 font-mono text-[11px] text-foreground">
          {logEntry.loading ? (
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              <span>{t('common.loading')}</span>
            </div>
          ) : logEntry.error ? (
            <p className="text-error">{logEntry.error}</p>
          ) : (
            <>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-[10px] text-muted-foreground">
                  {logEntry.scope === 'run' ? t('pr.checks.run_log_fallback') : check.name}
                </span>
                {logEntry.log && onCopyText && (
                  <button
                    type="button"
                    onClick={() => handleCopyLog(logEntry.log ?? '')}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground">
                    {copiedLog ? <Check className="size-2.5 text-success" /> : <Copy className="size-2.5" />}
                    <span>{t('pr.checks.copy_log')}</span>
                  </button>
                )}
              </div>
              <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all leading-relaxed">
                {logEntry.log || t('pr.checks.empty_log')}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** Attention and running checks always show in the popover; finished ones fold behind "Show all". */
function GroupedCheckList({
  checks,
  onOpenUrl,
  t
}: {
  readonly checks: readonly PullRequestCheck[]
  readonly onOpenUrl: (url: string) => void
  readonly t: TranslateFn
}) {
  const [showAll, setShowAll] = useState(false)
  const { attention, running, completed } = groupChecks(checks)
  const canCollapse = attention.length + running.length > 0 && completed.length > 0
  const visible = [...attention, ...running, ...(showAll || !canCollapse ? completed : [])]
  return (
    <div className="space-y-1">
      <div className="space-y-0.5">
        {visible.map((check) => (
          <PopoverCheckRow key={check.id} check={check} onOpenUrl={onOpenUrl} t={t} />
        ))}
      </div>
      {canCollapse && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 w-full text-[11px] text-muted-foreground"
          aria-expanded={showAll}
          onClick={() => setShowAll((v) => !v)}>
          {showAll ? t('pr.checks.show_less') : t('pr.checks.show_all', { count: completed.length })}
        </Button>
      )}
    </div>
  )
}

export function GitHubPrChecksPill({
  checks,
  checksSummary,
  onOpenUrl,
  onOpenChecksTab,
  t
}: {
  readonly checks: readonly PullRequestCheck[]
  readonly checksSummary?: AccountPullRequestDetail['checksSummary']
  readonly onOpenUrl: (url: string) => void
  readonly onOpenChecksTab?: () => void
  readonly t: TranslateFn
}) {
  const [open, setOpen] = useState(false)
  if (checks.length === 0 && !checksSummary?.total) return null
  const counts = summarizeChecks(checks, checksSummary)
  const pillCls =
    counts.failed > 0
      ? 'border-error-border bg-error-subtle text-error-subtle-foreground'
      : counts.pending > 0
        ? 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
        : 'border-success-border bg-success-subtle text-success-subtle-foreground'
  const pillLabel =
    counts.failed > 0
      ? t('pr.checks.pill_failed', { failed: counts.failed, passed: counts.passed })
      : counts.pending > 0
        ? t('pr.checks.pill_pending', { pending: counts.pending, passed: counts.passed })
        : t('pr.checks.all_passed', { count: counts.passed || counts.total })

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="github-pr-checks-pill"
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-85 ${pillCls}`}>
          {counts.failed > 0 ? (
            <XCircle className="size-3.5" />
          ) : counts.pending > 0 ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <CheckCircle2 className="size-3.5" />
          )}
          <span>{pillLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-2">
        <div className="px-2 pt-1 pb-2">
          <div className="text-xs font-medium text-foreground">{t('pr.tabs.checks')}</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">{formatSummaryLine(counts, t)}</div>
        </div>
        <div className="max-h-72 overflow-y-auto">
          {counts.total > checks.length && (
            <div className="px-2 py-1 text-xs text-warning">
              {t('pr.checks.truncated_hint', { loaded: checks.length, total: counts.total })}
            </div>
          )}
          <GroupedCheckList checks={checks} onOpenUrl={onOpenUrl} t={t} />
        </div>
        {onOpenChecksTab && (
          <div className="mt-1.5 border-t border-border-subtle pt-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 w-full text-xs text-muted-foreground hover:text-foreground"
              onClick={() => {
                setOpen(false)
                onOpenChecksTab()
              }}>
              {t('pr.checks.view_all', { count: counts.total })}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

/**
 * Overview CI status card placed above the PR description.
 * Expands failing and running checks by default; collapses to a single compact row when green.
 */
export function GitHubPrChecksSection({
  checks,
  checksSummary,
  onOpenUrl,
  onOpenChecksTab,
  onLoadCheckLog,
  onCopyText,
  t
}: {
  readonly checks: readonly PullRequestCheck[]
  readonly checksSummary?: AccountPullRequestDetail['checksSummary']
  readonly onOpenUrl: (url: string) => void
  readonly onOpenChecksTab?: () => void
  readonly onLoadCheckLog?: LoadCheckLogFn
  readonly onCopyText?: (text: string) => void
  readonly t: TranslateFn
}) {
  const { expandedLogs, toggleCheckLog } = useCheckLogs(onLoadCheckLog)
  if (checks.length === 0 && !checksSummary?.total) return null

  const counts = summarizeChecks(checks, checksSummary)
  const grouped = groupChecks(checks)
  const summaryLine = formatSummaryLine(counts, t)
  const attentionAndRunning = [...grouped.attention, ...grouped.running]
  const visibleItems = attentionAndRunning.slice(0, 6)
  const hasMoreAttention = attentionAndRunning.length > 6

  if (counts.failed === 0 && counts.pending === 0) {
    return (
      <section
        data-testid="github-pr-checks-section"
        aria-label={t('pr.checks.section_title')}
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3.5 py-2.5 shadow-2xs">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <OverallStatusIcon counts={counts} />
          <span className="font-medium text-foreground">{t('pr.checks.section_title')}</span>
          <span className="truncate text-muted-foreground">{summaryLine}</span>
        </div>
        {onOpenChecksTab && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={onOpenChecksTab}>
            {t('pr.checks.view_all', { count: counts.total })}
          </Button>
        )}
      </section>
    )
  }

  const cardBorderCls = counts.failed > 0 ? 'border-error-border' : 'border-warning-border'
  return (
    <section
      data-testid="github-pr-checks-section"
      aria-label={t('pr.checks.section_title')}
      className={`rounded-xl border bg-card shadow-2xs ${cardBorderCls}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <OverallStatusIcon counts={counts} />
          <span className="font-medium text-foreground">{t('pr.checks.section_title')}</span>
          <span className="truncate text-muted-foreground">{summaryLine}</span>
        </div>
        {onOpenChecksTab && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={onOpenChecksTab}>
            {t('pr.checks.view_all', { count: counts.total })}
          </Button>
        )}
      </div>

      <div className="space-y-0.5 border-t border-border-subtle p-1.5">
        {visibleItems.map((check) => (
          <CheckDetailRow
            key={check.id}
            check={check}
            showWorkflow={true}
            logEntry={expandedLogs[check.id]}
            onToggleLog={onLoadCheckLog ? (item) => void toggleCheckLog(item) : undefined}
            onOpenUrl={onOpenUrl}
            onCopyText={onCopyText}
            t={t}
          />
        ))}
        {hasMoreAttention && onOpenChecksTab && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 w-full text-[11px] text-muted-foreground hover:text-foreground"
            onClick={onOpenChecksTab}>
            {t('pr.checks.view_all', { count: counts.total })}
          </Button>
        )}
      </div>
    </section>
  )
}

function matchesCheckFilter(check: PullRequestCheck, filter: CheckFilterKey): boolean {
  if (filter === 'all') return true
  if (filter === 'failed') return check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED'
  if (filter === 'pending') return check.normalizedState === 'PENDING'
  if (filter === 'passed') return check.normalizedState === 'SUCCESS'
  return check.normalizedState === 'SKIPPED' || check.normalizedState === 'NEUTRAL'
}

/** Full Checks tab view grouped by workflow with status filtering and inline failure log expansion. */
export function GitHubPrChecksTab({
  checks,
  checksSummary,
  refreshing = false,
  onRefresh,
  onOpenUrl,
  onLoadCheckLog,
  onCopyText,
  t
}: {
  readonly checks: readonly PullRequestCheck[]
  readonly checksSummary?: AccountPullRequestDetail['checksSummary']
  readonly refreshing?: boolean
  readonly onRefresh?: () => void
  readonly onOpenUrl: (url: string) => void
  readonly onLoadCheckLog?: LoadCheckLogFn
  readonly onCopyText?: (text: string) => void
  readonly t: TranslateFn
}) {
  const [filter, setFilter] = useState<CheckFilterKey>('all')
  const [showSkippedWorkflows, setShowSkippedWorkflows] = useState(false)
  const { expandedLogs, toggleCheckLog } = useCheckLogs(onLoadCheckLog)

  const counts = useMemo(() => summarizeChecks(checks, checksSummary), [checks, checksSummary])
  const filteredChecks = useMemo(() => checks.filter((c) => matchesCheckFilter(c, filter)), [checks, filter])
  const groups = useMemo(() => groupChecksByWorkflow(filteredChecks), [filteredChecks])

  if (checks.length === 0) {
    return (
      <div
        data-testid="github-pr-checks-tab"
        className="flex items-center justify-between gap-3 rounded-xl border border-border-subtle bg-card p-4 text-xs text-muted-foreground">
        <span>{t('pr.checks.empty')}</span>
        {onRefresh && (
          <Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={onRefresh} className="h-7">
            <RefreshCw className={`size-3 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{t('common.refresh')}</span>
          </Button>
        )}
      </div>
    )
  }

  const filterChips: ReadonlyArray<{ readonly key: CheckFilterKey; readonly label: string; readonly count: number }> = [
    { key: 'all', label: t('pr.checks.filter.all'), count: counts.total },
    { key: 'failed', label: t('pr.checks.filter.failed'), count: counts.failed },
    { key: 'pending', label: t('pr.checks.filter.pending'), count: counts.pending },
    { key: 'passed', label: t('pr.checks.filter.passed'), count: counts.passed },
    { key: 'skipped', label: t('pr.checks.filter.skipped'), count: counts.skipped }
  ]

  const primaryGroups = filter === 'all' ? groups.filter((g) => !g.skippedOnly) : groups
  const skippedGroups = filter === 'all' ? groups.filter((g) => g.skippedOnly) : []
  const skippedGroupCheckCount = skippedGroups.reduce((sum, g) => sum + g.checks.length, 0)

  return (
    <div data-testid="github-pr-checks-tab" className="space-y-4">
      <div className="rounded-xl border border-border-subtle bg-card p-3.5 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <OverallStatusIcon counts={counts} size="md" />
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">{t('pr.checks.section_title')}</div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">{formatSummaryLine(counts, t)}</div>
            </div>
          </div>
          {onRefresh && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={onRefresh}
              className="h-7 gap-1 px-2.5 text-xs">
              <RefreshCw className={`size-3 ${refreshing ? 'animate-spin' : ''}`} />
              <span>{t('common.refresh')}</span>
            </Button>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {filterChips
            .filter((chip) => chip.key === 'all' || chip.count > 0 || filter === chip.key)
            .map((chip) => {
              const active = filter === chip.key
              return (
                <button
                  key={chip.key}
                  type="button"
                  onClick={() => setFilter(chip.key)}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}>
                  <span>{chip.label}</span>
                  <span className="font-mono text-[10px] tabular-nums opacity-80">{chip.count}</span>
                </button>
              )
            })}
        </div>
      </div>

      <div className="space-y-3">
        {primaryGroups.map((group) => (
          <section
            key={JSON.stringify(group.workflowName)}
            className="overflow-hidden rounded-xl border border-border-subtle bg-card shadow-2xs">
            <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-muted/40 px-3.5 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <OverallStatusIcon counts={group.summary} />
                <span className="truncate font-medium text-foreground">
                  {group.workflowName ?? t('pr.checks.other_workflow')}
                </span>
              </div>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {formatSummaryLine(group.summary, t)}
              </span>
            </div>
            <div className="space-y-0.5 p-1.5">
              {group.checks.map((check) => (
                <CheckDetailRow
                  key={check.id}
                  check={check}
                  showWorkflow={false}
                  logEntry={expandedLogs[check.id]}
                  onToggleLog={onLoadCheckLog ? (item) => void toggleCheckLog(item) : undefined}
                  onOpenUrl={onOpenUrl}
                  onCopyText={onCopyText}
                  t={t}
                />
              ))}
            </div>
          </section>
        ))}

        {skippedGroups.length > 0 && (
          <div className="space-y-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={showSkippedWorkflows}
              onClick={() => setShowSkippedWorkflows((v) => !v)}
              className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground">
              {showSkippedWorkflows ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <span>{t('pr.checks.show_skipped', { count: skippedGroupCheckCount })}</span>
            </Button>

            {showSkippedWorkflows &&
              skippedGroups.map((group) => (
                <section
                  key={JSON.stringify(group.workflowName)}
                  className="overflow-hidden rounded-xl border border-border-subtle bg-card shadow-2xs">
                  <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-muted/40 px-3.5 py-2 text-xs">
                    <span className="truncate font-medium text-muted-foreground">
                      {group.workflowName ?? t('pr.checks.other_workflow')}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {group.checks.length}
                    </span>
                  </div>
                  <div className="space-y-0.5 p-1.5">
                    {group.checks.map((check) => (
                      <CheckDetailRow
                        key={check.id}
                        check={check}
                        showWorkflow={false}
                        logEntry={expandedLogs[check.id]}
                        onToggleLog={onLoadCheckLog ? (item) => void toggleCheckLog(item) : undefined}
                        onOpenUrl={onOpenUrl}
                        onCopyText={onCopyText}
                        t={t}
                      />
                    ))}
                  </div>
                </section>
              ))}
          </div>
        )}
      </div>
    </div>
  )
}
