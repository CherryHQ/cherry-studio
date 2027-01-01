import dayjs from 'dayjs'
import type { TFunction } from 'i18next'
import { Check, ChevronDown, Copy, Download, Info, NotebookPen } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { CONTENT_LABELS, gapText } from '@renderer/components/interpretation/captionLabels'
import { speakerName } from '@renderer/components/interpretation/captionSpeakers'
import {
  type TranscriptEntry,
  type TranscriptNames,
  transcriptText
} from '@renderer/components/interpretation/transcript'
import { transcriptMarkdown, transcriptSubtitles } from '@renderer/components/interpretation/transcriptExport'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { CaptionSpeaker } from '@shared/ai/interpretation'
import type { InterpretationCaptionContent } from '@shared/data/preference/preferenceTypes'

const logger = loggerService.withContext('LiveInterpreterTranscript')

interface TranscriptProps {
  readonly entries: readonly TranscriptEntry[]
  readonly speakers: ReadonlyMap<string, CaptionSpeaker>
}

function namesOf(t: TFunction, speakers: TranscriptProps['speakers']): TranscriptNames {
  return {
    speaker: ({ speaker }) => {
      const listed = speaker && speakers.get(speaker.id)
      return listed && speakerName(t, listed)
    },
    gap: (gap) => gapText(t, gap)
  }
}

export function CopyTranscript({ entries, speakers }: TranscriptProps) {
  const { t } = useTranslation()
  const [copied, setCopied] = useTemporaryValue(false)
  const Icon = copied ? Check : Copy

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(transcriptText(entries, namesOf(t, speakers)))
      setCopied(true)
    } catch (error) {
      logger.error('Failed to copy the transcript', error as Error)
      toast.error(t('message.copy.failed'))
    }
  }

  return (
    <Button variant="outline" size="sm" onClick={() => void copy()}>
      <Icon aria-hidden className="size-3.5" />
      {copied ? t('common.copied') : t('common.copy')}
    </Button>
  )
}

const CONTENTS = Object.keys(CONTENT_LABELS) as InterpretationCaptionContent[]

const FORMAT_LABELS = {
  srt: 'interpretation.settings.transcript.format_srt',
  md: 'interpretation.settings.transcript.format_markdown',
  txt: 'interpretation.settings.transcript.format_text'
} as const
type Format = keyof typeof FORMAT_LABELS

interface ExportTranscriptProps extends TranscriptProps {
  readonly startedAt: number
}

/** Saves the text where someone wants it: as a file, or in the notes. */
export function ExportTranscript({ startedAt, entries, speakers }: ExportTranscriptProps) {
  const { t } = useTranslation()
  const { notesPath } = useNotesSettings()
  const [content, setContent] = useState<InterpretationCaptionContent>('bilingual')
  const names = namesOf(t, speakers)
  const nameWith = (time: string) =>
    t('interpretation.settings.transcript.file_name', { date: dayjs(startedAt).format(`YYYY-MM-DD ${time}`) })
  // Windows allows no colon in the name of a file.
  const fileName = nameWith('HH-mm')

  const write: Record<Format, () => string> = {
    srt: () => transcriptSubtitles(entries, names, content),
    md: () => transcriptMarkdown(nameWith('HH:mm'), entries, names, content),
    txt: () => transcriptText(entries, names, content)
  }

  const saveFile = async (format: Format) => {
    try {
      const file = { name: `${fileName}.${format}`, content: write[format]() }
      if (await ipcApi.request('file.save_text', file)) toast.success(t('message.save.success.title'))
    } catch (error) {
      logger.error('Failed to export the transcript', error as Error)
      toast.error(t('interpretation.settings.transcript.export_failed'))
    }
  }

  const saveNote = async () => {
    try {
      const { exportContentToNotes } = await import('@renderer/services/ExportService')
      await exportContentToNotes(fileName, write.md(), notesPath)
    } catch (error) {
      // The exporter has already told the user.
      logger.error('Failed to save the transcript to the notes', error as Error)
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm">
          <Download aria-hidden className="size-3.5" />
          {t('interpretation.settings.transcript.export')}
          <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuRadioGroup
          aria-label={t('interpretation.caption.action.content')}
          value={content}
          onValueChange={(next) => setContent(next as InterpretationCaptionContent)}>
          {CONTENTS.map((value) => (
            <DropdownMenuRadioItem
              key={value}
              value={value}
              // The format is still to be chosen.
              onSelect={(event) => event.preventDefault()}>
              {t(CONTENT_LABELS[value])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {(Object.keys(FORMAT_LABELS) as Format[]).map((format) => (
            <DropdownMenuItem key={format} inset onSelect={() => void saveFile(format)}>
              {t(FORMAT_LABELS[format])}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {/* On the whole entry, so that the keyboard reaches it too. */}
        <Tooltip content={t('interpretation.settings.transcript.notes_hint')} placement="left" asChild>
          <DropdownMenuItem onSelect={() => void saveNote()}>
            <NotebookPen aria-hidden />
            <span className="min-w-0 flex-1 pl-0.5">{t('notes.save')}</span>
            <Info aria-hidden className="size-3.5" />
          </DropdownMenuItem>
        </Tooltip>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
