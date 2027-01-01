import { Check } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Combobox, type ComboboxOption, Select, SelectContent, SelectItem, SelectTrigger } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { isLanguageFound, ownLanguageName, useLanguageName } from './languageNames'

/** More languages than this are searched and not read. */
const READABLE_LANGUAGES = 10

interface Props {
  /** BCP 47 tags. A few are listed in this order, many by their names. */
  readonly languages: readonly string[]
  readonly value: string
  readonly onChange: (language: string) => void
  /** What the language is for. Assistive technology reads it before the chosen language. */
  readonly label: string
  readonly size?: 'sm' | 'default'
  readonly disabled?: boolean
  /** For the button. */
  readonly className?: string
  /** For the open list. */
  readonly menuClassName?: string
  /** What the button shows. The name of the language if absent. */
  readonly children?: ReactNode
}

/** Chooses one language: from a plain menu if there are a few, and with a search field if there are many. */
export function LanguageMenu(props: Props) {
  return props.languages.length > READABLE_LANGUAGES ? <SearchableMenu {...props} /> : <PlainMenu {...props} />
}

function PlainMenu(props: Props) {
  const { languages, value, onChange, label, size, disabled, className, menuClassName, children } = props
  const nameOf = useLanguageName()
  return (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger size={size} aria-label={`${label}: ${nameOf(value)}`} className={className}>
        {children ?? nameOf(value)}
      </SelectTrigger>
      <SelectContent className={menuClassName}>
        {languages.map((tag) => (
          <SelectItem key={tag} value={tag}>
            {nameOf(tag)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function SearchableMenu(props: Props) {
  const { languages, value, onChange, label, size, disabled, className, menuClassName, children } = props
  const { t, i18n } = useTranslation()
  const nameOf = useLanguageName()
  const { compare } = new Intl.Collator(i18n.language)
  const options = languages.map((tag) => ({ value: tag, label: nameOf(tag) })).sort((a, b) => compare(a.label, b.label))

  return (
    <Combobox
      options={options}
      value={value}
      onChange={(tag) => onChange(tag as string)}
      aria-label={`${label}: ${nameOf(value)}`}
      size={size}
      disabled={disabled}
      className={className}
      popoverClassName={cn('w-(--radix-popover-trigger-width) min-w-64', menuClassName)}
      searchPlaceholder={t('common.search')}
      emptyText={t('common.no_results')}
      filterOption={(option, search) => isLanguageFound(option.value, option.label, search)}
      renderValue={() => children ?? <span className="truncate">{nameOf(value)}</span>}
      renderOption={(option) => <LanguageOption {...option} chosen={option.value === value} />}
    />
  )
}

function LanguageOption({ value, label, chosen }: ComboboxOption & { readonly chosen: boolean }) {
  const own = ownLanguageName(value)
  return (
    <>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {own !== label && (
        <span lang={value} className="max-w-1/2 shrink-0 truncate text-xs text-muted-foreground">
          {own}
        </span>
      )}
      <Check aria-hidden className={cn('size-4 shrink-0', !chosen && 'invisible')} />
    </>
  )
}
