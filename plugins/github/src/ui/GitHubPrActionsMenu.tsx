import {
  ArrowUpRight,
  Copy,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Link2,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Terminal
} from 'lucide-react'
import { useEffect, useState } from 'react'

import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cherrystudio/ui'

import type { AccountPullRequestDetail, PrMergeMethod } from '../server/rpcContract'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export interface GitHubPrActionsMenuProps {
  readonly detail: AccountPullRequestDetail
  readonly refreshing: boolean
  readonly submitting: boolean
  readonly mergeMethod: PrMergeMethod
  readonly deleteBranchOnMerge: boolean
  readonly onMergeMethodChange: (method: PrMergeMethod) => void
  readonly onDeleteBranchChange: (value: boolean) => void
  readonly onRefresh: () => void
  readonly onSetDraft: (draft: boolean) => void
  readonly onSetState: (state: 'OPEN' | 'CLOSED') => void
  readonly onOpenExternal: () => void
  readonly onCopyText: (value: string) => void
  readonly t: TranslateFn
}

export function GitHubPrActionsMenu({
  detail,
  refreshing,
  submitting,
  mergeMethod,
  deleteBranchOnMerge,
  onMergeMethodChange,
  onDeleteBranchChange,
  onRefresh,
  onSetDraft,
  onSetState,
  onOpenExternal,
  onCopyText,
  t
}: GitHubPrActionsMenuProps) {
  const [armedClose, setArmedClose] = useState(false)

  useEffect(() => {
    setArmedClose(false)
  }, [detail.nameWithOwner, detail.number, detail.state])

  useEffect(() => {
    if (!armedClose) return
    const timer = window.setTimeout(() => setArmedClose(false), 4000)
    return () => window.clearTimeout(timer)
  }, [armedClose])

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) setArmedClose(false)
      }}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={t('pr.actions.more')}
          title={t('pr.actions.more')}>
          {refreshing ? <RefreshCw className="size-3.5 animate-spin" /> : <MoreHorizontal className="size-4" />}
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem disabled={refreshing} onSelect={onRefresh} className="gap-2 text-xs">
          <RefreshCw className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'} />
          <span>{t('common.refresh')}</span>
        </DropdownMenuItem>

        <DropdownMenuSeparator />

        {detail.state === 'OPEN' && (
          <>
            <DropdownMenuItem
              disabled={submitting}
              onSelect={() => onSetDraft(!detail.isDraft)}
              className="gap-2 text-xs">
              {detail.isDraft ? (
                <GitPullRequest className="size-3.5 text-success" />
              ) : (
                <GitPullRequestDraft className="size-3.5 text-muted-foreground" />
              )}
              <span>{detail.isDraft ? t('pr.actions.mark_ready') : t('pr.actions.convert_to_draft')}</span>
            </DropdownMenuItem>

            <DropdownMenuSeparator />

            <DropdownMenuRadioGroup
              value={mergeMethod}
              onValueChange={(next) => onMergeMethodChange(next as PrMergeMethod)}>
              <DropdownMenuRadioItem value="merge" disabled={submitting} className="gap-2 text-xs">
                <GitMerge className="size-3.5 text-muted-foreground" />
                <span>{t('pr.merge.merge')}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="squash" disabled={submitting} className="gap-2 text-xs">
                <GitMerge className="size-3.5 text-muted-foreground" />
                <span>{t('pr.merge.squash')}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="rebase" disabled={submitting} className="gap-2 text-xs">
                <GitMerge className="size-3.5 text-muted-foreground" />
                <span>{t('pr.merge.rebase')}</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>

            <DropdownMenuCheckboxItem
              checked={deleteBranchOnMerge}
              disabled={submitting}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={(checked) => onDeleteBranchChange(Boolean(checked))}
              className="text-xs">
              {t('pr.merge.delete_branch')}
            </DropdownMenuCheckboxItem>

            <DropdownMenuSeparator />
          </>
        )}

        <DropdownMenuItem onSelect={onOpenExternal} className="gap-2 text-xs">
          <ArrowUpRight className="size-3.5 text-muted-foreground" />
          <span>{t('pr.open_in_browser')}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onCopyText(detail.url)} className="gap-2 text-xs">
          <Link2 className="size-3.5 text-muted-foreground" />
          <span>{t('inbox.copy_pr_url')}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onCopyText(`#${detail.number}`)} className="gap-2 text-xs">
          <Copy className="size-3.5 text-muted-foreground" />
          <span>{t('pr.actions.copy_number')}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onCopyText(`gh pr checkout ${detail.number}`)} className="gap-2 text-xs">
          <Terminal className="size-3.5 text-muted-foreground" />
          <span>{t('inbox.copy_checkout_cmd')}</span>
        </DropdownMenuItem>

        {detail.state === 'OPEN' && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={submitting}
              onSelect={(e) => {
                if (!armedClose) {
                  e.preventDefault()
                  setArmedClose(true)
                  return
                }
                setArmedClose(false)
                onSetState('CLOSED')
              }}
              className="gap-2 text-xs text-destructive focus:text-destructive">
              <GitPullRequestClosed className="size-3.5" />
              <span>{armedClose ? t('pr.actions.confirm_close') : t('pr.actions.close')}</span>
            </DropdownMenuItem>
          </>
        )}

        {detail.state === 'CLOSED' && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={submitting} onSelect={() => onSetState('OPEN')} className="gap-2 text-xs">
              <RotateCcw className="size-3.5 text-success" />
              <span>{t('pr.actions.reopen')}</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
