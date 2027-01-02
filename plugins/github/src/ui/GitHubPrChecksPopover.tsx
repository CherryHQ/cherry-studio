import {
  Check,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Sparkles,
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Badge, Button, Popover, PopoverContent, PopoverTrigger, Skeleton, Tooltip } from '@cherrystudio/ui'

import { type ChecksSummary, summarizeChecks } from '../review'
import type { AccountPullRequestDetail, PullRequestCheck } from '../server/rpcContract'
import { CheckStateIcon } from './githubVisuals'
import { CHECK_STATE_LABEL_KEYS, formatCheckDuration, groupChecksByWorkflow } from './prReviewLogic'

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
  if (counts.total === 0) return t('pr.checks.empty')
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

function OverallStatusIcon({ counts }: { readonly counts: ChecksSummary }) {
  if (counts.total === 0) return <CircleDashed className="size-3.5 shrink-0 text-muted-foreground" />
  if (counts.failed > 0 || counts.overallState === 'FAILURE')
    return <XCircle className="size-3.5 shrink-0 text-error" />
  if (counts.pending > 0 || counts.overallState === 'PENDING')
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
  return <CheckCircle2 className="size-3.5 shrink-0 text-success" />
}

function matchesCheckFilter(check: PullRequestCheck, filter: CheckFilterKey): boolean {
  if (filter === 'all') return true
  if (filter === 'failed') return check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED'
  if (filter === 'pending') return check.normalizedState === 'PENDING'
  if (filter === 'passed') return check.normalizedState === 'SUCCESS'
  return check.normalizedState === 'SKIPPED' || check.normalizedState === 'NEUTRAL'
}

function CheckDetailRow({
  check,
  logEntry,
  onToggleLog,
  onAutofixCheck,
  onOpenUrl,
  onCopyText,
  t
}: {
  readonly check: PullRequestCheck
  readonly logEntry?: CheckLogEntry
  readonly onToggleLog?: (check: PullRequestCheck) => void
  readonly onAutofixCheck?: (check: PullRequestCheck) => void
  readonly onOpenUrl: (url: string) => void
  readonly onCopyText?: (text: string) => void
  readonly t: TranslateFn
}) {
  const [copiedLog, setCopiedLog] = useState(false)
  const duration = formatCheckDuration(check.startedAt, check.completedAt)
  const failed = check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED'
  const canViewLog = Boolean(onToggleLog && check.runId)

  const handleCopyLog = (text: string) => {
    if (!onCopyText) return
    onCopyText(text)
    setCopiedLog(true)
    window.setTimeout(() => setCopiedLog(false), 1500)
  }

  return (
    <div className="rounded-md px-2 py-1.5 transition-colors hover:bg-resource-list-row-hover">
      <div className="flex items-center gap-2 text-xs">
        <CheckStateIcon state={check.normalizedState} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-foreground" title={check.name}>
              {check.name}
            </span>
            {check.workflowName && (
              <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px] font-normal text-muted-foreground">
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

        <div className="flex shrink-0 items-center gap-1">
          {duration && <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">{duration}</span>}
          {canViewLog && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-0.5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              aria-expanded={Boolean(logEntry)}
              onClick={() => onToggleLog?.(check)}>
              <ChevronRight className={`size-3 transition-transform duration-150 ${logEntry ? 'rotate-90' : ''}`} />
              <span>{t('pr.checks.view_log')}</span>
            </Button>
          )}
          {failed && onAutofixCheck && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 gap-1 px-1.5 text-[11px]"
              onClick={() => onAutofixCheck(check)}>
              <Sparkles className="size-3" />
              <span>{t('pr.checks.autofix')}</span>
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
        <div className="mt-1.5 rounded border border-border-subtle bg-muted p-2 font-mono text-[11px] text-foreground">
          {logEntry.loading ? (
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              <span>{t('common.loading')}</span>
            </div>
          ) : logEntry.error ? (
            <p className="text-error">{logEntry.error}</p>
          ) : (
            <>
              <div className="mb-1 flex items-center justify-between gap-2">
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
              <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all leading-relaxed">
                {logEntry.log || t('pr.checks.empty_log')}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Sole CI checks surface inside PR detail. Lives on the Status Decision Card row and reveals
 * detailed check runs, inline logs, and Agent Autofix inside a hover / click-to-pin popover.
 */
export function GitHubPrChecksHoverRow({
  checks,
  checksSummary,
  checksLoaded = true,
  checksLoading = false,
  checksError,
  prUrl,
  onEnsureChecksLoaded,
  onRefreshChecks,
  onLoadCheckLog,
  onAutofixCheck,
  onOpenUrl,
  onCopyText,
  t
}: {
  readonly checks: readonly PullRequestCheck[]
  readonly checksSummary?: AccountPullRequestDetail['checksSummary']
  readonly checksLoaded?: boolean
  readonly checksLoading?: boolean
  readonly checksError?: string | null
  readonly prUrl?: string
  readonly onEnsureChecksLoaded?: () => void
  readonly onRefreshChecks?: () => void
  readonly onLoadCheckLog?: LoadCheckLogFn
  readonly onAutofixCheck?: (check: PullRequestCheck) => void
  readonly onOpenUrl: (url: string) => void
  readonly onCopyText?: (text: string) => void
  readonly t: TranslateFn
}) {
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [filter, setFilter] = useState<CheckFilterKey>('all')
  const closeTimerRef = useRef<number | null>(null)
  const ensureRequestedRef = useRef(false)
  const { expandedLogs, toggleCheckLog } = useCheckLogs(onLoadCheckLog)

  const counts = useMemo(() => summarizeChecks(checks, checksSummary), [checks, checksSummary])
  const filteredChecks = useMemo(() => checks.filter((c) => matchesCheckFilter(c, filter)), [checks, filter])
  const groups = useMemo(() => groupChecksByWorkflow(filteredChecks), [filteredChecks])
  const orderedChecks = useMemo(() => groups.flatMap((g) => g.checks), [groups])

  const cancelClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  useEffect(() => cancelClose, [])

  useEffect(() => {
    if (!open || checksLoaded || checksError) {
      ensureRequestedRef.current = false
    }
  }, [open, checksLoaded, checksError])

  const triggerEnsureChecksLoaded = useCallback(() => {
    if (checksLoaded || checksLoading || ensureRequestedRef.current) return
    ensureRequestedRef.current = true
    onEnsureChecksLoaded?.()
  }, [checksLoaded, checksLoading, onEnsureChecksLoaded])

  const openPopover = useCallback(() => {
    cancelClose()
    setOpen(true)
    triggerEnsureChecksLoaded()
  }, [triggerEnsureChecksLoaded])

  const scheduleClose = () => {
    if (pinned) return
    cancelClose()
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false)
    }, 140)
  }

  const handleOpenChange = (next: boolean) => {
    cancelClose()
    setOpen(next)
    if (!next) setPinned(false)
    else triggerEnsureChecksLoaded()
  }

  const total = Math.max(counts.total, 0)
  const passedPct = total > 0 ? (counts.passed / total) * 100 : 0
  const pendingPct = total > 0 ? (counts.pending / total) * 100 : 0
  const failedPct = total > 0 ? (counts.failed / total) * 100 : 0

  const shortStatus =
    counts.total === 0
      ? t('pr.checks.empty')
      : counts.failed > 0
        ? t('pr.checks.pill_failed', { failed: counts.failed, passed: counts.passed })
        : counts.pending > 0
          ? t('pr.checks.pill_pending', { pending: counts.pending, passed: counts.passed })
          : counts.overallState === 'FAILURE'
            ? t('pr.checks.state.failure')
            : t('pr.checks.all_passed', { count: counts.passed || counts.total })

  const filterChips: ReadonlyArray<{ readonly key: CheckFilterKey; readonly label: string; readonly count: number }> = [
    { key: 'all', label: t('pr.checks.filter.all'), count: counts.total },
    { key: 'failed', label: t('pr.checks.filter.failed'), count: counts.failed },
    { key: 'pending', label: t('pr.checks.filter.pending'), count: counts.pending },
    { key: 'passed', label: t('pr.checks.filter.passed'), count: counts.passed },
    { key: 'skipped', label: t('pr.checks.filter.skipped'), count: counts.skipped }
  ]

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="github-pr-checks-hover-row"
          aria-expanded={open}
          onMouseEnter={openPopover}
          onMouseLeave={scheduleClose}
          onFocus={openPopover}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            cancelClose()
            if (open && pinned) {
              setPinned(false)
              setOpen(false)
            } else {
              setPinned(true)
              setOpen(true)
              triggerEnsureChecksLoaded()
            }
          }}
          className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-resource-list-row-hover">
          <div className="flex min-w-0 items-center gap-2">
            <OverallStatusIcon counts={counts} />
            <span className="shrink-0 font-medium text-foreground">{t('pr.checks.section_title')}</span>
            <span className="min-w-0 truncate text-muted-foreground">{shortStatus}</span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {total > 0 && (
              <div
                data-testid="github-pr-checks-progress"
                aria-hidden="true"
                className="flex h-1.5 w-20 overflow-hidden rounded-full bg-muted">
                {passedPct > 0 && <div className="bg-success" style={{ width: `${passedPct}%` }} />}
                {pendingPct > 0 && <div className="bg-warning" style={{ width: `${pendingPct}%` }} />}
                {failedPct > 0 && <div className="bg-error" style={{ width: `${failedPct}%` }} />}
              </div>
            )}
            <ChevronRight
              className={`size-3.5 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`}
            />
          </div>
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        sideOffset={6}
        data-testid="github-pr-checks-popover"
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}
        className="w-[min(28rem,calc(100vw-2rem))] p-2.5">
        <div className="flex items-start justify-between gap-2 px-1 pb-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <OverallStatusIcon counts={counts} />
              <span>{t('pr.checks.section_title')}</span>
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">{formatSummaryLine(counts, t)}</div>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {onRefreshChecks && (
              <Tooltip content={t('common.refresh')} asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('common.refresh')}
                  disabled={checksLoading}
                  className="size-6 text-muted-foreground"
                  onClick={onRefreshChecks}>
                  <RefreshCw className={`size-3 ${checksLoading ? 'animate-spin' : ''}`} />
                </Button>
              </Tooltip>
            )}
            {prUrl && (
              <Tooltip content={t('pr.open_in_browser')} asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('pr.open_in_browser')}
                  className="size-6 text-muted-foreground"
                  onClick={() => onOpenUrl(`${prUrl}/checks`)}>
                  <ExternalLink className="size-3" />
                </Button>
              </Tooltip>
            )}
          </div>
        </div>

        {counts.total > 0 && checks.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1 border-b border-border-subtle px-1 pb-2">
            {filterChips
              .filter((chip) => chip.key === 'all' || chip.count > 0 || filter === chip.key)
              .map((chip) => {
                const active = filter === chip.key
                return (
                  <button
                    key={chip.key}
                    type="button"
                    onClick={() => setFilter(chip.key)}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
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
        )}

        <div className="max-h-80 space-y-1 overflow-y-auto">
          {checksLoading && checks.length === 0 ? (
            <div className="space-y-1.5 px-1 py-1" role="status" aria-label={t('common.loading')}>
              <Skeleton className="h-7 w-full rounded" />
              <Skeleton className="h-7 w-full rounded" />
              <Skeleton className="h-7 w-4/5 rounded" />
            </div>
          ) : checksError && checks.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-1 py-2 text-xs text-muted-foreground">
              <span className="truncate text-error">{checksError}</span>
              {onRefreshChecks && (
                <Button type="button" variant="outline" size="sm" className="h-6 text-[11px]" onClick={onRefreshChecks}>
                  {t('common.retry')}
                </Button>
              )}
            </div>
          ) : (
            <>
              {(checksSummary?.truncated || counts.total > checks.length) && counts.total > 0 && (
                <div role="status" className="px-1.5 py-1 text-[11px] text-warning">
                  {counts.overallState !== 'NONE' && (
                    <div className="flex items-center gap-1 font-medium text-foreground">
                      <CheckStateIcon state={counts.overallState} />
                      <span>
                        {counts.failed > 0
                          ? t('details.pr.checks_failed', { count: counts.failed })
                          : t(CHECK_STATE_LABEL_KEYS[counts.overallState])}
                      </span>
                    </div>
                  )}
                  <div>{t('pr.checks.truncated_hint', { loaded: checks.length, total: counts.total })}</div>
                </div>
              )}
              {orderedChecks.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">{t('pr.checks.empty')}</p>
              ) : (
                orderedChecks.map((check) => (
                  <CheckDetailRow
                    key={check.id}
                    check={check}
                    logEntry={expandedLogs[check.id]}
                    onToggleLog={onLoadCheckLog ? (item) => void toggleCheckLog(item) : undefined}
                    onAutofixCheck={onAutofixCheck}
                    onOpenUrl={onOpenUrl}
                    onCopyText={onCopyText}
                    t={t}
                  />
                ))
              )}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
