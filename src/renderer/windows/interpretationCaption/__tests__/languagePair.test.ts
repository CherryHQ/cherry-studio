import { describe, expect, it } from 'vitest'

import { chooseLanguage, directionsOf, type LanguagePair, pairOf } from '../languagePair'

const directions = (list: string) =>
  list.split(' ').map((direction) => {
    const [source, target] = direction.split('>')
    return { source, target }
  })
const read = (pair: LanguagePair) =>
  directionsOf(pair)
    .map(({ source, target }) => `${source}>${target}`)
    .join(' ')
const SUPPORTED = directions('en>zh zh>en ja>zh en>fr fr>en')

describe('chooseLanguage', () => {
  it.each([
    ['keeps the other language when the two can be combined', 'en>zh', 'source', 'ja', 'ja>zh'],
    ['swaps when the other side is chosen', 'en>zh', 'source', 'zh', 'zh>en'],
    ['swaps from the target side as well', 'en>fr', 'target', 'en', 'fr>en'],
    ['changes the other language when the two cannot be combined', 'ja>zh', 'target', 'fr', 'en>fr'],
    ['finds a partner when swapping is not possible', 'ja>zh', 'source', 'zh', 'zh>en'],
    ['keeps both directions', 'en>zh zh>en', 'target', 'fr', 'en>fr fr>en'],
    ['gives up the second direction when the engine has none', 'en>zh zh>en', 'source', 'ja', 'ja>zh']
  ] as const)('%s', (_, before, side, language, after) => {
    const chosen = chooseLanguage(SUPPORTED, pairOf(directions(before)), side, language)
    expect(read(chosen)).toBe(after)
    for (const direction of directionsOf(chosen)) expect(SUPPORTED).toContainEqual(direction)
  })
})
