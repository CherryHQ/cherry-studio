import { ArrowDown, ArrowUp, GitBranch, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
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

import type { VcsRpcContract, VcsStatusDto } from '../server/rpcContract'
import { subscribeVcsChangesUpdated } from './vcsChangesEvents'
import { notifyVcsChangesUpdated } from './vcsDiffSource'

type CommitMode = 'commit' | 'commit_push'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Git quick actions shown in the overview popover: branch sync state plus
 * commit, commit & push, push and pull. Clicking a changed-file link stays in
 * the host Changes panel, so this row only carries shortcuts.
 */
export function GitQuickActions({ scope }: { readonly scope: AgentSessionScope }) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const workspacePath = scope.workspacePath

  const [status, setStatus] = useState<VcsStatusDto | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [dialogMode, setDialogMode] = useState<CommitMode | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState<string | null>(null)
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const notify = useCallback(
    (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
      try {
        windowApi?.notify(input)
      } catch {
        /* ignore when deactivating */
      }
    },
    [windowApi]
  )

  const load = useCallback(async () => {
    abortRef.current?.abort()
    abortRef.current = null
    if (!workspacePath) {
      setStatus(null)
      setLoaded(true)
      return
    }
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++seqRef.current
    try {
      const next = await rpc.changes.status({ workspacePath }, { signal: controller.signal })
      if (seqRef.current !== seq || controller.signal.aborted) return
      setStatus(next)
    } catch {
      if (seqRef.current !== seq || controller.signal.aborted) return
      setStatus(null)
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      if (seqRef.current === seq) setLoaded(true)
    }
  }, [rpc, workspacePath])

  useEffect(() => {
    setStatus(null)
    setLoaded(false)
    setBusy(false)
    setDialogMode(null)
    setMessage('')
    setError(null)
    void load()
  }, [load])

  useEffect(() => {
    if (!workspacePath) return
    return subscribeVcsChangesUpdated(workspacePath, () => void load())
  }, [load, workspacePath])

  useEffect(() => () => abortRef.current?.abort(), [])

  // Subscribers listen on the same workspace, so notifying once reloads this row too.
  const notifyChangesUpdated = useCallback(() => {
    if (workspacePath) notifyVcsChangesUpdated(workspacePath)
  }, [workspacePath])

  const runPush = useCallback(
    async (target: VcsStatusDto) => {
      if (!workspacePath || busy) return
      if (target.head.kind !== 'branch') {
        setError(t('changes.push.detached_head'))
        return
      }
      setBusy(true)
      setError(null)
      try {
        await rpc.changes.push({
          workspacePath,
          branch: target.head.name,
          setUpstream: target.upstream === null
        })
        notify({ level: 'success', title: t('changes.toast.action_success') })
      } catch (err) {
        const msg = errorMessage(err)
        setError(msg)
        notify({ level: 'error', title: t('changes.toast.action_failed'), description: msg })
      } finally {
        setBusy(false)
        notifyChangesUpdated()
      }
    },
    [busy, notify, notifyChangesUpdated, rpc, t, workspacePath]
  )

  const runPull = useCallback(async () => {
    if (!workspacePath || busy) return
    setBusy(true)
    setError(null)
    try {
      await rpc.changes.pull({ workspacePath })
      notify({ level: 'success', title: t('changes.toast.pull_success') })
    } catch (err) {
      const msg = errorMessage(err)
      setError(msg)
      notify({ level: 'error', title: t('changes.toast.action_failed'), description: msg })
    } finally {
      setBusy(false)
      notifyChangesUpdated()
    }
  }, [busy, notify, notifyChangesUpdated, rpc, t, workspacePath])

  const openCommitDialog = (mode: CommitMode) => {
    setError(null)
    setMessage('')
    setDialogMode(mode)
  }

  const submitCommit = async () => {
    if (!workspacePath || !status || !dialogMode || busy) return
    const trimmed = message.trim()
    if (status.hasConflicts) {
      setError(t('changes.commit.conflicts'))
      return
    }
    if (!trimmed) {
      setError(t('changes.commit.empty_message'))
      return
    }
    const mode = dialogMode
    setBusy(true)
    setError(null)
    let committedSha: string | null = null
    try {
      const pre = await rpc.changes.status({ workspacePath })
      if (pre.hasConflicts) {
        setError(t('changes.commit.conflicts'))
        return
      }
      const { sha } = await rpc.changes.commit({ workspacePath, message: trimmed })
      committedSha = sha
      if (mode === 'commit_push') {
        const post = await rpc.changes.status({ workspacePath })
        if (post.head.kind !== 'branch') {
          const msg = t('changes.push.detached_head')
          setError(msg)
          notify({ level: 'error', title: msg })
          setDialogMode(null)
          return
        }
        if (pre.head.kind === 'branch' && post.head.name !== pre.head.name) {
          const msg = t('changes.push.branch_changed')
          setError(msg)
          notify({ level: 'error', title: msg })
          setDialogMode(null)
          return
        }
        await rpc.changes.push({
          workspacePath,
          branch: post.head.name,
          setUpstream: post.upstream === null
        })
      }
      notify({
        level: 'success',
        title: t(mode === 'commit_push' ? 'changes.commit_push.success' : 'changes.commit.success', {
          sha: sha.slice(0, 7)
        })
      })
      setDialogMode(null)
      setMessage('')
    } catch (err) {
      const msg = errorMessage(err)
      setError(msg)
      if (committedSha !== null) {
        setMessage('')
        setDialogMode(null)
        notify({ level: 'error', title: msg })
      }
    } finally {
      setBusy(false)
      if (committedSha !== null) notifyChangesUpdated()
    }
  }

  if (!workspacePath || !loaded || !status) return null

  const branch = status.head.kind === 'branch' ? status.head.name : null
  const canPublish = branch !== null && status.upstream === null && status.dirtyCount === 0
  const showPush = branch !== null && (status.ahead > 0 || canPublish)
  const visible = status.hasConflicts || status.dirtyCount > 0 || status.ahead > 0 || status.behind > 0 || canPublish
  if (!visible) return null

  const pushLabel =
    status.upstream === null && status.ahead === 0 ? t('changes.quick.publish') : t('changes.quick.push')
  const summary = status.hasConflicts
    ? t('changes.commit.conflicts')
    : status.dirtyCount > 0
      ? t('changes.file_count', { count: status.dirtyCount })
      : null

  return (
    <>
      <div data-testid="vcs-quick-actions" className="w-full space-y-2">
        <div className="space-y-0.5">
          <div className="flex items-center justify-between gap-1.5">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
              <span title={branch ?? 'HEAD'} className="truncate text-xs font-medium text-foreground">
                {branch ?? 'HEAD'}
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {status.behind > 0 && (
                <Tooltip content={t('changes.quick.pull')}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="vcs-quick-pull-btn"
                    aria-label={t('changes.quick.pull')}
                    disabled={busy || status.hasConflicts}
                    onClick={() => void runPull()}
                    className="h-6 gap-0.5 px-1.5 text-[11px] font-medium tabular-nums">
                    <ArrowDown className="size-3" />
                    <span>{status.behind}</span>
                  </Button>
                </Tooltip>
              )}
              {showPush && (
                <Tooltip content={pushLabel}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="vcs-quick-push-btn"
                    aria-label={pushLabel}
                    disabled={busy || status.hasConflicts}
                    onClick={() => void runPush(status)}
                    className="h-6 gap-0.5 px-1.5 text-[11px] font-medium tabular-nums">
                    <ArrowUp className="size-3" />
                    <span>{status.ahead > 0 ? status.ahead : pushLabel}</span>
                  </Button>
                </Tooltip>
              )}
            </div>
          </div>
          {summary && <div className="truncate text-[11px] text-muted-foreground">{summary}</div>}
        </div>

        {status.dirtyCount > 0 && !status.hasConflicts && (
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="vcs-quick-commit-btn"
              disabled={busy}
              onClick={() => openCommitDialog('commit')}
              className="h-7.5 flex-1 text-xs font-medium">
              {t('changes.commit.submit')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="vcs-quick-commit-push-btn"
              disabled={busy}
              onClick={() => openCommitDialog('commit_push')}
              className="h-7.5 flex-1 text-xs font-medium">
              {t('changes.commit.submit_push')}
            </Button>
          </div>
        )}

        {error && !dialogMode && (
          <p data-testid="vcs-quick-error" className="text-xs text-error">
            {error}
          </p>
        )}
      </div>

      <Dialog
        open={dialogMode !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setDialogMode(null)
            setError(null)
          }
        }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {dialogMode === 'commit_push' ? t('changes.commit_push.title') : t('changes.commit.title')}
            </DialogTitle>
            <DialogDescription>
              {t('changes.file_count', { count: status.dirtyCount })}
              {branch ? ` · ${branch}` : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5 py-1">
            <Label htmlFor="vcs-commit-message">{t('changes.commit.placeholder')}</Label>
            <Textarea.Input
              id="vcs-commit-message"
              rows={3}
              value={message}
              placeholder={t('changes.commit.placeholder')}
              onChange={(e) => setMessage(e.target.value)}
            />
            {error && dialogMode !== null && (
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
                setDialogMode(null)
                setError(null)
              }}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              data-testid="vcs-quick-dialog-submit"
              disabled={busy}
              onClick={() => void submitCommit()}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              <span>{dialogMode === 'commit_push' ? t('changes.commit.submit_push') : t('changes.commit.submit')}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
