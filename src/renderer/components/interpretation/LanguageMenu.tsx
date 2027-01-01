import { Check } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Combobox, type ComboboxOption, Select, SelectContent, SelectItem, SelectTrigger } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { cn } from '@renderer/utils/style'

import { isLanguageFound, ownLanguageName, useLanguageName } from './languageNames'

/** More languages than this are searched and not read. */
const READABLE_LANGUAGES = 10
const COMMON_LANGUAGES = ['zh', 'en', 'ja', 'ko']
const MAX_RECENT = 5

interface Props {
  /** BCP 47 tags. A few are listed in this order, many by their names after the recent and common ones. */
  readonly languages: readonly string[]
  readonly value: string
  readonly onChange: (language: string) => void
  /** What the language is for. Assistive technology reads it before the chosen language. */
  readonly label: string
  readonly size?: 'sm' | 'default'
  readonly disabled?: boolean
  /** No language can be chosen for a moment, but the button keeps the focus. */
  readonly busy?: boolean
  /** For the button. */
  readonly className?: string
  /** For the open list. */
  readonly menuClassName?: string
  /** What the button shows. The name of the language if absent. */
  readonly children?: ReactNode
}

/** Chooses one language: from a plain menu if there are a few, and with a search field if there are many. */
export function LanguageMenu(props: Props) {
  const { languages, onChange } = props
  const [recent, setRecent] = usePersistCache('ui.interpretation.recent_languages')
  const choose = (language: string) => {
    setRecent((before) => [language, ...before.filter((tag) => tag !== language)].slice(0, MAX_RECENT))
    onChange(language)
  }
  return languages.length > READABLE_LANGUAGES ? (
    <SearchableMenu {...props} recent={recent} onChange={choose} />
  ) : (
    <PlainMenu {...props} onChange={choose} />
  )
}

function PlainMenu(props: Props) {
  const { languages, value, onChange, label, size, disabled, busy, className, menuClassName, children } = props
  const nameOf = useLanguageName()
  return (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger size={size} aria-label={`${label}: ${nameOf(value)}`} className={className}>
        {children ?? nameOf(value)}
      </SelectTrigger>
      <SelectContent className={menuClassName}>
        {languages.map((tag) => (
          <SelectItem key={tag} value={tag} disabled={busy}>
            {nameOf(tag)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function SearchableMenu({ recent, ...props }: Props & { readonly recent: readonly string[] }) {
  const { languages, value, onChange, label, size, disabled, busy, className, menuClassName, children } = props
  const { t, i18n } = useTranslation()
  const nameOf = useLanguageName()
  const { compare } = new Intl.Collator(i18n.language)
  const byName = languages
    .map((tag) => ({ value: tag, label: nameOf(tag), disabled: busy }))
    .sort((a, b) => compare(a.label, b.label))
  const first = new Set([...recent, value, ...COMMON_LANGUAGES])
  const options = [
    ...[...first].flatMap((tag) => byName.find((option) => option.value === tag) ?? []),
    ...byName.filter((option) => !first.has(option.value))
  ]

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
