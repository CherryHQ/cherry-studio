import { AlertTriangle, Check, GitMerge, GitPullRequest, GitPullRequestClosed } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Badge, Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'

import type { AccountPullRequestDetail, PrMergeMethod } from '../server/rpcContract'
import { MERGED_TEXT_CLASS } from './githubVisuals'
import { resolvePrimaryAction } from './prReviewLogic'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

/** Two-step confirmation inside the same control; disarms after a few seconds or on reset. */
export function useInlineConfirm<T extends string>(resetKey: string) {
  const [armed, setArmed] = useState<T | null>(null)
  useEffect(() => setArmed(null), [resetKey])
  useEffect(() => {
    if (armed === null) return
    const timer = window.setTimeout(() => setArmed(null), 4000)
    return () => window.clearTimeout(timer)
  }, [armed])
  return {
    isArmed: (action: T) => armed === action,
    /** Returns true when the action should run now (second click). */
    trigger: (action: T): boolean => {
      if (armed === action) {
        setArmed(null)
        return true
      }
      setArmed(action)
      return false
    },
    disarm: () => setArmed(null)
  }
}

export function GitHubPrPrimaryAction({
  detail,
  mergeMethod,
  mergeMethodLabel,
  mergeBlockReason,
  mergeBypassAvailable,
  submitting,
  onReady,
  onMerge,
  onEnableAutoMerge,
  t
}: {
  readonly detail: AccountPullRequestDetail
  readonly mergeMethod: PrMergeMethod
  readonly mergeMethodLabel: string
  readonly mergeBlockReason: string | null
  readonly mergeBypassAvailable: boolean
  readonly submitting: boolean
  readonly onReady: () => void
  readonly onMerge: (method: PrMergeMethod, bypassBranchProtection?: boolean) => void
  readonly onEnableAutoMerge: (method: PrMergeMethod) => void
  readonly t: TranslateFn
}) {
  const confirm = useInlineConfirm<'merge' | 'auto-merge' | 'force-merge'>(
    `${detail.nameWithOwner}#${detail.number}:${detail.state}`
  )
  const action = resolvePrimaryAction(detail)

  if (action === 'merged' || action === 'closed') {
    return (
      <Badge
        variant="outline"
        className={`h-7 gap-1 px-2 text-xs ${action === 'merged' ? MERGED_TEXT_CLASS : 'text-error'}`}>
        {action === 'merged' ? <GitMerge className="size-3.5" /> : <GitPullRequestClosed className="size-3.5" />}
        {t(action === 'merged' ? 'pr.state.merged' : 'pr.state.closed')}
      </Badge>
    )
  }

  if (action === 'ready') {
    return (
      <Button
        type="button"
        size="sm"
        disabled={submitting || !detail.viewerCanUpdate}
        onClick={onReady}
        className="h-7 gap-1.5 text-xs">
        <GitPullRequest className="size-3.5" />
        <span>{t('pr.actions.mark_ready')}</span>
      </Button>
    )
  }

  if (action === 'auto-merge-armed') {
    return (
      <Tooltip content={t('pr.primary.auto_merge_armed_hint')}>
        <Badge
          variant="outline"
          className="h-7 gap-1 border-info-border bg-info-subtle px-2 text-xs text-info-subtle-foreground">
          <GitMerge className="size-3.5" />
          {t('pr.primary.auto_merge_armed')}
        </Badge>
      </Tooltip>
    )
  }

  if (action === 'conflicts') {
    return (
      <Tooltip content={t('pr.merge.blocked_conflicts')}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled
          className="h-7 gap-1.5 border-error-border text-xs text-error">
          <AlertTriangle className="size-3.5" />
          <span>{t('pr.primary.conflicts')}</span>
        </Button>
      </Tooltip>
    )
  }

  if (action === 'enable-auto-merge') {
    const armed = confirm.isArmed('auto-merge')
    return (
      <Tooltip content={t('pr.primary.auto_merge_armed_hint')}>
        <Button
          type="button"
          size="sm"
          disabled={submitting}
          onClick={() => confirm.trigger('auto-merge') && onEnableAutoMerge(mergeMethod)}
          className="h-7 gap-1.5 text-xs">
          {armed ? <Check className="size-3.5" /> : <GitMerge className="size-3.5" />}
          <span>{armed ? t('pr.primary.auto_merge_confirm') : t('pr.primary.enable_auto_merge')}</span>
        </Button>
      </Tooltip>
    )
  }

  if (mergeBlockReason && mergeBypassAvailable) {
    const armed = confirm.isArmed('force-merge')
    return (
      <Tooltip content={t('pr.merge.force_hint')}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={submitting}
          onClick={() => confirm.trigger('force-merge') && onMerge(mergeMethod, true)}
          className="h-7 gap-1.5 border-warning-border text-xs text-warning">
          <AlertTriangle className="size-3.5" />
          <span>{armed ? t('pr.merge.force_confirm_short') : t('pr.merge.force_button')}</span>
        </Button>
      </Tooltip>
    )
  }

  const armed = confirm.isArmed('merge')
  return (
    <Tooltip content={mergeBlockReason ?? mergeMethodLabel}>
      <Button
        type="button"
        size="sm"
        disabled={submitting || Boolean(mergeBlockReason)}
        onClick={() => confirm.trigger('merge') && onMerge(mergeMethod)}
        className="h-7 gap-1.5 text-xs">
        {armed ? <Check className="size-3.5" /> : <GitMerge className="size-3.5" />}
        <span>{armed ? t('pr.merge.confirm_short') : t('pr.merge.button')}</span>
      </Button>
    </Tooltip>
  )
}

/** Shown beside the base branch when GitHub reports the head can be brought up to date. */
export function GitHubPrUpdateBranch({
  baseRefName,
  submitting,
  onUpdate,
  t
}: {
  readonly baseRefName: string
  readonly submitting: boolean
  readonly onUpdate: (method: 'MERGE' | 'REBASE') => void
  readonly t: TranslateFn
}) {
  const [open, setOpen] = useState(false)
  const summary = t('pr.branch.behind', { base: baseRefName })
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={summary} asChild>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={summary}
            data-testid="github-pr-update-branch"
            className="size-5 shrink-0 text-warning hover:text-warning">
            <AlertTriangle className="size-3.5" />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent align="start" className="w-72 space-y-2 p-3">
        <p className="text-xs text-foreground">{summary}</p>
        <div className="flex flex-wrap gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={submitting}
            className="h-7 gap-1 text-xs"
            onClick={() => {
              setOpen(false)
              onUpdate('MERGE')
            }}>
            <GitMerge className="size-3" />
            {t('pr.branch.update_merge')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={submitting}
            className="h-7 gap-1 text-xs"
            onClick={() => {
              setOpen(false)
              onUpdate('REBASE')
            }}>
            <GitMerge className="size-3" />
            {t('pr.branch.update_rebase')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
