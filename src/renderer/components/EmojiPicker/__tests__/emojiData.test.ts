import koreanRecords from 'emoji-picker-element-data/ko/cldr/data.json'
import { afterEach, expect, it, vi } from 'vitest'

import { convertEmojiRecords, loadEmojiData } from '../emojiData'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('makes emojis searchable by Korean names and keywords when Korean is selected', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/ko/cldr/data.json')) return new Response(null, { status: 404 })
    return Response.json(koreanRecords)
  })

  const data = await loadEmojiData('ko-KR')
  const smile = data.emojis.smileys_people.find((emoji) => emoji.u === '1f600')

  expect(smile?.n).toEqual(expect.arrayContaining(['활짝 웃는 얼굴', '미소', '웃음']))
})

it('filters restricted flags from localized picker data while retaining other flags', () => {
  const flagIds = convertEmojiRecords(koreanRecords).emojis.flags.map(({ u }) => u)

  expect(flagIds).not.toContain('1f1f9-1f1fc')
  expect(flagIds).toContain('1f1f0-1f1f7')
})
