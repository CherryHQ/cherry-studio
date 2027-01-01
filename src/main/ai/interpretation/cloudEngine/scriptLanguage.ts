import { scriptsOf, shareScript } from '@shared/ai/languageScripts'

const LETTERS_WITHOUT_SPACES = String.raw`[\p{sc=Hani}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}]`
const WORDS = new RegExp(String.raw`${LETTERS_WITHOUT_SPACES}|(?:(?!${LETTERS_WITHOUT_SPACES})[\p{L}\p{M}])+`, 'gu')
/** Counts a long word as several, because some languages put no spaces between words. */
const WORD_LENGTH = 6
const ENOUGH_WORDS = 4
const CLEAR_MAJORITY = 0.75

/**
 * Which of two languages a text is in, judged by its letters. Undefined while there are too few or both appear, and
 * always when the two share a script. More text never changes an answer, so a reader may decide as soon as it can.
 */
export function languageByScript(text: string, [first, second]: readonly [string, string]): string | undefined {
  if (shareScript(first, second)) return undefined
  const isFirst = anyOf(scriptsOf(first))
  const isSecond = anyOf(scriptsOf(second))
  let firstWords = 0
  let secondWords = 0
  for (const [word] of text.matchAll(WORDS)) {
    const count = Math.ceil(word.length / WORD_LENGTH)
    if (isFirst.test(word)) firstWords += count
    else if (isSecond.test(word)) secondWords += count
    const total = firstWords + secondWords
    if (total < ENOUGH_WORDS) continue
    if (firstWords / total >= CLEAR_MAJORITY) return first
    if (secondWords / total >= CLEAR_MAJORITY) return second
  }
  return undefined
}

const anyOf = (scripts: readonly string[]) =>
  new RegExp(`^[${scripts.map((script) => String.raw`\p{sc=${script}}`).join('')}]`, 'u')
