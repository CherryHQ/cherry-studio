import { describe, expect, it } from 'vitest'

import { speechSeparator, wordsFromTokens } from '../recognizedText'

const seconds = (count: number) => Array.from({ length: count }, (_, index) => index / 10)

describe('recognised text', () => {
  it('joins the pieces of a word and keeps the time of its first piece', () => {
    // The shape the X-ASR vocabulary gives out: one character each for Chinese, pieces for English.
    const tokens = [' 我', ' 们', ' 用', ' ', 'ver', 's', 'ion', ' two', ' 。', ' 好']
    expect(wordsFromTokens(tokens, seconds(tokens.length))).toEqual([
      { text: '我', start: 0 },
      { text: '们', start: 0.1 },
      { text: '用', start: 0.2 },
      { text: ' version', start: 0.3 },
      { text: ' two。', start: 0.7 },
      { text: '好', start: 0.9 }
    ])
  })

  it('returns no words while only the beginning of a word is known', () => {
    expect(wordsFromTokens([' '], [0])).toEqual([])
    expect(wordsFromTokens([], [])).toEqual([])
  })

  it.each([
    ['你好', '世界', ''],
    ['今天', 'budget', ' '],
    ['budget', '很高', ' '],
    ['first.', 'Second', ' '],
    ['第一句。', 'Second', ''],
    ['hello', ', world', ''],
    ['', 'hello', ''],
    ['สวัสดี', 'ครับ', ''],
    ['ສະບາຍ', 'ດີ', ''],
    ['សួស្ដី', 'បង', ''],
    ['မင်္ဂလာ', 'ပါ', ''],
    ['コーヒー', 'です', ''],
    ['안녕하세요', '여러분', ' ']
  ])('separates %j and %j with %j', (before, after, separator) => {
    expect(speechSeparator(before, after)).toBe(separator)
  })
})
