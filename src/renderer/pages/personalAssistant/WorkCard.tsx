import { ArrowUpRight, Ban, CheckCircle2, CircleAlert, Clock3, FileText, LoaderCircle, PencilLine } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import MessageAttachments from '@renderer/components/chat/messages/frame/MessageAttachments'
import { useOpenFilePreviewTab } from '@renderer/components/FilePreview'
import { dataApiService } from '@renderer/data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getFileExtension } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import type { AssistantEntry, WorkArtifact, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import { WorkModelPanel } from './WorkModelPanel'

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

export function AttachmentButtons({ source, artifactScope }: { source: AttachmentSource; artifactScope?: string }) {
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
      if (!available?.some((item) => item.fileEntryId === file.fileEntryId && item.position === file.position)) {
        toast.error(t('personal_assistant.file_unavailable'))
        return
      }
      const filePath = await ipcApi.request('file.get_physical_path', { id: file.fileEntryId })
      if (requestScope === scope.current) openPreview(filePath, file.name)
    } catch {
      if (requestScope === scope.current) toast.error(t('personal_assistant.file_unavailable'))
    }
  }
  return (
    <ul className="flex flex-wrap gap-2" aria-label={t('personal_assistant.attachments')}>
      {files.map((file) => (
        <li key={file.position ?? file.fileEntryId} className="min-w-0 max-w-full">
          {'kind' in source ? (
            <MessageAttachments
              name={file.name}
              namePrefix={file.position ? `#${file.position}` : undefined}
              ext={getFileExtension(file.name)}
              onPreview={() => void open(file)}
            />
          ) : (
            <Button variant="outline" size="sm" className="max-w-full font-normal" onClick={() => void open(file)}>
              <FileText aria-hidden />
              {file.position ? <span className="font-mono text-muted-foreground">#{file.position}</span> : null}
              <span className="truncate">{file.name}</span>
            </Button>
          )}
        </li>
      ))}
    </ul>
  )
}

type WorkActions = { onContinue?: (work: WorkCardData) => void; onPreview: (workRef: string) => void }
function Status({ work }: { work: WorkCardData }) {
  const { t } = useTranslation()
  const Icon = statusIcons[work.status]
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-xs text-muted-foreground',
        work.status === 'completed' && 'text-success',
        work.status === 'failed' && 'text-error',
        work.status === 'blocked' && 'text-warning'
      )}>
      <Icon size={14} aria-hidden className={work.status === 'running' ? 'motion-safe:animate-spin' : undefined} />
      {t(workStatusKeys[work.status])}
    </span>
  )
}
function WorkContent({
  work,
  workspaceLabel,
  artifactScope,
  onContinue
}: { work: WorkCardData; workspaceLabel?: string; artifactScope?: string } & Pick<WorkActions, 'onContinue'>) {
  const { t } = useTranslation()
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Status work={work} />
        {work.owner ? (
          <>
            <span aria-hidden>·</span>
            <span className="max-w-full truncate">{work.owner}</span>
          </>
        ) : null}
        {workspaceLabel ? (
          <>
            <span aria-hidden>·</span>
            <span className="max-w-full truncate" title={workspaceLabel}>
              {workspaceLabel}
            </span>
          </>
        ) : null}
        <span aria-hidden>·</span>
        <span>{t('personal_assistant.work.revision', { revision: work.revision })}</span>
      </div>
      {work.blocker ? <p className="text-sm text-muted-foreground">{t(blockerKeys[work.blocker])}</p> : null}
      {work.missingItems?.length ? (
        <div className="space-y-1 text-sm">
          <p className="text-muted-foreground">{t('personal_assistant.work.missing_items')}</p>
          <ul
            className="list-disc ps-5 [overflow-wrap:anywhere]"
            aria-label={t('personal_assistant.work.missing_items')}>
            {work.missingItems.map((name, index) => (
              <li key={`${index}:${name}`} dir="auto">
                {name}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {work.artifacts.length ? <AttachmentButtons source={work} artifactScope={artifactScope} /> : null}
        {onContinue && work.blocker !== 'unavailable' ? (
          <Button
            variant="ghost"
            size="sm"
            className="-mr-1 ml-auto text-muted-foreground"
            onClick={() => onContinue(work)}>
            <PencilLine aria-hidden />
            {t('personal_assistant.work.continue')}
          </Button>
        ) : null}
      </div>
    </>
  )
}

export function WorkCard({
  work,
  workspaceLabel,
  reference,
  artifactScope,
  onContinue,
  onPreview
}: { work: WorkCardData; workspaceLabel?: string; reference?: string; artifactScope?: string } & WorkActions) {
  const { t } = useTranslation()
  const title = work.title || t('personal_assistant.work.placeholder')
  return (
    <article
      className="flex max-w-xl flex-col gap-2 rounded-xl border bg-card p-4 text-card-foreground"
      aria-label={reference ? `${title} ${reference}` : title}
      data-ui="personal-assistant.work-card"
      data-work-ref={work.workRef}>
      <Button
        className="h-auto min-w-0 justify-between gap-3 px-0 py-0 text-left whitespace-normal"
        variant="ghost"
        onClick={() => onPreview(work.workRef)}>
        <span className="break-words [overflow-wrap:anywhere]">
          {title} {reference ? <span className="font-mono text-xs text-muted-foreground">{reference}</span> : null}
        </span>
        <ArrowUpRight className="text-muted-foreground" aria-hidden />
      </Button>
      <WorkContent work={work} workspaceLabel={workspaceLabel} artifactScope={artifactScope} onContinue={onContinue} />
    </article>
  )
}

export function WorkDetails({
  work,
  workspaceLabel,
  reference,
  loading = false,
  artifactScope,
  onClose,
  onContinue
}: {
  work?: WorkCardData
  workspaceLabel?: string
  reference?: string
  loading?: boolean
  artifactScope?: string
  onClose: () => void
} & Pick<WorkActions, 'onContinue'>) {
  const { t } = useTranslation()
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}>
      <DialogContent
        size="compact"
        className="content-start md:right-3 md:left-auto md:h-[calc(100dvh-2rem)] md:translate-x-0">
        <DialogHeader>
          <DialogTitle className="break-words">{work?.title || t('personal_assistant.work.details')}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-baseline gap-x-2">
            {t(
              work
                ? 'personal_assistant.work.details'
                : loading
                  ? 'common.loading'
                  : 'personal_assistant.work.unavailable'
            )}
            {reference ? <span className="font-mono text-xs [overflow-wrap:anywhere]">{reference}</span> : null}
          </DialogDescription>
        </DialogHeader>
        {work ? (
          <WorkContent
            work={work}
            workspaceLabel={workspaceLabel}
            artifactScope={artifactScope}
            onContinue={onContinue}
          />
        ) : null}
        {work && work.blocker !== 'unavailable' ? (
          <WorkModelPanel key={work.workRef + ':' + work.revision} work={work} workspaceId={artifactScope} />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
