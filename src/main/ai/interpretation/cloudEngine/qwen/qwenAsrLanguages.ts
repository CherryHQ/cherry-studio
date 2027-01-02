/** Languages that can be named in advance, as BCP 47. Others are recognised too, but nobody can ask for them. */
export const QWEN_ASR_LANGUAGES: readonly string[] =
  'zh en ja ko vi th id ms fil hi ar fr de es pt ru it nl sv da fi nb el pl cs hu ro bg hr sk'.split(' ')

/** Codes of the service that differ from ours. */
const CODES: readonly (readonly [string, string])[] = [
  ['fil', 'tl'],
  ['nb', 'no']
]

export const toQwenLanguage = (language: string): string => CODES.find(([ours]) => ours === language)?.[1] ?? language

/** Undefined when the service is not sure. */
export function fromQwenLanguage(code?: string | null): string | undefined {
  if (!code || !/^[a-z]{2,3}$/.test(code)) return undefined
  return CODES.find(([, theirs]) => theirs === code)?.[0] ?? code
}
