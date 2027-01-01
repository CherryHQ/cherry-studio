import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

function namesIn(language: string): (tag: string) => string {
  const names = new Intl.DisplayNames([language], { type: 'language', languageDisplay: 'standard' })
  return (tag) => names.of(tag) ?? tag
}

/** Language names in the language of the app. */
export function useLanguageName() {
  const { i18n } = useTranslation()
  return useMemo(() => namesIn(i18n.language), [i18n.language])
}

/** What its speakers call a language. */
export const ownLanguageName = (tag: string) => namesIn(tag)(tag)

/** Lower case without accents, so that people can search with the letters of their keyboard. */
const simplified = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

const englishName = namesIn('en')

/** Whether a search means this language, by its name in the app, its own or its English name, or its tag. */
export function isLanguageFound(tag: string, name: string, search: string): boolean {
  const wanted = simplified(search.trim())
  return [name, ownLanguageName(tag), englishName(tag), tag].some((text) => simplified(text).includes(wanted))
}
