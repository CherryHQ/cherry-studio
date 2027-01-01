import dayjs from 'dayjs'
import { Check, ChevronDown, Copy, Download, Info, Library, NotebookPen } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

const logger = loggerService.withContext('LiveInterpreterMinutes')

interface Props {
  readonly startedAt: number
  /** The minutes as Markdown. */
  readonly write: () => string
}

/** Passes minutes on: to the clipboard, a file, the notes or a knowledge base. */
export function PassOnMinutes({ startedAt, write }: Props) {
  const { t } = useTranslation()
  const { notesPath } = useNotesSettings()
  const [copied, setCopied] = useTemporaryValue(false)
  const CopyIcon = copied ? Check : Copy
  // Windows allows no colon in the name of a file.
  const name = t('interpretation.minutes.file_name', { date: dayjs(startedAt).format('YYYY-MM-DD HH-mm') })

  const attempt = async (action: () => Promise<void>, problem?: string) => {
    try {
      await action()
    } catch (error) {
      logger.error('Failed to pass minutes on', error as Error)
      if (problem) toast.error(problem)
    }
  }
  const copy = async () => {
    await navigator.clipboard.writeText(write())
    setCopied(true)
  }
  const saveFile = async () => {
    const saved = await ipcApi.request('file.save_text', { name: `${name}.md`, content: write() })
    if (saved) toast.success(t('message.save.success.title'))
  }
  const saveNote = async () => {
    const { exportContentToNotes } = await import('@renderer/services/ExportService')
    await exportContentToNotes(name, write(), notesPath)
  }
  /** People choose the base and confirm there. */
  const addToKnowledge = async () => {
    const { default: SaveToKnowledgePopup } = await import('@renderer/components/SaveToKnowledgePopup')
    const result = await SaveToKnowledgePopup.showForText(write(), {
      sourceTitle: name,
      dialogTitle: t('interpretation.minutes.knowledge'),
      hint: t('interpretation.minutes.knowledge_hint')
    })
    if (result?.success) toast.success(t('message.save.success.title'))
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => void attempt(copy, t('message.copy.failed'))}>
        <CopyIcon aria-hidden className="size-3.5" />
        {copied ? t('common.copied') : t('common.copy')}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm">
            <Download aria-hidden className="size-3.5" />
            {t('interpretation.settings.transcript.export')}
            <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuItem
            onSelect={() => void attempt(saveFile, t('interpretation.settings.transcript.export_failed'))}>
            <Download aria-hidden />
            {t('interpretation.settings.transcript.format_markdown')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {/* On the whole entry, so that the keyboard reaches it too. The exporter tells the user itself when it fails. */}
          <Tooltip content={t('interpretation.settings.transcript.notes_hint')} placement="left" asChild>
            <DropdownMenuItem onSelect={() => void attempt(saveNote)}>
              <NotebookPen aria-hidden />
              <span className="min-w-0 flex-1">{t('notes.save')}</span>
              <Info aria-hidden className="size-3.5" />
            </DropdownMenuItem>
          </Tooltip>
          <DropdownMenuItem onSelect={() => void attempt(addToKnowledge)}>
            <Library aria-hidden />
            {t('interpretation.minutes.knowledge')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
