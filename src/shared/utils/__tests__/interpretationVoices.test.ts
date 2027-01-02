import { describe, expect, it } from 'vitest'

import { localeToRead, voiceLocale } from '../interpretationVoices'

describe('interpretationVoices', () => {
  it.each([
    ['zh', 'zh-CN'],
    ['zh-Hant', 'zh-TW'],
    ['en', 'en-US'],
    ['en-GB', 'en-GB'],
    ['yue', 'zh-HK'],
    ['ja', 'ja-JP']
  ])('names the usual voice region of %s', (language, locale) => {
    expect(voiceLocale(language)).toBe(locale)
  })

  it('prefers the usual region and otherwise takes another one of the same language', () => {
    expect(localeToRead('pt', ['pt-PT', 'pt-BR'])).toBe('pt-BR')
    expect(localeToRead('pt', ['es-ES', 'pt-PT'])).toBe('pt-PT')
    expect(localeToRead('pt', ['es-ES'])).toBeUndefined()
  })

  it('never reads Mandarin with a Cantonese voice, or the other way round', () => {
    expect(localeToRead('zh', ['zh-HK'])).toBeUndefined()
    expect(localeToRead('yue', ['zh-CN', 'zh-HK'])).toBe('zh-HK')
  })

  it('ignores a voice whose language the system names in an unknown way', () => {
    expect(localeToRead('en', ['', 'not a tag', 'en-AU'])).toBe('en-AU')
  })
})
