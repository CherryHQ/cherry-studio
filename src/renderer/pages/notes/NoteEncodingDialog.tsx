import { type FC, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import type { PendingEncodingNote } from '@renderer/services/NotesService'
import {
  decodeMarkdownNote,
  markdownNoteLegacyEncodings,
  type MarkdownNoteLegacyEncoding
} from '@shared/utils/markdownNotes'

const PREVIEW_CHAR_LIMIT = 2000

const ENCODING_LABELS: Record<MarkdownNoteLegacyEncoding, string> = {
  gb18030: 'GB18030 / GBK',
  big5: 'Big5',
  shift_jis: 'Shift_JIS',
  'euc-jp': 'EUC-JP',
  'euc-kr': 'EUC-KR',
  'windows-1252': 'Windows-1252',
  'windows-1251': 'Windows-1251',
  'windows-1250': 'Windows-1250',
  'iso-8859-1': 'ISO-8859-1'
}

export function getDefaultLegacyEncoding(language: string): MarkdownNoteLegacyEncoding {
  const lower = language.toLowerCase()
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk')) return 'big5'
  if (lower.startsWith('zh')) return 'gb18030'
  if (lower.startsWith('ja')) return 'shift_jis'
  if (lower.startsWith('ko')) return 'euc-kr'
  if (lower.startsWith('ru')) return 'windows-1251'
  return 'windows-1252'
}

interface NoteEncodingDialogProps {
  open: boolean
  files: PendingEncodingNote[]
  defaultEncoding: MarkdownNoteLegacyEncoding
  onConfirm: (encoding: MarkdownNoteLegacyEncoding) => void
  onCancel: () => void
}

const NoteEncodingDialog: FC<NoteEncodingDialogProps> = ({ open, files, defaultEncoding, onConfirm, onCancel }) => {
  const { t } = useTranslation()
  const [selectedEncoding, setSelectedEncoding] = useState<MarkdownNoteLegacyEncoding>(defaultEncoding)
  const [activeIndex, setActiveIndex] = useState(0)

  const activeFile = files[activeIndex] ?? files[0]

  const preview = useMemo(() => {
    if (!activeFile) return { ok: false as const, text: '' }
    try {
      const text = decodeMarkdownNote(activeFile.bytes, selectedEncoding)
      return { ok: true as const, text: text.slice(0, PREVIEW_CHAR_LIMIT) }
    } catch {
      return { ok: false as const, text: '' }
    }
  }, [activeFile, selectedEncoding])

  if (!activeFile) return null

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onCancel()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('notes.encoding_dialog.title')}</DialogTitle>
          <DialogDescription>{t('notes.encoding_dialog.description', { count: files.length })}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-2">
          {files.length > 1 ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="note-encoding-file-select">{t('notes.encoding_dialog.file_label')}</Label>
              <Select value={String(activeIndex)} onValueChange={(value) => setActiveIndex(Number(value))}>
                <SelectTrigger id="note-encoding-file-select" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {files.map((file, index) => (
                    <SelectItem key={`${file.name}-${index}`} value={String(index)}>
                      {file.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <div className="truncate text-sm text-muted-foreground" title={activeFile.name}>
              {activeFile.name}
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="note-encoding-select">{t('notes.encoding_dialog.encoding_label')}</Label>
            <Select
              value={selectedEncoding}
              onValueChange={(value) => setSelectedEncoding(value as MarkdownNoteLegacyEncoding)}>
              <SelectTrigger id="note-encoding-select" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {markdownNoteLegacyEncodings.map((encoding) => (
                  <SelectItem key={encoding} value={encoding}>
                    {ENCODING_LABELS[encoding]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>{t('notes.encoding_dialog.preview_label')}</Label>
            {preview.ok ? (
              <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background-subtle p-3 font-mono text-sm text-foreground">
                {preview.text}
              </pre>
            ) : (
              <div className="rounded-md border border-error-border bg-error-subtle p-3 text-sm text-error-subtle-foreground">
                {t('notes.encoding_dialog.preview_error')}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button disabled={!preview.ok} onClick={() => onConfirm(selectedEncoding)}>
            {t('notes.encoding_dialog.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default NoteEncodingDialog
