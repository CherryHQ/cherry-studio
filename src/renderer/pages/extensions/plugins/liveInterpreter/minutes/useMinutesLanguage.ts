import type { TFunction } from 'i18next'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { appLanguageOptions } from '@renderer/i18n/languages'
import { defaultLanguage } from '@shared/utils/languages'

/** The closest language that Cherry Studio has words in: `zh` and `zh-CN` are the same here. */
export function wordsFor(language: string): string {
  const known = appLanguageOptions.map(({ value }) => value)
  const { language: base, script } = new Intl.Locale(language).maximize()
  return (
    known.find((value) => value === language) ??
    known.find((value) => {
      const candidate = new Intl.Locale(value).maximize()
      return candidate.language === base && candidate.script === script
    }) ??
    defaultLanguage
  )
}

/** Headings belong to the minutes and are in their language. Undefined until the words are loaded. */
export function useMinutesLanguage(language: string): TFunction | undefined {
  const { i18n } = useTranslation()
  const words = wordsFor(language)
  const subscribe = useCallback(
    (onChange: () => void) => {
      i18n.on('loaded', onChange)
      return () => i18n.off('loaded', onChange)
    },
    [i18n]
  )
  // `loadLanguages` resolves at once for whoever asks second, although the words are still on their way.
  const loaded = useSyncExternalStore(subscribe, () => i18n.hasLoadedNamespace('translation', { lng: words }))
  useEffect(() => {
    if (!loaded) void i18n.loadLanguages(words)
  }, [i18n, words, loaded])
  return loaded ? i18n.getFixedT(words) : undefined
}
