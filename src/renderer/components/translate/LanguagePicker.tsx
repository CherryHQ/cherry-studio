import type { FC } from 'react'
import { useMemo, useState } from 'react'

import { Select, SelectContent, SelectItem, SelectTrigger } from '@cherrystudio/ui'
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
    <Select value={value} onValueChange={onChange} open={open} onOpenChange={setOpen} disabled={disabled}>
      <SelectTrigger
        size="sm"
        aria-label={selectedLabel}
        className={cn(
          'flex h-8 w-full items-center justify-between gap-2 rounded-md border border-border-subtle bg-transparent px-2.5 text-sm transition-colors hover:bg-muted/30 disabled:cursor-not-allowed disabled:opacity-60 [&>svg]:size-[11px] [&>svg]:text-foreground-tertiary [&>svg]:opacity-100 [&>svg]:transition-transform',
          open && 'border-primary/40 ring-1 ring-primary/15 [&>svg]:rotate-180',
          className
        )}>
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="text-sm leading-none">{selected?.emoji ?? UNKNOWN_EMOJI}</span>
          <span className="truncate text-foreground">{selectedLabel}</span>
        </span>
      </SelectTrigger>
      <SelectContent
        align="start"
        sideOffset={0}
        className="max-h-62 w-(--radix-select-trigger-width) min-w-0 rounded-lg border-0 shadow-lg ring-1 shadow-black/10 ring-border/80 dark:shadow-2xl dark:shadow-black/50">
        {options.map((lang) => {
          const isSelected = lang.langCode === value
          const label = getLabel(lang, false) ?? lang.value
          return (
            <SelectItem
              key={lang.langCode}
              value={lang.langCode}
              textValue={label}
              className={cn(
                'flex w-full items-center gap-2 rounded-md py-1.5 pr-6 pl-2 text-left text-sm transition-[color] hover:bg-accent hover:text-foreground focus:text-foreground data-[state=checked]:text-accent-foreground [&_svg]:size-[11px]',
                isSelected ? 'text-accent-foreground' : 'text-muted-foreground'
              )}>
              <span className="inline-flex w-5 shrink-0 justify-center text-sm leading-none">{lang.emoji}</span>
              <span className="flex-1 truncate">{label}</span>
            </SelectItem>
          )
        })}
      </SelectContent>
    </Select>
  )
}

export default LanguagePicker
