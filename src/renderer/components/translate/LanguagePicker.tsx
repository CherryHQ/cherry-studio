import { Check, ChevronDown } from 'lucide-react'
import type { FC } from 'react'
import { useMemo, useState } from 'react'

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
}

const UNKNOWN_EMOJI = '🏳️'

const LanguagePicker: FC<Props> = ({ value, onChange, disabled, className }) => {
  const { languages, getLabel, getLanguage } = useLanguages()
  const [open, setOpen] = useState(false)

  const options = useMemo(
    () => languages?.filter((lang) => String(lang.langCode) !== UNKNOWN_LANG_CODE) ?? [],
    [languages]
  )

  const selected = getLanguage(value)
  const selectedLabel = selected ? (getLabel(selected, false) ?? selected.value) : (getLabel(null, false) ?? value)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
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
        className="w-(--radix-popover-trigger-width) rounded-md border border-border bg-popover p-0 shadow-xl">
        {/* The padding sits inside the scroller so a focused option's forced-colors outline isn't clipped. */}
        <ScrollArea
          className="max-h-62"
          scrollHideDelay={1000}
          viewportProps={{ role: 'listbox' }}
          contentProps={{ className: 'p-1' }}>
          {options.map((lang) => {
            const isSelected = lang.langCode === value
            const label = getLabel(lang, false) ?? lang.value
            return (
              <button
                key={lang.langCode}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => {
                  onChange(lang.langCode)
                  setOpen(false)
                }}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-[color] hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:outline-hidden',
                  isSelected ? 'text-accent-foreground' : 'text-muted-foreground'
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
