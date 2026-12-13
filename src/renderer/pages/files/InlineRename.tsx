import { useEffect, useRef, useState } from 'react'

import { Input } from '@cherrystudio/ui'
import { useTimer } from '@renderer/hooks/useTimer'

export function InlineRename({
  value,
  onConfirm,
  onCancel,
  className
}: {
  value: string
  onConfirm: (v: string) => void
  onCancel: () => void
  className?: string
}) {
  const [text, setText] = useState(value)
  const ref = useRef<HTMLInputElement>(null)
  const finishedRef = useRef(false)
  const { setTimeoutTimer } = useTimer()

  useEffect(() => {
    return setTimeoutTimer(
      'inlineRenameFocus',
      () => {
        const input = ref.current
        if (!input) return

        input.focus()
        const dotIdx = value.lastIndexOf('.')
        input.setSelectionRange(0, dotIdx > 0 ? dotIdx : value.length)
      },
      0
    )
  }, [setTimeoutTimer, value])
  const finishRename = (name: string, trigger?: HTMLInputElement | null) => {
    if (finishedRef.current) return
    finishedRef.current = true
    // Enter/Escape unmount the input, dropping focus to <body>. Return it to
    // the row. Blur passes no trigger: the user (or Tab) already moved focus.
    if (trigger) {
      const row =
        trigger.closest<HTMLElement>('[data-file-entry-id]') ?? trigger.closest<HTMLElement>('[data-ui="files.row"]')
      if (row) {
        const hadTabIndex = row.hasAttribute('tabindex')
        if (!hadTabIndex) row.setAttribute('tabindex', '-1')
        requestAnimationFrame(() => {
          if (row.isConnected) row.focus({ preventScroll: true })
          if (!hadTabIndex && row.getAttribute('tabindex') === '-1') row.removeAttribute('tabindex')
        })
      }
    }
    if (name) onConfirm(name)
    else onCancel()
  }

  return (
    <Input
      ref={ref}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        // Browsers that do not set isComposing report an IME keydown as keyCode 229.
        // oxlint-disable-next-line no-deprecated
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter' && text.trim()) finishRename(text.trim(), e.currentTarget)
        if (e.key === 'Escape') finishRename('', e.currentTarget)
      }}
      onBlur={() => finishRename(text.trim())}
      className={`h-auto rounded-md border border-border bg-background py-0.5 text-xs text-foreground shadow-sm focus-visible:border-ring ${className ?? ''}`}
      onClick={(e) => e.stopPropagation()}
    />
  )
}
