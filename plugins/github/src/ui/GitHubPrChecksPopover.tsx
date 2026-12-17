import { CheckCircle2, ChevronDown, ChevronRight, Clock, ExternalLink, XCircle } from 'lucide-react'
import { useState } from 'react'

import { Button, Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'

import type { AccountPullRequestDetail, PullRequestCheck } from '../server/rpcContract'
import { CheckStateIcon } from './githubVisuals'
import { groupChecks } from './prReviewLogic'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

const STATE_LABEL_KEYS: Record<PullRequestCheck['normalizedState'], string> = {
  FAILURE: 'pr.checks.state.failure',
  CANCELLED: 'pr.checks.state.cancelled',
  PENDING: 'pr.checks.state.pending',
  SUCCESS: 'pr.checks.state.success',
  SKIPPED: 'pr.checks.state.skipped',
  NEUTRAL: 'pr.checks.state.neutral'
}

function CheckRow({
  check,
  onOpenUrl,
  t
}: {
  readonly check: PullRequestCheck
  readonly onOpenUrl: (url: string) => void
  readonly t: TranslateFn
}) {
  const url = check.detailsUrl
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
      <span className="shrink-0 text-muted-foreground">{t(STATE_LABEL_KEYS[check.normalizedState])}</span>
      {url && <ExternalLink className="size-3 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100" />}
    </button>
  )
}

/** Attention and running checks always show; finished ones fold behind "Show all". */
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
          <CheckRow key={check.id} check={check} onOpenUrl={onOpenUrl} t={t} />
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

function resolveCheckCounts(
  checks: readonly PullRequestCheck[],
  checksSummary?: AccountPullRequestDetail['checksSummary']
) {
  if (checksSummary) {
    return {
      failed: checksSummary.failed,
      pending: checksSummary.pending,
      passed: checksSummary.passed,
      total: checksSummary.total,
      hasFailure: checksSummary.failed > 0 || checksSummary.state === 'FAILURE',
      hasPending: checksSummary.pending > 0 || checksSummary.state === 'PENDING',
      truncated: Boolean(checksSummary.truncated) || checks.length < checksSummary.total
    }
  }
  const { attention, running, completed } = groupChecks(checks)
  const passed = completed.filter((c) => c.normalizedState === 'SUCCESS').length
  return {
    failed: attention.length,
    pending: running.length,
    passed,
    total: checks.length,
    hasFailure: attention.length > 0,
    hasPending: running.length > 0,
    truncated: false
  }
}

export function GitHubPrChecksPill({
  checks,
  checksSummary,
  onOpenUrl,
  t
}: {
  readonly checks: readonly PullRequestCheck[]
  readonly checksSummary?: AccountPullRequestDetail['checksSummary']
  readonly onOpenUrl: (url: string) => void
  readonly t: TranslateFn
}) {
  const counts = resolveCheckCounts(checks, checksSummary)
  if (counts.total === 0 && checks.length === 0) return null
  const allPassed = !counts.hasFailure && !counts.hasPending
  const pillCls = counts.hasFailure
    ? 'border-error-border bg-error-subtle text-error-subtle-foreground'
    : counts.hasPending
      ? 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
      : 'border-success-border bg-success-subtle text-success-subtle-foreground'
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="github-pr-checks-pill"
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-85 ${pillCls}`}>
          {counts.hasFailure ? (
            <XCircle className="size-3.5" />
          ) : allPassed ? (
            <CheckCircle2 className="size-3.5" />
          ) : (
            <Clock className="size-3.5" />
          )}
          <span>{t('inbox.checks_passed_summary', { passed: counts.passed, total: counts.total })}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-2">
        <div className="px-2 pt-1 pb-2">
          <div className="text-xs font-medium text-foreground">{t('pr.tabs.checks')}</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            {t('pr.checks.summary', { failed: counts.failed, pending: counts.pending, passed: counts.passed })}
          </div>
          {counts.truncated && (
            <div className="mt-1 text-[11px] text-warning">
              {t('pr.checks.truncated_hint', { loaded: checks.length, total: counts.total })}
            </div>
          )}
        </div>
        <div className="max-h-72 overflow-y-auto">
          <GroupedCheckList checks={checks} onOpenUrl={onOpenUrl} t={t} />
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Overview section; folded by default so the description leads the page. */
export function GitHubPrChecksSection({
  checks,
  checksSummary,
  onOpenUrl,
  t
}: {
  readonly checks: readonly PullRequestCheck[]
  readonly checksSummary?: AccountPullRequestDetail['checksSummary']
  readonly onOpenUrl: (url: string) => void
  readonly t: TranslateFn
}) {
  const [open, setOpen] = useState(false)
  const counts = resolveCheckCounts(checks, checksSummary)
  if (counts.total === 0 && checks.length === 0) return null
  return (
    <div className="rounded-lg border border-border bg-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs">
        {open ? (
          <ChevronDown className="size-3.5 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-3.5 text-muted-foreground" />
        )}
        <span className="font-medium text-foreground">
          {t('pr.tabs.checks')} ({counts.total})
        </span>
        <span className="ml-auto text-[11px] text-muted-foreground">
          {t('pr.checks.summary', { failed: counts.failed, pending: counts.pending, passed: counts.passed })}
        </span>
      </button>
      {open && (
        <div className="border-t border-border-subtle p-1.5">
          {counts.truncated && (
            <div className="px-2 pt-1 pb-1.5 text-[11px] text-warning">
              {t('pr.checks.truncated_hint', { loaded: checks.length, total: counts.total })}
            </div>
          )}
          <GroupedCheckList checks={checks} onOpenUrl={onOpenUrl} t={t} />
        </div>
      )}
    </div>
  )
}
