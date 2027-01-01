import { ArrowLeftRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { LanguageMenu } from '@renderer/components/interpretation/LanguageMenu'
import { ownLanguageName, useLanguageName } from '@renderer/components/interpretation/languageNames'
import type { InterpretationEngineInfo } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'

import { type LanguageSide, languageChoices, withLanguage } from './interpreterSetup'

/** Both languages and in which direction. */
export function usePairName() {
  const nameOf = useLanguageName()
  return ({ first, second, twoWay }: InterpretationLanguagePair) =>
    `${nameOf(first)} ${twoWay ? '⇄' : '→'} ${nameOf(second)}`
}

const SHOWN_LANGUAGES = 3

/** Names a few languages and counts many. */
export function useLanguageList() {
  const { t, i18n } = useTranslation()
  const nameOf = useLanguageName()
  return (languages: readonly string[]) =>
    languages.length > SHOWN_LANGUAGES
      ? t('interpretation.settings.language_count', { count: languages.length })
      : new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(languages.map(nameOf))
}

interface Props {
  readonly engine?: InterpretationEngineInfo
  readonly pair: InterpretationLanguagePair
  readonly disabled?: boolean
  readonly onChange: (pair: InterpretationLanguagePair) => void
}

/** Two language cards and a button between them that exchanges the languages. */
export function LanguagePairPicker({ engine, pair, disabled, onChange }: Props) {
  const { t } = useTranslation()
  const swapped = { ...pair, first: pair.second, second: pair.first }
  const card = (side: LanguageSide) => (
    <LanguageMenu
      label={t(side === 'first' ? 'interpretation.settings.first_language' : 'interpretation.settings.second_language')}
      value={pair[side]}
      languages={languageChoices(engine, pair, side)}
      disabled={disabled}
      className="h-16 min-w-0 flex-1 rounded-lg bg-background px-3 text-left @max-xs/settings:w-full @max-xs/settings:flex-none"
      onChange={(language) => onChange(withLanguage(engine, pair, side, language))}>
      <LanguageNames language={pair[side]} />
    </LanguageMenu>
  )

  return (
    <div className="flex items-center gap-1.5 @max-xs/settings:flex-col">
      {card('first')}
      <Button
        variant="ghost"
        size="icon-sm"
        className="shrink-0 rounded-full text-muted-foreground hover:text-foreground"
        disabled={disabled}
        aria-label={t('interpretation.settings.swap')}
        title={t('interpretation.settings.swap')}
        onClick={() => onChange(withLanguage(engine, swapped, 'first', swapped.first))}>
        <ArrowLeftRight className="size-4 @max-xs/settings:rotate-90" />
      </Button>
      {card('second')}
    </div>
  )
}

function LanguageNames({ language }: { readonly language: string }) {
  const nameOf = useLanguageName()
  const name = nameOf(language)
  const own = ownLanguageName(language)
  return (
    <span className="min-w-0">
      <span lang={language} className="block truncate text-base leading-6 font-medium">
        {own}
      </span>
      {name !== own && <span className="block truncate text-xs leading-4 text-muted-foreground">{name}</span>}
    </span>
  )
}
