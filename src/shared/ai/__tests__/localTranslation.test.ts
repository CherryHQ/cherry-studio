import { describe, expect, it } from 'vitest'

import { LOCAL_TRANSLATION_MODELS, translationLanguage } from '../localTranslation'
import { VoiceModelSupport } from '../localVoice'
import { checkTranslationModel } from '../modelSuitability'

const [model] = LOCAL_TRANSLATION_MODELS

describe('languages of the translation model', () => {
  it.each([
    ['zh-CN', 'zh'],
    ['zh-Hans-SG', 'zh'],
    ['zh-TW', 'zh-Hant'],
    ['zh-HK', 'zh-Hant'],
    ['en-GB', 'en'],
    ['no', 'nb'],
    ['tl', 'fil'],
    ['kk', 'kk'],
    ['kk-Arab', 'kk-Arab'],
    ['mn-Mong', 'mn-Mong'],
    ['tlh', undefined],
    ['not a tag', undefined]
  ])('reads %s as %s', (tag, language) => {
    expect(translationLanguage(model, tag)).toBe(language)
  })

  it('finds every language it lists', () => {
    expect(Object.keys(model.languages)).toHaveLength(102)
    for (const tag of Object.keys(model.languages)) expect(translationLanguage(model, tag)).toBe(tag)
  })
})

describe('suitability of the translation model', () => {
  const supported = { support: VoiceModelSupport.Supported, model }

  it('tells measured directions from stated ones', () => {
    expect(checkTranslationModel(supported, { from: 'en-US', to: 'zh-CN' })).toEqual({ suitable: true, measured: true })
    expect(checkTranslationModel(supported, { from: 'en', to: 'zh-TW' })).toEqual({ suitable: true, measured: false })
  })

  it('rejects unknown languages and a language into itself', () => {
    const refused = { suitable: false, reasons: ['unsupported-language'] }
    expect(checkTranslationModel(supported, { from: 'tlh', to: 'en' })).toEqual(refused)
    expect(checkTranslationModel(supported, { from: 'zh-CN', to: 'zh-SG' })).toEqual(refused)
  })

  it('names the computer and the language together', () => {
    expect(
      checkTranslationModel({ support: VoiceModelSupport.UnsupportedPlatform, model }, { from: 'tlh', to: 'en' })
    ).toEqual({ suitable: false, reasons: [VoiceModelSupport.UnsupportedPlatform, 'unsupported-language'] })
  })
})
