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
export function languageByScript(text: string, languages: readonly [string, string]): string | undefined {
  for (const [first, second] of countWords(text, languages)) {
    const total = first + second
    if (total < ENOUGH_WORDS) continue
    if (first / total >= CLEAR_MAJORITY) return languages[0]
    if (second / total >= CLEAR_MAJORITY) return languages[1]
  }
  return undefined
}

/** The best guess from the same letters, for a text that is over or that nobody has to be sure about yet. */
export function likelyLanguage(text: string, languages: readonly [string, string]): string {
  const [first, second] = countWords(text, languages).at(-1) ?? [0, 0]
  return second > first ? languages[1] : languages[0]
}

/** How many words of each language there are so far, after each word. */
function countWords(text: string, [first, second]: readonly [string, string]): (readonly [number, number])[] {
  if (shareScript(first, second)) return []
  const isFirst = anyOf(scriptsOf(first))
  const isSecond = anyOf(scriptsOf(second))
  let firstWords = 0
  let secondWords = 0
  return Array.from(text.matchAll(WORDS), ([word]) => {
    const count = Math.ceil(word.length / WORD_LENGTH)
    if (isFirst.test(word)) firstWords += count
    else if (isSecond.test(word)) secondWords += count
    return [firstWords, secondWords] as const
  })
}

const anyOf = (scripts: readonly string[]) =>
  new RegExp(`^[${scripts.map((script) => String.raw`\p{sc=${script}}`).join('')}]`, 'u')
