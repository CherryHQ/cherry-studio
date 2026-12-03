import { AlertTriangle, Check, Copy, Loader2, Sparkles, Upload, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog, NormalTooltip } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { gitChangesErrorCodes, isGitChangesErrorCode } from '@shared/ipc/errors/gitChanges'
import type { GitChangedFile, GitChangesStatus, GitPathSelection } from '@shared/ipc/schemas/gitChanges'

export interface GitCommitComposerProps {
  workspaceId: string
  status: GitChangesStatus
  checkedFiles: GitChangedFile[]
  modelId?: string
  onMutationSuccess: () => Promise<unknown> | void
}

type PushGuidanceKind = 'auth' | 'forbidden' | 'non_fast_forward' | 'no_remote' | 'generic'

interface PushGuidanceState {
  kind: PushGuidanceKind
  detail?: string
}

const PUSH_GUIDANCE_TITLE_KEY: Record<PushGuidanceKind, string> = {
  auth: 'agent.git.push.error_auth_title',
  forbidden: 'agent.git.push.error_forbidden_title',
  non_fast_forward: 'agent.git.push.error_non_ff_title',
  no_remote: 'agent.git.push.error_no_remote_title',
  generic: 'agent.git.push.error_generic_title'
}

const PUSH_GUIDANCE_DESC_KEY: Record<PushGuidanceKind, string> = {
  auth: 'agent.git.push.error_auth_description',
  forbidden: 'agent.git.push.error_forbidden_description',
  non_fast_forward: 'agent.git.push.error_non_ff_description',
  no_remote: 'agent.git.push.error_no_remote_description',
  generic: 'agent.git.push.error_generic_description'
}

function classifyPushGuidance(error: unknown): PushGuidanceState {
  const detail = error instanceof Error ? error.message : undefined
  if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_PUSH_AUTH_FAILED)) {
    return { kind: 'auth', detail }
  }
  if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_PUSH_FORBIDDEN)) {
    return { kind: 'forbidden', detail }
  }
  if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_PUSH_NON_FAST_FORWARD)) {
    return { kind: 'non_fast_forward', detail }
  }
  if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_PUSH_NO_REMOTE)) {
    return { kind: 'no_remote', detail }
  }
  return { kind: 'generic', detail }
}

function toSelections(files: GitChangedFile[]): GitPathSelection[] {
  return files.map((file) => ({
    path: file.path,
    ...(file.oldPath ? { oldPath: file.oldPath } : {})
  }))
}

export function GitCommitComposer({
  workspaceId,
  status,
  checkedFiles,
  modelId,
  onMutationSuccess
}: GitCommitComposerProps) {
  const { t } = useTranslation()
  const [message, setMessage] = useState('')
  const [generating, setGenerating] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [mixedConfirm, setMixedConfirm] = useState<{ paths: string[]; andPush: boolean } | null>(null)
  const [pushGuidance, setPushGuidance] = useState<PushGuidanceState | null>(null)
  const [copiedAuthCmd, setCopiedAuthCmd] = useState(false)

  const hasChanges = status.files.length > 0
  const canPushOnly =
    !hasChanges && status.hasRemote && !status.isUnborn && !status.isDetached && (status.ahead > 0 || !status.upstream)

  if (!hasChanges && !canPushOnly && !pushGuidance) {
    return null
  }

  const busy = generating || submitting

  const handleGenerateMessage = async () => {
    if (busy || checkedFiles.length === 0 || !modelId) return
    setGenerating(true)
    try {
      const result = await ipcApi.request('git.changes.generate_commit_message', {
        workspaceId,
        paths: toSelections(checkedFiles),
        modelId
      })
      setMessage(result.message)
      if (result.truncated) {
        toast.info(t('agent.git.commit.ai_truncated'))
      }
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('agent.git.commit.ai_error')))
    } finally {
      setGenerating(false)
    }
  }

  const runPushOnly = async () => {
    setSubmitting(true)
    setPushGuidance(null)
    try {
      const pushed = await ipcApi.request('git.changes.push', { workspaceId })
      toast.success(t('agent.git.push.success', { remote: pushed.remote, branch: pushed.branch ?? '' }))
      await onMutationSuccess()
    } catch (error) {
      setPushGuidance(classifyPushGuidance(error))
    } finally {
      setSubmitting(false)
    }
  }

  const runCommit = async (options: { andPush: boolean; allowMixedStaged?: boolean }): Promise<void> => {
    const trimmed = message.trim()
    if (!trimmed || checkedFiles.length === 0 || busy) return
    setSubmitting(true)
    setPushGuidance(null)
    let committedHash: string | null = null

    try {
      const commitRes = await ipcApi.request('git.changes.commit', {
        workspaceId,
        message: trimmed,
        paths: toSelections(checkedFiles),
        ...(options.allowMixedStaged ? { allowMixedStaged: true } : {})
      })
      committedHash = commitRes.shortHash
      setMessage('')

      if (options.andPush) {
        try {
          const pushRes = await ipcApi.request('git.changes.push', { workspaceId })
          toast.success(
            t('agent.git.push.commit_and_push_success', {
              hash: committedHash,
              remote: pushRes.remote
            })
          )
        } catch (pushError) {
          setPushGuidance(classifyPushGuidance(pushError))
        }
      } else {
        toast.success(t('agent.git.commit.success', { hash: committedHash }))
      }

      await onMutationSuccess()
    } catch (error) {
      if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_MIXED_STAGED_WARNING)) {
        const data = (error as { data?: { paths?: string[] } }).data
        setMixedConfirm({
          paths: Array.isArray(data?.paths) ? data.paths : [],
          andPush: options.andPush
        })
        return
      }
      toast.error(formatErrorMessageWithPrefix(error, t('agent.git.commit.error')))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCopyAuthCmd = async () => {
    try {
      await navigator.clipboard.writeText('gh auth setup-git')
      setCopiedAuthCmd(true)
      setTimeout(() => setCopiedAuthCmd(false), 1800)
    } catch {
      toast.error(t('common.copy_failed'))
    }
  }

  return (
    <div
      className="shrink-0 space-y-2 border-t border-border-subtle bg-background p-3"
      data-testid="agent-git-commit-composer">
      {pushGuidance && (
        <div
          role="alert"
          data-testid="agent-git-push-guidance"
          className="space-y-1.5 rounded-md border border-error-border bg-error-subtle p-2.5 text-xs">
          <div className="flex items-start justify-between gap-2">
            <p className="font-medium text-error-subtle-foreground">{t(PUSH_GUIDANCE_TITLE_KEY[pushGuidance.kind])}</p>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.close')}
              className="size-5 text-error-subtle-foreground"
              onClick={() => setPushGuidance(null)}>
              <X size={12} />
            </Button>
          </div>
          <p className="text-error-subtle-foreground/90">{t(PUSH_GUIDANCE_DESC_KEY[pushGuidance.kind])}</p>
          {pushGuidance.kind === 'auth' && (
            <div className="flex items-center justify-between gap-2 rounded bg-background/80 px-2 py-1 font-mono text-[11px]">
              <code>gh auth setup-git</code>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.copy')}
                className="size-5"
                onClick={() => void handleCopyAuthCmd()}>
                {copiedAuthCmd ? <Check size={12} /> : <Copy size={12} />}
              </Button>
            </div>
          )}
        </div>
      )}

      {hasChanges ? (
        <>
          {status.mergeInProgress && (
            <div className="flex items-start gap-1.5 rounded border border-warning-border bg-warning-subtle px-2.5 py-1.5 text-[11px] text-warning-subtle-foreground">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>{t('agent.git.commit.merge_warning')}</span>
            </div>
          )}

          <div className="relative">
            <textarea
              rows={2}
              value={message}
              disabled={submitting}
              placeholder={t('agent.git.commit.message_placeholder')}
              aria-label={t('agent.git.commit.message_label')}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault()
                  void runCommit({ andPush: status.hasRemote })
                }
              }}
              className="w-full resize-none rounded-md border border-border bg-background px-2.5 py-2 pr-9 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none disabled:opacity-50"
            />
            <NormalTooltip
              content={modelId ? t('agent.git.commit.ai_generate') : t('agent.git.commit.ai_no_model')}
              delayDuration={300}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('agent.git.commit.ai_generate')}
                data-testid="agent-git-ai-commit-btn"
                disabled={busy || checkedFiles.length === 0 || !modelId}
                className="absolute top-1.5 right-1.5 size-6 text-muted-foreground hover:text-foreground"
                onClick={() => void handleGenerateMessage()}>
                {generating ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              </Button>
            </NormalTooltip>
          </div>

          <div className="flex items-center justify-end gap-2">
            {status.hasRemote && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || checkedFiles.length === 0 || !message.trim()}
                data-testid="agent-git-commit-only-btn"
                className="h-7 text-xs"
                onClick={() => void runCommit({ andPush: false })}>
                {t('agent.git.commit.commit_action')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={busy || checkedFiles.length === 0 || !message.trim()}
              data-testid={status.hasRemote ? 'agent-git-commit-push-btn' : 'agent-git-commit-only-btn'}
              className="h-7 text-xs"
              onClick={() => void runCommit({ andPush: status.hasRemote })}>
              {submitting && <Loader2 size={12} className="mr-1.5 animate-spin" />}
              {status.hasRemote ? t('agent.git.commit.commit_and_push') : t('agent.git.commit.commit_action')}
            </Button>
          </div>
        </>
      ) : canPushOnly ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {status.ahead > 0
              ? t('agent.git.push.ahead_summary', { count: status.ahead })
              : t('agent.git.push.publish_branch')}
          </span>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            data-testid="agent-git-push-only-btn"
            className="h-7 text-xs"
            onClick={() => void runPushOnly()}>
            {submitting ? (
              <Loader2 size={12} className="mr-1.5 animate-spin" />
            ) : (
              <Upload size={12} className="mr-1.5" />
            )}
            {t('agent.git.push.push_action')}
          </Button>
        </div>
      ) : null}

      <ConfirmDialog
        open={Boolean(mixedConfirm)}
        onOpenChange={(next) => {
          if (!next && !submitting) setMixedConfirm(null)
        }}
        title={t('agent.git.commit.mixed_confirm_title')}
        description={t('agent.git.commit.mixed_confirm_description', {
          files: mixedConfirm?.paths.join(', ') ?? ''
        })}
        confirmText={t('agent.git.commit.mixed_confirm_action')}
        cancelText={t('common.cancel')}
        confirmLoading={submitting}
        onConfirm={async () => {
          if (!mixedConfirm) return
          const { andPush } = mixedConfirm
          setMixedConfirm(null)
          await runCommit({ andPush, allowMixedStaged: true })
        }}
      />
    </div>
  )
}
