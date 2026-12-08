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
  Terminal,
  Trash2
} from 'lucide-react'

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
import { useInlineConfirm } from './GitHubPrHeaderControls'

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
  readonly onSetAutoMerge: (enabled: boolean) => void
  readonly onRevert: () => void
  readonly onDeleteBranch: () => void
  readonly onOpenExternal: () => void
  readonly onCopyText: (value: string) => void
  readonly t: TranslateFn
}

const MERGE_METHOD_LABELS: Record<PrMergeMethod, string> = {
  merge: 'pr.merge.merge',
  squash: 'pr.merge.squash',
  rebase: 'pr.merge.rebase'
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
  onSetAutoMerge,
  onRevert,
  onDeleteBranch,
  onOpenExternal,
  onCopyText,
  t
}: GitHubPrActionsMenuProps) {
  const confirm = useInlineConfirm<'close' | 'auto-merge' | 'revert' | 'delete-branch'>(
    `${detail.nameWithOwner}#${detail.number}:${detail.state}`
  )

  const showsAutoMergeToggle =
    detail.state === 'OPEN' &&
    ((detail.autoMerge !== null && detail.viewerCanDisableAutoMerge) ||
      (detail.autoMerge === null && detail.viewerCanEnableAutoMerge))

  const showsDeleteBranch =
    detail.state !== 'OPEN' && detail.headRefExists && !detail.isCrossRepository && detail.viewerCanWrite

  const allowedMethods =
    detail.allowedMergeMethods?.length > 0 ? detail.allowedMergeMethods : (['merge', 'squash', 'rebase'] as const)

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) confirm.disarm()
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

      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem disabled={refreshing} onSelect={onRefresh} className="gap-2 text-xs">
          <RefreshCw className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'} />
          <span>{t('common.refresh')}</span>
        </DropdownMenuItem>

        <DropdownMenuSeparator />

        {detail.state === 'OPEN' && (
          <>
            <DropdownMenuItem
              disabled={submitting || !detail.viewerCanUpdate}
              onSelect={() => onSetDraft(!detail.isDraft)}
              className="gap-2 text-xs">
              {detail.isDraft ? (
                <GitPullRequest className="size-3.5 text-success" />
              ) : (
                <GitPullRequestDraft className="size-3.5 text-muted-foreground" />
              )}
              <span>{detail.isDraft ? t('pr.actions.mark_ready') : t('pr.actions.convert_to_draft')}</span>
            </DropdownMenuItem>

            {showsAutoMergeToggle && (
              <DropdownMenuItem
                disabled={submitting}
                onSelect={(e) => {
                  if (detail.autoMerge) {
                    onSetAutoMerge(false)
                    return
                  }
                  if (!confirm.trigger('auto-merge')) {
                    e.preventDefault()
                    return
                  }
                  onSetAutoMerge(true)
                }}
                className="gap-2 text-xs">
                <GitMerge className="size-3.5 text-info" />
                <span>
                  {detail.autoMerge
                    ? t('pr.actions.disable_auto_merge')
                    : confirm.isArmed('auto-merge')
                      ? t('pr.primary.auto_merge_confirm')
                      : t('pr.primary.enable_auto_merge')}
                </span>
              </DropdownMenuItem>
            )}

            <DropdownMenuSeparator />

            <DropdownMenuRadioGroup
              value={mergeMethod}
              onValueChange={(next) => onMergeMethodChange(next as PrMergeMethod)}>
              {allowedMethods.map((method) => (
                <DropdownMenuRadioItem key={method} value={method} disabled={submitting} className="gap-2 text-xs">
                  <GitMerge className="size-3.5 text-muted-foreground" />
                  <span>{t(MERGE_METHOD_LABELS[method])}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>

            <DropdownMenuCheckboxItem
              checked={detail.isCrossRepository ? false : deleteBranchOnMerge}
              disabled={submitting || detail.isCrossRepository}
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
                if (!confirm.trigger('close')) {
                  e.preventDefault()
                  return
                }
                onSetState('CLOSED')
              }}
              className="gap-2 text-xs text-destructive focus:text-destructive">
              <GitPullRequestClosed className="size-3.5" />
              <span>{confirm.isArmed('close') ? t('pr.actions.confirm_close') : t('pr.actions.close')}</span>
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

        {detail.state === 'MERGED' && detail.viewerCanWrite && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={submitting}
              onSelect={(e) => {
                if (!confirm.trigger('revert')) {
                  e.preventDefault()
                  return
                }
                onRevert()
              }}
              className="gap-2 text-xs">
              <RotateCcw className="size-3.5 text-muted-foreground" />
              <span>{confirm.isArmed('revert') ? t('pr.actions.confirm_revert') : t('pr.actions.revert')}</span>
            </DropdownMenuItem>
          </>
        )}

        {showsDeleteBranch && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={submitting}
              onSelect={(e) => {
                if (!confirm.trigger('delete-branch')) {
                  e.preventDefault()
                  return
                }
                onDeleteBranch()
              }}
              className="gap-2 text-xs text-destructive focus:text-destructive">
              <Trash2 className="size-3.5" />
              <div className="flex min-w-0 flex-col">
                <span>
                  {confirm.isArmed('delete-branch')
                    ? t('pr.actions.confirm_delete_branch')
                    : t('pr.actions.delete_branch')}
                </span>
                <span className="truncate font-mono text-[11px] opacity-75">{detail.headRefName}</span>
              </div>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
