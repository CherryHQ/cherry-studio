import { escapeRegExp } from 'es-toolkit'

import type { Sentence } from './meeting'

export const comparable = (text: string) => text.normalize('NFKC').toLowerCase()

/** Names in an alphabet end where the word ends. Chinese and Japanese put no space between words. */
export function namePattern(names: readonly string[]): RegExp {
  const words = names
    .toSorted((a, b) => b.length - a.length)
    .map((name) => {
      const text = escapeRegExp(name)
      return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(name)
        ? text
        : `(?<![\\p{L}\\p{N}])${text}(?![\\p{L}\\p{N}])`
    })
  return new RegExp(words.join('|'), 'gu')
}

export const isNamed = (name: string, sources: readonly Sentence[]) => {
  const pattern = namePattern([comparable(name)])
  return sources.some(({ said }) => said.some((text) => comparable(text).search(pattern) !== -1))
}
