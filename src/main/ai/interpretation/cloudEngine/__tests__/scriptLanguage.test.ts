import { describe, expect, it } from 'vitest'

import { languageByScript, likelyLanguage } from '../scriptLanguage'

describe('languageByScript', () => {
  it.each([
    ['我们从这里开始', ['zh', 'en'], 'zh'],
    ['Let us start here', ['zh', 'en'], 'en'],
    ['我们', ['zh', 'en'], undefined],
    ['GitHub 上的那个问题', ['zh', 'en'], 'zh'],
    ['好的 okay', ['zh', 'en'], undefined],
    ['12345 —— 2027', ['zh', 'en'], undefined],
    ['안녕하세요', ['ko', 'zh'], 'ko'],
    ['สวัสดีครับวันนี้เราจะเริ่ม', ['en', 'th'], 'th'],
    ['Сегодня мы начинаем работу', ['ru', 'de'], 'ru'],
    ['Nous commençons tout de suite', ['fr', 'en'], undefined],
    ['東京へ行きます', ['ja', 'zh'], undefined]
  ] as const)('reads %s among %j as %s', (text, languages, expected) => {
    expect(languageByScript(text, languages)).toBe(expected)
  })

  it('never changes an answer when more text follows', () => {
    const text = 'GitHub Actions 的配置文件需要更新，please check it again before we merge this'
    const answers = [...text].map((_, end) => languageByScript(text.slice(0, end + 1), ['zh', 'en']))
    const decided = answers.slice(answers.findIndex((answer) => answer !== undefined))
    expect(decided.length).toBeGreaterThan(20)
    expect(new Set(decided).size).toBe(1)
  })
})

describe('likelyLanguage', () => {
  it.each([
    ['好的。', ['en', 'zh'], 'zh'],
    ['Okay.', ['zh', 'en'], 'en'],
    ['GitHub 上的', ['zh', 'en'], 'zh'],
    ['12345', ['zh', 'en'], 'zh'],
    ['Oui.', ['en', 'fr'], 'en']
  ] as const)('guesses that %s among %j is %s', (text, languages, expected) => {
    expect(likelyLanguage(text, languages)).toBe(expected)
  })
})
