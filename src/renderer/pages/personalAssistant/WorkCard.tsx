import { Ban, CheckCircle2, CircleAlert, Clock3, CornerDownLeft, FileText, LoaderCircle } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { useOpenFilePreviewTab } from '@renderer/components/FilePreview'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { dataApiService } from '@renderer/data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { AssistantEntry, WorkArtifact, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

export const workStatusKeys = {
  accepted: 'personal_assistant.work.status.accepted',
  running: 'personal_assistant.work.status.running',
  completed: 'personal_assistant.work.status.completed',
  failed: 'personal_assistant.work.status.failed',
  cancelled: 'personal_assistant.work.status.cancelled',
  blocked: 'personal_assistant.work.status.blocked'
} as const

const blockerKeys = {
  unavailable: 'personal_assistant.work.blocker.unavailable',
  needs_review: 'personal_assistant.work.blocker.needs_review',
  execution_failed: 'personal_assistant.work.blocker.execution_failed',
  approval: 'personal_assistant.work.blocker.approval',
  awaiting_approval: 'personal_assistant.work.awaiting_approval',
  awaiting_answer: 'personal_assistant.work.awaiting_answer'
} as const

const statusIcons = {
  accepted: Clock3,
  running: LoaderCircle,
  completed: CheckCircle2,
  failed: CircleAlert,
  cancelled: Ban,
  blocked: CircleAlert
}

type AttachmentSource = AssistantEntry | WorkCardData

async function currentAttachments(source: AttachmentSource, workspaceId?: string) {
  if ('kind' in source) {
    // One public reply can carry authorized files from several different work cards.
    const current =
      workspaceId === undefined
        ? await dataApiService.get('/pa/conversation')
        : await dataApiService.get('/pa/conversation', { query: { coordinatorWorkspaceId: workspaceId } })
    return current.entries.find(
      (entry) =>
        entry.id === source.id &&
        entry.workspaceId === source.workspaceId &&
        entry.workRef === source.workRef &&
        entry.revision === source.revision
    )?.attachments
  }
  const path = `/pa/works/${encodeURIComponent(source.workRef)}` as const
  const current =
    workspaceId === undefined
      ? await dataApiService.get(path)
      : await dataApiService.get(path, { query: { workspaceId } })
  return current.workRef === source.workRef &&
    current.revision === source.revision &&
    (workspaceId === undefined || current.workspaceId === workspaceId)
    ? current.artifacts
    : undefined
}

export function AttachmentButtons({
  source,
  artifactScope,
  variant = 'inline',
  align = 'start'
}: {
  source: AttachmentSource
  artifactScope?: string
  variant?: 'inline' | 'inspector'
  align?: 'start' | 'end'
}) {
  const { t } = useTranslation()
  const files = 'kind' in source ? source.attachments : source.artifacts
  const openPreview = useOpenFilePreviewTab()
  const scope = useRef({})
  const sourceId = 'kind' in source ? source.id : source.workRef
  const revision = source.revision
  useLayoutEffect(() => {
    return () => {
      scope.current = {}
    }
  }, [artifactScope, revision, sourceId, source.workspaceId, source.workRef])
  const open = async (file: WorkArtifact) => {
    const requestScope = scope.current
    try {
      const available = await currentAttachments(source, artifactScope)
      if (requestScope !== scope.current) return
      if (
        !available?.some(
          (item) =>
            item.fileEntryId === file.fileEntryId &&
            (item.position === file.position || ('kind' in source && Boolean(source.briefItems?.length)))
        )
      ) {
        toast.error(t('personal_assistant.file_unavailable'))
        return
      }
      const filePath = await ipcApi.request('file.get_physical_path', { id: file.fileEntryId })
      if (requestScope === scope.current) openPreview(filePath, file.name)
    } catch {
      if (requestScope === scope.current) toast.error(t('personal_assistant.file_unavailable'))
    }
  }
  if (variant === 'inspector' && !('kind' in source)) {
    return (
      <ul className="space-y-1.5" aria-label={t('personal_assistant.attachments')}>
        {files.map((file) => (
          <li key={file.position ?? file.fileEntryId} className="min-w-0">
            <button
              type="button"
              onClick={() => void open(file)}
              className="flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-left text-xs transition-colors hover:bg-muted/60">
              <span className="flex min-w-0 items-center gap-2">
                <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                {file.position ? <span className="font-mono text-muted-foreground">#{file.position}</span> : null}
                <span className="truncate font-medium text-foreground">{file.name}</span>
              </span>
              <span aria-hidden className="shrink-0 text-muted-foreground">
                {t('common.preview')}
              </span>
            </button>
          </li>
        ))}
      </ul>
    )
  }
  return (
    <ul
      className={cn('flex flex-wrap gap-1.5', align === 'end' && 'justify-end')}
      aria-label={t('personal_assistant.attachments')}>
      {files.map((file) => (
        <li key={file.position ?? file.fileEntryId} className="min-w-0 max-w-full">
          {'kind' in source ? (
            <button
              type="button"
              onClick={() => void open(file)}
              title={file.name}
              aria-label={file.position ? `#${file.position} ${file.name}` : file.name}
              className="inline-flex h-8 max-w-64 items-center gap-1.5 rounded-xl border border-border-subtle bg-card px-2.5 text-xs text-foreground shadow-2xs transition-colors hover:border-border hover:bg-muted/60">
              <FileIcon path={file.name} className="size-4 shrink-0" />
              {file.position ? (
                <span className="shrink-0 font-mono text-muted-foreground">#{file.position}</span>
              ) : null}
              <span className="min-w-0 truncate font-medium">{file.name}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void open(file)}
              className="inline-flex max-w-full items-center gap-2 rounded-lg border border-border-subtle bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted/60">
              <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              {file.position ? <span className="font-mono text-muted-foreground">#{file.position}</span> : null}
              <span className="truncate">{file.name}</span>
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}

type WorkActions = { onContinue?: (work: WorkCardData) => void; onPreview: (workRef: string) => void }
type WorkProps = {
  work: WorkCardData
  selected?: boolean
  hasPendingApproval?: boolean
  workspaceLabel?: string
  artifactScope?: string
} & WorkActions

export function WorkStatusBadge({ work }: { work: WorkCardData }) {
  const { t } = useTranslation()
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground',
        work.status === 'completed' && 'text-success',
        work.status === 'failed' && 'text-error',
        work.status === 'blocked' && 'text-warning'
      )}>
      {work.status === 'running' ? (
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
      ) : (
        <span
          aria-hidden
          className={cn(
            'size-2 shrink-0 rounded-full bg-muted-foreground/50',
            work.status === 'completed' && 'bg-success',
            work.status === 'failed' && 'bg-error',
            work.status === 'blocked' && 'bg-warning'
          )}
        />
      )}
      <span>{t(workStatusKeys[work.status])}</span>
    </span>
  )
}

export function WorkNotices({ work, hasPendingApproval = false }: Pick<WorkProps, 'work' | 'hasPendingApproval'>) {
  const { t } = useTranslation()
  const suppressBlocker = hasPendingApproval && (work.blocker === 'approval' || work.blocker === 'awaiting_approval')
  if (!work.blocker || suppressBlocker) {
    if (work.status === 'running' && work.stalled && !hasPendingApproval) {
      return <p className="text-xs leading-5 text-warning">{t('personal_assistant.work.stalled')}</p>
    }
    return null
  }
  return <p className="text-xs leading-5 text-muted-foreground">{t(blockerKeys[work.blocker])}</p>
}

export function WorkRow({
  work,
  selected,
  hasPendingApproval,
  workspaceLabel,
  artifactScope,
  onContinue,
  onPreview
}: WorkProps) {
  const { t } = useTranslation()
  const title = work.title || t('personal_assistant.work.placeholder')
  const Icon = statusIcons[work.status]
  const running = work.status === 'running'
  const canContinue = Boolean(onContinue && work.blocker !== 'unavailable')
  const statusLabel = hasPendingApproval ? t('personal_assistant.work.review_approval') : t(workStatusKeys[work.status])
  const statusClassName = hasPendingApproval
    ? 'font-medium text-warning'
    : cn('text-muted-foreground', work.status === 'failed' && 'text-error', work.status === 'blocked' && 'text-warning')

  return (
    <article
      className="group/work-row inline-flex max-w-full flex-col items-start gap-1"
      aria-label={workspaceLabel ? `${title} · ${workspaceLabel}` : title}
      data-ui="personal-assistant.work-card"
      data-work-ref={work.workRef}>
      <div
        className={cn(
          'inline-flex h-8 max-w-full items-center rounded-xl border border-border-subtle bg-card text-xs text-foreground shadow-2xs transition-colors hover:border-border hover:bg-muted/60',
          selected && 'border-border-selected bg-muted/40'
        )}
        onMouseDown={(event) => {
          // Keep the draft's caret in place when inspecting a row with the mouse.
          if (event.button === 0) event.preventDefault()
        }}>
        <button
          type="button"
          aria-pressed={selected}
          onClick={() => onPreview(work.workRef)}
          className={cn(
            'flex h-full min-w-0 items-center gap-1.5 pl-2.5 text-left',
            canContinue ? 'pr-1.5' : 'pr-2.5'
          )}>
          {hasPendingApproval ? (
            <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center">
              <span className="size-2 rounded-full bg-warning" />
            </span>
          ) : (
            <Icon
              aria-hidden
              className={cn(
                'size-3.5 shrink-0 text-muted-foreground',
                running && 'motion-safe:animate-spin',
                work.status === 'completed' && 'text-success',
                work.status === 'failed' && 'text-error',
                work.status === 'blocked' && 'text-warning'
              )}
            />
          )}
          <span className="max-w-52 truncate font-medium text-foreground">{title}</span>
          {workspaceLabel ? (
            <>
              <span aria-hidden className="shrink-0 text-muted-foreground">
                ·
              </span>
              <span className="max-w-28 shrink-0 truncate text-muted-foreground" title={workspaceLabel}>
                {workspaceLabel}
              </span>
            </>
          ) : null}
          {!canContinue ? <span className={cn('shrink-0', statusClassName)}>{statusLabel}</span> : null}
        </button>
        {canContinue && onContinue ? (
          <span className="grid h-full shrink-0 items-center pr-1.5">
            <span
              className={cn(
                'pointer-events-none col-start-1 row-start-1 justify-self-end pr-1 transition-opacity duration-150 group-hover/work-row:opacity-0 group-focus-within/work-row:opacity-0',
                statusClassName
              )}>
              {statusLabel}
            </span>
            <button
              type="button"
              aria-label={t('personal_assistant.work.continue')}
              onClick={() => onContinue(work)}
              className="col-start-1 row-start-1 inline-flex h-6 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-muted-foreground opacity-0 transition-all duration-150 hover:bg-background/80 hover:text-foreground focus-visible:opacity-100 group-hover/work-row:opacity-100 group-focus-within/work-row:opacity-100">
              <CornerDownLeft aria-hidden className="size-3 shrink-0" />
              <span>{t('personal_assistant.work.continue')}</span>
            </button>
          </span>
        ) : null}
      </div>
      <WorkNotices work={work} hasPendingApproval={hasPendingApproval} />
      {work.artifacts.length > 0 ? <AttachmentButtons source={work} artifactScope={artifactScope} /> : null}
    </article>
  )
}

export function WorkGroupCard({
  works,
  previewRef,
  pendingApprovalWorkRefs,
  workspaceLabels,
  artifactScope,
  onContinue,
  onPreview
}: {
  works: readonly WorkCardData[]
  previewRef?: string
  pendingApprovalWorkRefs?: ReadonlySet<string>
  workspaceLabels: ReadonlyMap<string, string>
  artifactScope?: string
  onContinue?: (work: WorkCardData) => void
  onPreview: (workRef: string) => void
}) {
  return (
    <div data-ui="personal-assistant.work-group" className="flex flex-wrap items-start gap-1.5">
      {works.map((work) => (
        <WorkRow
          key={work.workRef}
          work={work}
          selected={work.workRef === previewRef}
          hasPendingApproval={Boolean(pendingApprovalWorkRefs?.has(work.workRef))}
          artifactScope={artifactScope}
          workspaceLabel={
            work.workspaceId && workspaceLabels.size > 1 ? workspaceLabels.get(work.workspaceId) : undefined
          }
          onContinue={
            onContinue && (artifactScope === undefined || work.continuation?.coordinatorWorkspaceId === artifactScope)
              ? onContinue
              : undefined
          }
          onPreview={onPreview}
        />
      ))}
    </div>
  )
}
