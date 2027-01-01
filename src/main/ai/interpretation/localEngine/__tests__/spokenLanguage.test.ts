import { describe, expect, it } from 'vitest'

import { spokenLanguage } from '../spokenLanguage'

describe('the language of recognised words', () => {
  it.each([
    ['我们用 GitHub 吧', 'zh'],
    ['OK 好', 'en'],
    ['the word 人 means people', 'en']
  ])('takes %s for %s', (text, language) => {
    expect(spokenLanguage(text)).toBe(language)
  })
})
