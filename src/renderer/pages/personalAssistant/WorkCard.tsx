import { ArrowUpRight, Ban, CheckCircle2, CircleAlert, Clock3, FileText, LoaderCircle, PencilLine } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { useOpenFilePreviewTab } from '@renderer/components/FilePreview'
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
  approval: 'personal_assistant.work.blocker.approval'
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

async function currentAttachments(source: AttachmentSource) {
  if ('kind' in source) {
    // One public reply can carry authorized files from several different work cards.
    const current = await dataApiService.get('/pa/conversation')
    return current.entries.find((entry) => entry.id === source.id)?.attachments
  }
  const current = await dataApiService.get(`/pa/works/${encodeURIComponent(source.workRef)}`)
  return current.revision === source.revision ? current.artifacts : undefined
}

export function AttachmentButtons({ source }: { source: AttachmentSource }) {
  const { t } = useTranslation()
  const files = 'kind' in source ? source.attachments : source.artifacts
  const openPreview = useOpenFilePreviewTab()
  const open = async (file: WorkArtifact) => {
    try {
      const available = await currentAttachments(source)
      if (!available?.some((item) => item.fileEntryId === file.fileEntryId && item.position === file.position)) {
        toast.error(t('personal_assistant.file_unavailable'))
        return
      }
      const filePath = await ipcApi.request('file.get_physical_path', { id: file.fileEntryId })
      openPreview(filePath, file.name)
    } catch {
      toast.error(t('personal_assistant.file_unavailable'))
    }
  }
  return (
    <ul className="flex flex-wrap gap-2" aria-label={t('personal_assistant.attachments')}>
      {files.map((file) => (
        <li key={file.position ?? file.fileEntryId} className="min-w-0 max-w-full">
          <Button variant="outline" size="sm" className="max-w-full font-normal" onClick={() => void open(file)}>
            <FileText aria-hidden />
            {file.position ? <span className="font-mono text-muted-foreground">#{file.position}</span> : null}
            <span className="truncate">{file.name}</span>
          </Button>
        </li>
      ))}
    </ul>
  )
}

type WorkActions = { onContinue: (work: WorkCardData) => void; onPreview: (workRef: string) => void }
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
  onContinue
}: { work: WorkCardData; workspaceLabel?: string } & Pick<WorkActions, 'onContinue'>) {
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
        {work.artifacts.length ? <AttachmentButtons source={work} /> : null}
        {work.blocker !== 'unavailable' ? (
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
  onContinue,
  onPreview
}: { work: WorkCardData; workspaceLabel?: string } & WorkActions) {
  const { t } = useTranslation()
  const title = work.title || t('personal_assistant.work.placeholder')
  return (
    <article
      className="flex max-w-xl flex-col gap-2 rounded-xl border bg-card p-4 text-card-foreground"
      aria-label={title}
      data-ui="personal-assistant.work-card"
      data-work-ref={work.workRef}>
      <Button
        className="h-auto min-w-0 justify-between gap-3 px-0 py-0 text-left whitespace-normal"
        variant="ghost"
        onClick={() => onPreview(work.workRef)}>
        <span className="break-words [overflow-wrap:anywhere]">{title}</span>
        <ArrowUpRight className="text-muted-foreground" aria-hidden />
      </Button>
      <WorkContent work={work} workspaceLabel={workspaceLabel} onContinue={onContinue} />
    </article>
  )
}

export function WorkDetails({
  work,
  workspaceLabel,
  onClose,
  onContinue
}: { work?: WorkCardData; workspaceLabel?: string; onClose: () => void } & Pick<WorkActions, 'onContinue'>) {
  const { t } = useTranslation()
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}>
      <DialogContent className="max-h-[80vh] overflow-auto">
        <DialogHeader>
          <DialogTitle className="break-words">{work?.title || t('personal_assistant.work.details')}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-baseline gap-x-2">
            {work ? t('personal_assistant.work.details') : t('personal_assistant.work.unavailable')}
            {work ? <span className="font-mono text-xs">#{work.workRef.slice(-8)}</span> : null}
          </DialogDescription>
        </DialogHeader>
        {work ? (
          <WorkContent
            work={work}
            workspaceLabel={workspaceLabel}
            onContinue={(item) => {
              onClose()
              onContinue(item)
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
