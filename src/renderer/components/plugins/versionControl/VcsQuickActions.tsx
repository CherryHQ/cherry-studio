import { ArrowDown, ArrowUp, GitBranch, Loader2 } from 'lucide-react'
import { useState } from 'react'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { VcsAction } from '@cherrystudio/protocol/domain/version-control'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'
import { usePluginTranslation } from '@renderer/hooks/plugins/pluginScope'

import { useVcsActions } from './useVcsActions'
import type { ChangeEvent } from './vcsChangesEvents'

type MessageAction = Extract<VcsAction, { kind: 'message' }>

export function VcsQuickActions({
  scope,
  changeEvent
}: {
  readonly scope: AgentSessionScope
  changeEvent?: ChangeEvent
}) {
  const { t } = usePluginTranslation()
  const { status, draftStatus, busy, error, run, message, setMessage, reset } = useVcsActions(
    scope.workspacePath,
    changeEvent
  )
  const [dialog, setDialog] = useState<MessageAction>()
  if (!scope.workspacePath || !status) return null
  const details = draftStatus ?? status
  const sync = status.actions.filter((item) => item.kind === 'sync')
  const submissions = status.actions.filter((item) => item.kind === 'message')
  if (!status.summary && !status.actions.length && !error && !dialog) return null
  const summary = status.summary ? t(status.summary, { count: status.dirtyCount }) : null
  async function submit() {
    if (dialog && (await run(dialog))) setDialog(undefined)
  }

  return (
    <>
      <div data-testid="vcs-quick-actions" className="w-full space-y-2">
        <div className="space-y-0.5">
          <div className="flex items-center justify-between gap-1.5">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
              <span title={status.label} className="truncate text-xs font-medium text-foreground">
                {status.label}
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {sync.map((action) => {
                const Icon = action.direction === 'up' ? ArrowUp : ArrowDown
                const label = t(action.labelKey)
                return (
                  <Tooltip key={action.id} content={label}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`vcs-quick-${action.id}-btn`}
                      aria-label={label}
                      disabled={busy || action.disabled}
                      onClick={() => void run(action)}
                      className="h-6 gap-0.5 px-1.5 text-[11px] font-medium tabular-nums">
                      <Icon className="size-3" />
                      <span>{action.count || label}</span>
                    </Button>
                  </Tooltip>
                )
              })}
            </div>
          </div>
          {summary && <div className="truncate text-[11px] text-muted-foreground">{summary}</div>}
        </div>

        {submissions.length > 0 && (
          <div className="flex items-center gap-1.5">
            {submissions.map((action) => (
              <Button
                key={action.id}
                type="button"
                variant={action.primary ? 'default' : 'outline'}
                size="sm"
                data-testid={`vcs-quick-${action.id}-btn`}
                disabled={busy || action.disabled}
                onClick={() => {
                  reset()
                  setMessage('')
                  setDialog(action)
                }}
                className="h-7.5 flex-1 text-xs font-medium">
                {t(action.labelKey)}
              </Button>
            ))}
          </div>
        )}

        {error && !dialog && (
          <p data-testid="vcs-quick-error" className="text-xs text-error">
            {error}
          </p>
        )}
      </div>

      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setDialog(undefined)
            reset()
          }
        }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{dialog && t(dialog.titleKey)}</DialogTitle>
            <DialogDescription>
              {t('changes.file_count', { count: details.dirtyCount })}
              {details.label ? ` · ${details.label}` : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5 py-1">
            <Label htmlFor="vcs-commit-message">{t('changes.commit.placeholder')}</Label>
            <Textarea.Input
              id="vcs-commit-message"
              rows={3}
              disabled={busy}
              value={message}
              placeholder={t('changes.commit.placeholder')}
              onChange={(e) => setMessage(e.target.value)}
            />
            {error && !!dialog && (
              <p data-testid="vcs-quick-dialog-error" className="text-xs text-error">
                {error}
              </p>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setDialog(undefined)
                reset()
              }}>
              {t('common.cancel')}
            </Button>
            <Button type="button" data-testid="vcs-quick-dialog-submit" disabled={busy} onClick={() => void submit()}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              <span>{dialog && t(dialog.labelKey)}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
