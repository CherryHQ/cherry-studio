const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

/** The recogniser does not say which of its two languages it heard. */
export function spokenLanguage(text: string): 'zh' | 'en' {
  return count(text, /\p{Script=Han}/gu) > count(text, /[a-z'’]+/gi) ? 'zh' : 'en'
}
