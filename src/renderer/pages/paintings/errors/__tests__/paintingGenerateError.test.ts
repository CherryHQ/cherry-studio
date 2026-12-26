import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import enUs from '@renderer/i18n/locales/en-us.json'
import jaJp from '@renderer/i18n/locales/ja-jp.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'
import i18n, { initI18n } from '@renderer/i18n/resolver'

import { createPaintingGenerateError, translatePaintingGenerateError } from '../paintingGenerateError'

describe('translatePaintingGenerateError', () => {
  const key = 'paintings.input_image_pixel_limit_exceeded'
  const rawMessage = 'Input image exceeds pixel limit'
  let originalLanguage: string

  beforeAll(async () => {
    await initI18n()
    originalLanguage = i18n.language
  })

  afterAll(async () => {
    await i18n.changeLanguage(originalLanguage)
  })

  it.each<[string, Record<string, string>]>([
    ['zh-CN', zhCn],
    ['en-US', enUs],
    ['ja-JP', jaJp]
  ])('uses the %s catalog for local pixel-limit guidance', async (language, catalog) => {
    await i18n.changeLanguage(language)
    const message = translatePaintingGenerateError(createPaintingGenerateError('INPUT_IMAGE_PIXEL_LIMIT_EXCEEDED'))

    expect(message).toBe(catalog[key])
    expect(message).not.toBe(key)
    expect(message).not.toBe(rawMessage)
  })

  it('keeps the remote pixel-limit message in the Chinese UI', async () => {
    await i18n.changeLanguage('zh-CN')
    const error = createPaintingGenerateError('REMOTE_ERROR', { message: rawMessage })

    expect(translatePaintingGenerateError(error)).toBe(rawMessage)
  })
})
