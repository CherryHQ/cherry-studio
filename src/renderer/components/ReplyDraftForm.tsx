import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Textarea } from '@cherrystudio/ui'
import type { ComposerReplyQuote } from '@renderer/services/ComposerReplyDraftService'

interface ReplyDraftFormProps {
  quote: ComposerReplyQuote
  initialText?: string
  saveDisabled?: boolean
  onSave: (text: string) => boolean
  onCancel: () => void
  onLocate?: (sourceMessageId: string) => void
}

/**
 * Shared editor for a reply draft: the selection toolbar opens it on a new reply,
 * and a reply composer token reopens it with its saved text.
 */
export function ReplyDraftForm({
  quote,
  initialText = '',
  saveDisabled = false,
  onSave,
  onCancel,
  onLocate
}: ReplyDraftFormProps) {
  const { t } = useTranslation()
  const [text, setText] = useState(initialText)
  const focusInput = useCallback((element: HTMLTextAreaElement | null) => {
    element?.focus({ preventScroll: true })
  }, [])
  const canSave = !saveDisabled && Boolean(text.trim())
  const sourceMessageId = quote.sourceMessageId

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSave) onSave(text)
      }}>
      <blockquote className="rounded-e-md border-primary border-s-2 bg-muted text-muted-foreground text-sm">
        {sourceMessageId && onLocate ? (
          <Button
            type="button"
            variant="ghost"
            aria-label={t('chat.input.locate_editing_message')}
            className="block h-auto w-full rounded-s-none px-3 py-2 text-start whitespace-normal"
            onClick={() => onLocate(sourceMessageId)}>
            <span className="line-clamp-3 whitespace-pre-wrap break-words">{quote.selectedText}</span>
          </Button>
        ) : (
          <div className="line-clamp-3 whitespace-pre-wrap break-words px-3 py-2">{quote.selectedText}</div>
        )}
      </blockquote>
      <Textarea.Input
        ref={focusInput}
        aria-label={t('chat.message.reply')}
        placeholder={t('chat.message.reply')}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex justify-end gap-1">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" size="sm" disabled={!canSave}>
          {t('common.save')}
        </Button>
      </div>
    </form>
  )
}
