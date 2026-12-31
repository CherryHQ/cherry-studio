import { Loader2 } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'

import type { VersionControlContract, VcsCommitReview } from '@cherrystudio/plugin-sdk'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Textarea
} from '@cherrystudio/ui'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@renderer/hooks/plugins/pluginScope'

import { vcsActionErrorMessage } from './vcsActionErrorMessage'

export function useCommitDialog({ sessionId, workspaceId, workspacePath, environment }: AgentSessionScope) {
  const rpc = usePluginRpcClient<VersionControlContract>()
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const [review, setReview] = useState<VcsCommitReview>()
  const [message, setMessage] = useState('')
  const [generating, setGenerating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const draft = useRef<AbortController | undefined>(undefined)
  const submitting = useRef(false)

  function dismiss() {
    draft.current?.abort()
    draft.current = undefined
    setReview(undefined)
    setError(undefined)
    setGenerating(false)
    setMessage('')
  }

  useLayoutEffect(() => {
    submitting.current = false
    setBusy(false)
    dismiss()
    return () => {
      draft.current?.abort()
      draft.current = undefined
    }
  }, [sessionId, workspaceId, workspacePath, environment?.id])

  async function openDialog(request: VcsCommitReview) {
    if (!workspacePath || draft.current) return
    const controller = new AbortController()
    draft.current = controller
    setReview(request)
    setGenerating(true)
    const { signal } = controller
    try {
      const text = await rpc.changes.suggest({ workspacePath, revision: request.revision }, { signal })
      if (!signal.aborted) {
        if (text.trim()) setMessage(text)
        else setError(t('changes.commit.manual'))
      }
    } catch {
      if (!signal.aborted) setError(t('changes.commit.manual'))
    } finally {
      if (!signal.aborted) setGenerating(false)
    }
  }

  async function submit() {
    const current = draft.current
    if (!current || !workspacePath || !review || !message.trim() || submitting.current) return
    current.abort()
    submitting.current = true
    setBusy(true)
    setError(undefined)
    const { actionId, target, revision } = review
    try {
      const result = await rpc.changes.execute({ workspacePath, actionId, target, revision, message: message.trim() })
      if (draft.current === current) dismiss()
      if (result.kind === 'partial') {
        windowApi?.notify({
          level: 'error',
          title: t('changes.commit.success', { sha: result.revision.slice(0, 7) }),
          description: t('changes.quick.push') + ' · ' + vcsActionErrorMessage(result, t)
        })
      } else {
        windowApi?.notify({ level: 'success', title: t(result.labelKey, result.values) })
      }
    } catch (err) {
      if (draft.current === current) setError(vcsActionErrorMessage(err, t))
    } finally {
      if (!draft.current || draft.current === current) {
        submitting.current = false
        setBusy(false)
      }
    }
  }

  const dialog = review && (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting.current) dismiss()
      }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(review.titleKey)}</DialogTitle>
          <DialogDescription>
            {t('changes.commit.review', { count: review.count, branch: review.target ?? 'HEAD' })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 py-1">
          <Label htmlFor="vcs-commit-message">{t('changes.commit.placeholder')}</Label>
          <Textarea.Input
            id="vcs-commit-message"
            rows={3}
            maxLength={16384}
            disabled={busy}
            aria-busy={generating}
            value={message}
            placeholder={t(generating ? 'changes.commit.generating' : 'changes.commit.placeholder')}
            onChange={(event) => {
              draft.current?.abort()
              setGenerating(false)
              setError(undefined)
              setMessage(event.target.value)
            }}
          />
          {error && (
            <p role="alert" data-testid="vcs-quick-dialog-error" className="text-xs text-error">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={dismiss}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            data-testid="vcs-quick-dialog-submit"
            disabled={busy || !message.trim()}
            onClick={() => void submit()}>
            {busy && <Loader2 className="size-3.5 animate-spin" />}
            {t(review.labelKey)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
  return { openDialog, dialog }
}
