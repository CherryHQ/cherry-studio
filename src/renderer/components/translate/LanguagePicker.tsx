import { Check, ChevronDown } from 'lucide-react'
import type { FC, KeyboardEvent } from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { Popover, PopoverContent, PopoverTrigger, ScrollArea } from '@cherrystudio/ui'
import { useLanguages } from '@renderer/hooks/translate'
import { cn } from '@renderer/utils/style'
import { UNKNOWN_LANG_CODE } from '@renderer/utils/translate'
import type { TranslateLangCode } from '@shared/data/preference/preferenceTypes'

type Props = {
  value: TranslateLangCode
  onChange: (value: TranslateLangCode) => void
  disabled?: boolean
  className?: string
  /** Accessible field name for the combobox, independent of the selected language. */
  label?: string
}

const UNKNOWN_EMOJI = '🏳️'

const LanguagePicker: FC<Props> = ({ value, onChange, disabled, className, label }) => {
  const { languages, getLabel, getLanguage } = useLanguages()
  const [open, setOpen] = useState(false)
  const listboxId = useId()
  const listboxRef = useRef<HTMLDivElement | null>(null)
  const [activeIndex, setActiveIndex] = useState(-1)
  const optionElementsRef = useRef(new Map<number, HTMLButtonElement>())
  const typeaheadRef = useRef({ text: '', at: 0 })

  const options = useMemo(
    () => languages?.filter((lang) => String(lang.langCode) !== UNKNOWN_LANG_CODE) ?? [],
    [languages]
  )

  const selected = getLanguage(value)
  const selectedLabel = selected ? (getLabel(selected, false) ?? selected.value) : (getLabel(null, false) ?? value)

  const optionId = (index: number) => `${listboxId}-option-${index}`

  // Opening the listbox marks the selected (else first) language active, per
  // the listbox pattern; closing resets the keyboard state.
  useEffect(() => {
    if (!open) {
      setActiveIndex(-1)
      typeaheadRef.current = { text: '', at: 0 }
      return
    }
    const selectedIndex = options.findIndex((lang) => lang.langCode === value)
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : options.length > 0 ? 0 : -1)
  }, [open, options, value])

  useEffect(() => {
    if (activeIndex < 0) return
    optionElementsRef.current.get(activeIndex)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  const handleListboxKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (options.length === 0) return
    const move = (next: number) => {
      event.preventDefault()
      setActiveIndex(next)
    }
    switch (event.key) {
      case 'ArrowDown':
        move((activeIndex + 1) % options.length)
        return
      case 'ArrowUp':
        move((activeIndex - 1 + options.length) % options.length)
        return
      case 'Home':
        move(0)
        return
      case 'End':
        move(options.length - 1)
        return
      case 'Enter':
      case ' ':
        event.preventDefault()
        if (activeIndex >= 0 && options[activeIndex]) {
          onChange(options[activeIndex].langCode)
          setOpen(false)
        }
        return
      default:
        break
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const now = Date.now()
      const buffer = now - typeaheadRef.current.at < 1000 ? typeaheadRef.current.text + event.key : event.key
      typeaheadRef.current = { text: buffer, at: now }
      const needle = buffer.toLowerCase()
      for (let step = 1; step <= options.length; step++) {
        const index = (activeIndex + step) % options.length
        const lang = options[index]
        const text = (getLabel(lang, false) ?? lang.value).toLowerCase()
        if (text.startsWith(needle)) {
          setActiveIndex(index)
          break
        }
      }
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-label={label}
          onKeyDown={(event) => {
            // Combobox pattern: ArrowDown/ArrowUp on the closed trigger open the list.
            if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              setOpen(true)
            }
          }}
          className={cn(
            'flex h-8 w-full items-center justify-between gap-2 rounded-md border border-border-subtle bg-transparent px-2.5 text-sm transition-colors hover:bg-muted/30 disabled:cursor-not-allowed disabled:opacity-60',
            open && 'border-primary/40 ring-1 ring-primary/15',
            className
          )}>
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="text-sm leading-none">{selected?.emoji ?? UNKNOWN_EMOJI}</span>
            <span className="truncate text-foreground">{selectedLabel}</span>
          </span>
          <ChevronDown
            size={11}
            className={cn('shrink-0 text-foreground-tertiary transition-transform', open && 'rotate-180')}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          listboxRef.current?.focus()
        }}
        className="w-(--radix-popover-trigger-width) rounded-md border border-border bg-popover p-1 shadow-xl">
        <ScrollArea
          className="max-h-60"
          scrollHideDelay={1000}
          viewportProps={{
            ref: listboxRef,
            id: listboxId,
            role: 'listbox',
            'aria-label': label ?? selectedLabel,
            tabIndex: -1,
            'aria-activedescendant': activeIndex >= 0 ? optionId(activeIndex) : undefined,
            onKeyDown: handleListboxKeyDown
          }}>
          {options.map((lang, index) => {
            const isSelected = lang.langCode === value
            const label = getLabel(lang, false) ?? lang.value
            return (
              <button
                key={lang.langCode}
                id={optionId(index)}
                ref={(el) => {
                  if (el) {
                    optionElementsRef.current.set(index, el)
                  } else {
                    optionElementsRef.current.delete(index)
                  }
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                tabIndex={-1}
                onClick={() => {
                  onChange(lang.langCode)
                  setOpen(false)
                }}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-[color]',
                  isSelected
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  index === activeIndex && 'bg-accent text-accent-foreground'
                )}>
                <span className="inline-flex w-5 shrink-0 justify-center text-sm leading-none">{lang.emoji}</span>
                <span className="flex-1 truncate">{label}</span>
                {isSelected && <Check size={11} className="shrink-0 text-primary" />}
              </button>
            )
          })}
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

export default LanguagePicker
