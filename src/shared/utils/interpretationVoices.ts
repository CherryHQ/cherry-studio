/** Hong Kong and Macau tag Cantonese voices as Chinese. */
const CANTONESE_REGIONS = ['HK', 'MO']

function parse(tag: string): Intl.Locale | undefined {
  try {
    return new Intl.Locale(tag).maximize()
  } catch {
    return undefined
  }
}

function spokenLanguage(tag: string): string | undefined {
  const locale = parse(tag)
  if (!locale) return undefined
  return locale.language === 'zh' && CANTONESE_REGIONS.includes(locale.region ?? '') ? 'yue' : locale.language
}

/** The tag that voices use for a language: `zh-CN` for `zh` or `zh-Hans`, `en-US` for `en`. */
export function voiceLocale(language: string): string {
  const locale = parse(language)
  if (!locale) return language
  return `${locale.language === 'yue' ? 'zh' : locale.language}-${locale.region}`
}

/** Which of a voice's locales to read a language in: the usual region first. */
export function localeToRead(language: string, locales: readonly string[]): string | undefined {
  const usual = voiceLocale(language).toLowerCase()
  const spoken = spokenLanguage(language)
  const fitting = locales.filter((locale) => spoken !== undefined && spokenLanguage(locale) === spoken)
  return fitting.find((locale) => locale.toLowerCase() === usual) ?? fitting[0]
}
