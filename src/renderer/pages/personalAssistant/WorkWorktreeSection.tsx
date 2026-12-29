import { ExternalLink, FileDiff, GitBranch, GitMerge, GitPullRequest, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Checkbox, Label } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { OutputFor } from '@shared/ipc/types'

type WorktreeSummary = OutputFor<'ai.personal_assistant.worktree.summary'>
type WorktreeFile = WorktreeSummary['files'][number]
type WorktreeReleaseInspection = OutputFor<'ai.personal_assistant.worktree.inspect_release'>

const FILE_KIND_META: Record<WorktreeFile['kind'], { badge: string; className: string }> = {
  added: { badge: 'A', className: 'text-success' },
  untracked: { badge: 'U', className: 'text-success' },
  deleted: { badge: 'D', className: 'text-error' },
  modified: { badge: 'M', className: 'text-warning' },
  renamed: { badge: 'R', className: 'text-info' },
  copied: { badge: 'C', className: 'text-info' },
  'type-changed': { badge: 'T', className: 'text-warning' }
}

function formatRefName(ref: string | null | undefined): string | null {
  if (!ref) return null
  return ref.replace(/^refs\/heads\//, '')
}

function PluginReleaseLabel({
  pluginId,
  messageKey,
  params
}: {
  readonly pluginId: string
  readonly messageKey: string
  readonly params?: Readonly<Record<string, string | number>>
}) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  return <>{t(messageKey, params)}</>
}

export interface WorkWorktreeSectionProps {
  work: WorkCardData
  artifactScope?: string
  onOpenDiff: (filePath?: string) => void
  onRequestRebase?: (work: WorkCardData, conflictFiles: string[]) => void
  onRequestCreatePr?: (prompt: string) => void
  onReleased?: () => void
}

export function WorkWorktreeSection({
  work,
  artifactScope,
  onOpenDiff,
  onRequestRebase,
  onRequestCreatePr,
  onReleased
}: WorkWorktreeSectionProps) {
  const { t } = useTranslation()
  const releaseOptionBaseId = useId()
  const worktree = work.worktree
  const activeWorktree = worktree && worktree.releasedAt === null ? worktree : null
  const environmentId = activeWorktree?.environmentId

  const [summary, setSummary] = useState<WorktreeSummary | null>(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  const [summaryError, setSummaryError] = useState(false)
  const [mergedLocally, setMergedLocally] = useState(false)
  const [merging, setMerging] = useState(false)
  const [mergeNotice, setMergeNotice] = useState<{
    type: 'warning' | 'error'
    message: string
    conflictFiles?: string[]
  } | null>(null)
  const [creatingPr, setCreatingPr] = useState(false)
  const [createdPr, setCreatedPr] = useState<{
    url: string
    number?: number
    status: 'created' | 'existing'
  } | null>(null)
  const [prNotice, setPrNotice] = useState<{
    type: 'info' | 'warning' | 'error'
    message: string
  } | null>(null)
  const [inspectingRelease, setInspectingRelease] = useState(false)
  const [releasing, setReleasing] = useState(false)
  const [releaseConfirm, setReleaseConfirm] = useState<{
    inspection: WorktreeReleaseInspection
    optionValues: Record<string, boolean>
  } | null>(null)

  const summarySeq = useRef(0)

  const loadSummary = useCallback(async () => {
    if (!activeWorktree) return
    const seq = ++summarySeq.current
    setLoadingSummary(true)
    setSummaryError(false)
    try {
      const result = await ipcApi.request('ai.personal_assistant.worktree.summary', {
        workRef: work.workRef,
        ...(artifactScope ? { coordinatorWorkspaceId: artifactScope } : {})
      })
      if (seq === summarySeq.current) {
        setSummary(result)
      }
    } catch {
      if (seq === summarySeq.current) {
        setSummaryError(true)
      }
    } finally {
      if (seq === summarySeq.current) {
        setLoadingSummary(false)
      }
    }
  }, [activeWorktree, artifactScope, work.workRef])

  useEffect(() => {
    setMergedLocally(false)
    setMergeNotice(null)
    setCreatedPr(null)
    setPrNotice(null)
    setReleaseConfirm(null)
    setSummary(null)
  }, [work.workRef, environmentId])

  useEffect(() => {
    if (!activeWorktree) return
    void loadSummary()
    return () => {
      summarySeq.current += 1
    }
  }, [activeWorktree, loadSummary, work.revision, work.status])

  if (!worktree) return null

  if (worktree.releasedAt !== null) {
    return (
      <section aria-label={t('personal_assistant.worktree.title')} className="space-y-1">
        <p className="text-xs text-muted-foreground">{t('personal_assistant.worktree.released')}</p>
      </section>
    )
  }

  const branchName = formatRefName(summary?.branch ?? worktree.branch)
  const baseName = formatRefName(summary?.baseRef ?? worktree.baseRef)
  const files = summary?.files ?? []
  const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0)
  const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0)
  const busy = merging || creatingPr || inspectingRelease || releasing

  const handleMerge = async () => {
    if (busy) return
    setMerging(true)
    setMergeNotice(null)
    setPrNotice(null)
    try {
      const result = await ipcApi.request('ai.personal_assistant.worktree.merge', {
        workRef: work.workRef,
        ...(summary?.headSha ? { expectedHeadSha: summary.headSha } : {}),
        ...(artifactScope ? { coordinatorWorkspaceId: artifactScope } : {})
      })
      if (result.status === 'merged') {
        toast.success(t('personal_assistant.worktree.merge_success'))
        setMergedLocally(true)
        void loadSummary()
      } else if (result.status === 'up_to_date') {
        toast.info(t('personal_assistant.worktree.merge_up_to_date'))
        setMergedLocally(true)
      } else if (result.status === 'head_changed') {
        setMergeNotice({ type: 'warning', message: t('personal_assistant.worktree.merge_failed') })
        void loadSummary()
      } else if (result.status === 'dirty_worktree') {
        setMergeNotice({ type: 'warning', message: t('personal_assistant.worktree.merge_dirty_worktree') })
      } else if (result.status === 'dirty_target') {
        setMergeNotice({ type: 'warning', message: t('personal_assistant.worktree.merge_dirty_target') })
      } else if (result.status === 'wrong_target_branch') {
        setMergeNotice({
          type: 'warning',
          message: t('personal_assistant.worktree.merge_wrong_branch', {
            expected: result.expectedBranch ?? '—',
            current: result.currentBranch ?? 'HEAD',
            interpolation: { escapeValue: false }
          })
        })
      } else if (result.status === 'untracked_collision') {
        setMergeNotice({
          type: 'warning',
          message: t('personal_assistant.worktree.merge_untracked_collision', {
            files: result.collisionFiles.slice(0, 3).join(', '),
            interpolation: { escapeValue: false }
          })
        })
      } else if (result.status === 'conflict') {
        setMergeNotice({
          type: 'error',
          message: t('personal_assistant.worktree.merge_conflict'),
          conflictFiles: result.conflictFiles
        })
      }
    } catch {
      toast.error(t('personal_assistant.worktree.merge_failed'))
    } finally {
      setMerging(false)
    }
  }

  const handleCreatePr = async () => {
    if (busy) return
    setCreatingPr(true)
    setMergeNotice(null)
    setPrNotice(null)
    try {
      const result = await ipcApi.request('ai.personal_assistant.worktree.create_pr', {
        workRef: work.workRef,
        ...(summary?.headSha ? { expectedHeadSha: summary.headSha } : {}),
        ...(artifactScope ? { coordinatorWorkspaceId: artifactScope } : {})
      })
      if (result.status === 'created' || result.status === 'existing') {
        setCreatedPr({ url: result.url, number: result.number, status: result.status })
        if (result.status === 'created') {
          toast.success(t('personal_assistant.worktree.pr_created'))
        } else {
          toast.info(t('personal_assistant.worktree.pr_existing'))
        }
      } else if (result.status === 'head_changed') {
        setPrNotice({ type: 'warning', message: t('personal_assistant.worktree.merge_failed') })
        void loadSummary()
      } else if (result.status === 'dirty_worktree') {
        setPrNotice({ type: 'warning', message: t('personal_assistant.worktree.merge_dirty_worktree') })
      } else if (result.status === 'no_commits') {
        setPrNotice({ type: 'warning', message: t('personal_assistant.worktree.pr_no_commits') })
      } else if (result.status === 'fallback_needed') {
        setPrNotice({ type: 'info', message: result.reason })
        const prompt = t('personal_assistant.worktree.pr_fallback_prompt', {
          branch: branchName ?? worktree.branch ?? 'HEAD',
          baseRef: baseName ?? worktree.baseRef ?? 'main',
          interpolation: { escapeValue: false }
        })
        onRequestCreatePr?.(prompt)
      }
    } catch {
      toast.error(t('personal_assistant.send_unknown'))
    } finally {
      setCreatingPr(false)
    }
  }

  const handleInspectRelease = async () => {
    if (busy) return
    setInspectingRelease(true)
    try {
      const inspection = await ipcApi.request('ai.personal_assistant.worktree.inspect_release', {
        workRef: work.workRef,
        ...(artifactScope ? { coordinatorWorkspaceId: artifactScope } : {})
      })
      setReleaseConfirm({
        inspection,
        optionValues: Object.fromEntries(inspection.options.map((option) => [option.id, option.defaultChecked]))
      })
    } catch {
      toast.error(t('personal_assistant.worktree.release_failed'))
    } finally {
      setInspectingRelease(false)
    }
  }

  const handleRelease = async (keepFiles: boolean) => {
    if (!releaseConfirm || releasing) return
    setReleasing(true)
    try {
      const confirmedRisks =
        !keepFiles && releaseConfirm.inspection.risks.length > 0 ? releaseConfirm.inspection.risks : undefined
      await ipcApi.request('ai.personal_assistant.worktree.release', {
        workRef: work.workRef,
        keepFiles,
        force: confirmedRisks !== undefined,
        options: keepFiles ? {} : releaseConfirm.optionValues,
        ...(confirmedRisks ? { confirmedRisks } : {}),
        ...(artifactScope ? { coordinatorWorkspaceId: artifactScope } : {})
      })
      toast.success(t('personal_assistant.worktree.release_success'))
      setReleaseConfirm(null)
      onReleased?.()
    } catch {
      toast.error(t('personal_assistant.worktree.release_failed'))
    } finally {
      setReleasing(false)
    }
  }

  return (
    <section aria-label={t('personal_assistant.worktree.title')} className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <GitBranch aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{t('personal_assistant.worktree.title')}</span>
        </h3>
        <span
          className={cn(
            'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium',
            mergedLocally
              ? 'bg-success-subtle text-success-subtle-foreground'
              : 'bg-info-subtle text-info-subtle-foreground'
          )}>
          {t(mergedLocally ? 'personal_assistant.worktree.merged' : 'personal_assistant.worktree.pending_merge')}
        </span>
      </div>

      <div className="overflow-hidden rounded-xl border border-border-subtle bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-3 py-2 text-xs">
          <span
            className="min-w-0 truncate font-mono text-foreground"
            title={`${branchName ?? ''} → ${baseName ?? ''}`}>
            {branchName && baseName ? `${branchName} → ${baseName}` : (branchName ?? baseName ?? worktree.path)}
          </span>
          {summary ? (
            <span className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
              <span className="text-success">+{totalAdditions}</span>
              <span className="text-error">-{totalDeletions}</span>
            </span>
          ) : null}
        </div>

        {loadingSummary && !summary ? (
          <p role="status" className="px-3 py-2.5 text-xs text-muted-foreground">
            {t('common.loading')}
          </p>
        ) : summaryError ? (
          <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs text-muted-foreground">
            <span>{t('personal_assistant.worktree.load_error')}</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => void loadSummary()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : files.length === 0 ? (
          <p className="px-3 py-2.5 text-xs text-muted-foreground">{t('personal_assistant.worktree.no_changes')}</p>
        ) : (
          <ul className="divide-y divide-border-subtle">
            {files.map((file) => {
              const kindMeta = FILE_KIND_META[file.kind]
              return (
                <li key={file.path}>
                  <button
                    type="button"
                    onClick={() => onOpenDiff(file.path)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-muted/60">
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        aria-hidden
                        className={cn(
                          'w-3 shrink-0 text-center font-mono text-[11px] font-medium',
                          kindMeta.className
                        )}>
                        {kindMeta.badge}
                      </span>
                      <span className="min-w-0 truncate font-mono text-foreground" title={file.path}>
                        {file.path}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                      {file.binary ? (
                        <span className="text-muted-foreground">{t('agent.diff.binary_short')}</span>
                      ) : (
                        <>
                          {file.additions > 0 ? <span className="text-success">+{file.additions}</span> : null}
                          {file.deletions > 0 ? <span className="text-error">-{file.deletions}</span> : null}
                        </>
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {createdPr ? (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-success-border bg-success-subtle px-3 py-2 text-xs text-success-subtle-foreground">
          <span className="min-w-0 truncate font-medium">
            {t(
              createdPr.status === 'created'
                ? 'personal_assistant.worktree.pr_created'
                : 'personal_assistant.worktree.pr_existing'
            )}
          </span>
          <a
            href={createdPr.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault()
              void ipcApi.request('system.shell.open_external_website', createdPr.url)
            }}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-link hover:underline">
            <span>
              {createdPr.number
                ? t('personal_assistant.worktree.pr_view', { number: createdPr.number })
                : t('personal_assistant.worktree.pr_open')}
            </span>
            <ExternalLink aria-hidden className="size-3 shrink-0" />
          </a>
        </div>
      ) : null}

      {prNotice ? <Alert type={prNotice.type} message={prNotice.message} /> : null}

      {mergeNotice ? (
        <Alert type={mergeNotice.type}>
          <div className="space-y-2">
            <p>{mergeNotice.message}</p>
            {mergeNotice.conflictFiles?.length ? (
              <ul className="space-y-0.5 font-mono text-xs">
                {mergeNotice.conflictFiles.map((file) => (
                  <li key={file} className="truncate" title={file}>
                    {file}
                  </li>
                ))}
              </ul>
            ) : null}
            {mergeNotice.conflictFiles && onRequestRebase ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onRequestRebase(work, mergeNotice.conflictFiles ?? [])}>
                {t('personal_assistant.worktree.rebase_with_worker')}
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          loading={merging}
          onClick={() => void handleMerge()}
          className="h-7 gap-1.5 text-xs">
          <GitMerge aria-hidden className="size-3.5 text-muted-foreground" />
          <span>{t('personal_assistant.worktree.merge_local')}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          loading={creatingPr}
          onClick={() => void handleCreatePr()}
          className="h-7 gap-1.5 text-xs">
          <GitPullRequest aria-hidden className="size-3.5 text-muted-foreground" />
          <span>{t('personal_assistant.worktree.create_pr')}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => onOpenDiff()}
          className="h-7 gap-1.5 text-xs">
          <FileDiff aria-hidden className="size-3.5 text-muted-foreground" />
          <span>{t('personal_assistant.worktree.review_diff')}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          loading={inspectingRelease}
          onClick={() => void handleInspectRelease()}
          className="h-7 gap-1.5 text-xs text-muted-foreground hover:text-foreground">
          <Trash2 aria-hidden className="size-3.5" />
          <span>
            {t(mergedLocally ? 'personal_assistant.worktree.cleanup' : 'personal_assistant.worktree.release')}
          </span>
        </Button>
      </div>

      {releaseConfirm ? (
        <div className="space-y-2.5 rounded-xl border border-border bg-card p-3 text-xs">
          {releaseConfirm.inspection.risks.length > 0 ? (
            <ul className="list-disc space-y-1 pl-4 text-warning">
              {releaseConfirm.inspection.risks.map((risk) => (
                <li key={risk.messageKey}>
                  <PluginReleaseLabel
                    pluginId={releaseConfirm.inspection.pluginId}
                    messageKey={risk.messageKey}
                    params={risk.params}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {releaseConfirm.inspection.options.length > 0 ? (
            <div className="space-y-1.5">
              {releaseConfirm.inspection.options.map((option) => (
                <div key={option.id} className="flex items-center gap-2">
                  <Checkbox
                    id={`${releaseOptionBaseId}-${option.id}`}
                    checked={releaseConfirm.optionValues[option.id] ?? false}
                    disabled={releasing}
                    onCheckedChange={(checked) =>
                      setReleaseConfirm((prev) =>
                        prev ? { ...prev, optionValues: { ...prev.optionValues, [option.id]: checked === true } } : prev
                      )
                    }
                  />
                  <Label
                    htmlFor={`${releaseOptionBaseId}-${option.id}`}
                    className="text-xs font-normal text-foreground">
                    <PluginReleaseLabel pluginId={releaseConfirm.inspection.pluginId} messageKey={option.labelKey} />
                  </Label>
                </div>
              ))}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={releasing}
              loading={releasing}
              onClick={() => void handleRelease(false)}
              className="h-7 text-xs">
              {t('personal_assistant.worktree.release_confirm')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={releasing}
              onClick={() => void handleRelease(true)}
              className="h-7 text-xs">
              {t('personal_assistant.worktree.release_keep_files')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={releasing}
              onClick={() => setReleaseConfirm(null)}
              className="h-7 text-xs">
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
