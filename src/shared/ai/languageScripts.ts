/** Writing systems that Unicode counts as several scripts, or as part of another one. */
const LETTERS: Record<string, readonly string[]> = {
  Hans: ['Hani'],
  Hant: ['Hani'],
  Jpan: ['Hani', 'Hira', 'Kana'],
  Kore: ['Hang']
}

/** The Unicode scripts that a language, as a BCP 47 tag, is usually written in. */
export function scriptsOf(language: string): readonly string[] {
  const { script } = new Intl.Locale(language).maximize()
  return script ? (LETTERS[script] ?? [script]) : []
}

/** Whether text in the two languages can look alike, so that a few words do not tell them apart. */
export function shareScript(a: string, b: string): boolean {
  const scripts = scriptsOf(b)
  return scriptsOf(a).some((script) => scripts.includes(script))
}
