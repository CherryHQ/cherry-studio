import { X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'

import type { NewUserGuide } from '../useNewUserGuide'

/** Typing, then the choices that follow the newest preset line or the newest plan, below the text of the message. */
export function NewUserGuideChoices({ guide }: { guide: NewUserGuide }) {
  const { t } = useTranslation()
  const groupRef = useRef<HTMLDivElement>(null)
  const isKeyboardChoiceRef = useRef(false)
  const { choices, isTyping } = guide
  const key = choices.map(({ id }) => id).join()

  useEffect(() => {
    if (!key || !isKeyboardChoiceRef.current) return
    isKeyboardChoiceRef.current = false
    let frame = 0
    // The list keeps a row that moved hidden until it is measured, and a hidden button takes no focus.
    const focusFirst = (triesLeft: number) => {
      const button = groupRef.current?.querySelector('button')
      button?.focus()
      if (document.activeElement !== button && triesLeft > 0)
        frame = requestAnimationFrame(() => focusFirst(triesLeft - 1))
    }
    focusFirst(30)
    return () => cancelAnimationFrame(frame)
  }, [key])

  return (
    <>
      {isTyping && (
        <div role="status" className="flex min-h-7 items-center gap-2 py-1 pl-10 text-[13px] text-muted-foreground">
          <span aria-hidden="true" className="flex items-center gap-1">
            {[0, 150, 300].map((delay) => (
              <span
                key={delay}
                className="size-1 rounded-full bg-current motion-safe:animate-pulse"
                style={{ animationDelay: `${delay}ms` }}
              />
            ))}
          </span>
          {t('agent.guide.typing')}
        </div>
      )}
      {choices.length > 0 && (
        <div
          ref={groupRef}
          role="group"
          aria-label={t('agent.guide.choices')}
          className="flex flex-wrap items-center gap-2 pt-1 pb-3 pl-10">
          {choices.map(({ id, label }) => (
            <Button
              key={id}
              type="button"
              variant="outline"
              size="sm"
              // A click made with Enter or Space has no pointer detail.
              onClick={(event) => {
                isKeyboardChoiceRef.current = event.detail === 0
                void guide.choose(id, { keepFocus: event.detail === 0 }).then((isComposerFocused) => {
                  if (isComposerFocused) isKeyboardChoiceRef.current = false
                })
              }}>
              {label}
            </Button>
          ))}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={t('common.close')}
            onClick={() => void guide.dismiss()}>
            <X />
          </Button>
        </div>
      )}
    </>
  )
}
