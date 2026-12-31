import type { RecognizedWord } from './protocol'

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u
const CJK_PUNCTUATION = /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20]$/u
const CLOSING_PUNCTUATION = /^[\p{Pe}\p{Pf}\p{Po}]/u
const PUNCTUATION_ONLY = /^\p{P}+$/u

/** What belongs between two pieces of recognised speech. Chinese text needs no space, other text does. */
export function speechSeparator(before: string, after: string): '' | ' ' {
  if (!before || !after || CLOSING_PUNCTUATION.test(after) || CJK_PUNCTUATION.test(before)) return ''
  return CJK.test(before.slice(-1)) && CJK.test(after[0]) ? '' : ' '
}

/**
 * Joins the recogniser's tokens into words. A token that starts with a space begins a new word, and punctuation
 * belongs to the word before it. The texts of the words, joined together, are the whole text.
 */
export function wordsFromTokens(tokens: readonly string[], times: readonly number[]): RecognizedWord[] {
  const words: { text: string; start: number }[] = []
  for (const [index, token] of tokens.entries()) {
    const text = token.trim()
    const current = words.at(-1)
    const begins = token.startsWith(' ') && !(text && PUNCTUATION_ONLY.test(text))
    if (!current || (begins && current.text)) words.push({ text, start: times[index] })
    else current.text += text
  }
  if (!words.at(-1)?.text) words.pop()
  let before = ''
  return words.map(({ text, start }) => {
    const word = { text: speechSeparator(before, text) + text, start }
    before = text
    return word
  })
}
