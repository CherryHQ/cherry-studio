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
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import type { PendingEncodingNote } from '@renderer/services/NotesService'
import {
  decodeMarkdownNote,
  type MarkdownNoteFallbackEncodingMap,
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
  'windows-1250': 'Windows-1250'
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
  onConfirm: (encodings: MarkdownNoteFallbackEncodingMap) => void
  onCancel: () => void
}

const NoteEncodingDialog: FC<NoteEncodingDialogProps> = ({ open, files, defaultEncoding, onConfirm, onCancel }) => {
  const { t } = useTranslation()
  const [encodingsByFile, setEncodingsByFile] = useState<Record<number, MarkdownNoteLegacyEncoding>>(() =>
    Object.fromEntries(files.map((file) => [file.fileIndex, defaultEncoding]))
  )
  const [reviewedFileIndexes, setReviewedFileIndexes] = useState<Set<number>>(() =>
    files[0] ? new Set([files[0].fileIndex]) : new Set()
  )
  const [activeIndex, setActiveIndex] = useState(0)

  const activeFile = files[activeIndex] ?? files[0]
  const activeEncoding = activeFile ? (encodingsByFile[activeFile.fileIndex] ?? defaultEncoding) : defaultEncoding

  const decodedResults = useMemo(
    () =>
      files.map((file) => {
        const encoding = encodingsByFile[file.fileIndex] ?? defaultEncoding
        try {
          const text = decodeMarkdownNote(file.bytes, encoding)
          return { ok: true as const, text: text.slice(0, PREVIEW_CHAR_LIMIT) }
        } catch {
          return { ok: false as const, text: '' }
        }
      }),
    [defaultEncoding, encodingsByFile, files]
  )

  const activePreview = decodedResults[activeIndex] ?? decodedResults[0] ?? { ok: false as const, text: '' }
  const reviewedCount = files.filter((file) => reviewedFileIndexes.has(file.fileIndex)).length
  const allFilesReviewed = reviewedCount === files.length
  const allFilesValid = decodedResults.every((result) => result.ok)
  const canConfirm = allFilesReviewed && allFilesValid

  if (!activeFile) return null

  const handleSelectFile = (nextIndex: number) => {
    const nextFile = files[nextIndex]
    if (!nextFile) return
    setActiveIndex(nextIndex)
    setReviewedFileIndexes((prev) => {
      if (prev.has(nextFile.fileIndex)) return prev
      const next = new Set(prev)
      next.add(nextFile.fileIndex)
      return next
    })
  }

  const handleSelectEncoding = (encoding: MarkdownNoteLegacyEncoding) => {
    setEncodingsByFile((prev) => ({ ...prev, [activeFile.fileIndex]: encoding }))
  }

  const handleConfirm = () => {
    if (!canConfirm) return
    const confirmed: MarkdownNoteFallbackEncodingMap = {}
    for (const file of files) {
      confirmed[file.fileIndex] = encodingsByFile[file.fileIndex] ?? defaultEncoding
    }
    onConfirm(confirmed)
  }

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
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="note-encoding-file-select">{t('notes.encoding_dialog.file_label')}</Label>
                <span className="text-xs text-muted-foreground">
                  {reviewedCount}/{files.length}
                </span>
              </div>
              <Select value={String(activeIndex)} onValueChange={(value) => handleSelectFile(Number(value))}>
                <SelectTrigger id="note-encoding-file-select" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {files.map((file, index) => (
                    <SelectItem key={`${file.fileIndex}-${file.name}`} value={String(index)}>
                      {file.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <OverflowTitle title={activeFile.name}>
              <div className="truncate text-sm text-muted-foreground">{activeFile.name}</div>
            </OverflowTitle>
          )}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="note-encoding-select">{t('notes.encoding_dialog.encoding_label')}</Label>
            <Select
              value={activeEncoding}
              onValueChange={(value) => handleSelectEncoding(value as MarkdownNoteLegacyEncoding)}>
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
            {activePreview.ok ? (
              <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background-subtle p-3 font-mono text-sm text-foreground">
                {activePreview.text}
              </pre>
            ) : (
              <div className="rounded-md border border-error-border bg-error-subtle p-3 text-sm text-error-subtle-foreground">
                {t('notes.encoding_dialog.preview_error')}
              </div>
            )}
          </div>

          {files.length > 1 && !allFilesReviewed && (
            <p className="text-xs text-muted-foreground">
              {t('notes.encoding_dialog.review_all_hint', { reviewed: reviewedCount, total: files.length })}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button disabled={!canConfirm} onClick={handleConfirm}>
            {t('notes.encoding_dialog.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default NoteEncodingDialog
