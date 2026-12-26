import { describe, expect, it } from 'vitest'

import {
  imageUrlScheme,
  isUsableDeclaredBase64Image,
  isUsableToolResultImageData,
  normalizeImageUrlForOpenAIWire,
  sniffBase64ImageMime
} from '../imageUrl'

// 1x1 PNG / JPEG / GIF / WebP payloads (magic bytes only matter here).
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAAhQGAhKmMIQAAAABJRU5ErkJggg=='
const JPEG = '/9j/4AAQSkZJRgABAQAAAABkYkNONE9zAAo='
const GIF = 'R0lGODlhAQABAIAAAP///////yH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=='
const WEBP = 'UklGRiQAAABXRUJQVlA4IAEAAAA='
const AVIF = 'AAAAGGZ0eXBhdmlm'
const HEIC = 'AAAAGGZ0eXBoZWlj'
const ICO = 'AAABAAEA'
const HELLO = 'aGVsbG8='

describe('imageUrlScheme', () => {
  it.each([
    ['data:image/png;base64,AAAA', 'data:'],
    ['DATA:image/png;base64,AAAA', 'data:'],
    ['https://example.com/x.png', 'https:'],
    ['http://127.0.0.1:8000/x.png', 'http:'],
    ['file:///tmp/x.png', 'file:'],
    ['cherry-media://image/abc', 'cherry-media:'],
    ['C:\\shots\\a.png', 'c:']
  ])('parses the scheme of %j', (url, scheme) => {
    expect(imageUrlScheme(url)).toBe(scheme)
  })

  it.each([[''], ['AQID'], ['/tmp/x.png'], ['  ']])('returns undefined for scheme-less %j', (url) => {
    expect(imageUrlScheme(url)).toBeUndefined()
  })
})

describe('sniffBase64ImageMime', () => {
  it.each([
    [PNG, 'image/png'],
    [JPEG, 'image/jpeg'],
    [GIF, 'image/gif'],
    [WEBP, 'image/webp'],
    [AVIF, 'image/avif'],
    [HEIC, 'image/heic'],
    [ICO, 'image/x-icon']
  ])('sniffs image magic bytes', (data, mime) => {
    expect(sniffBase64ImageMime(data)).toBe(mime)
  })

  it.each([[undefined], [null], [123], [''], ['   '], ['not-base64!!!'], ['aGVsbG8gd29ybGQ=']])(
    'rejects %j',
    (value) => {
      expect(sniffBase64ImageMime(value)).toBeUndefined()
    }
  )
})

describe('isUsableDeclaredBase64Image', () => {
  it.each([
    [PNG, 'image/png'],
    [JPEG, 'image/png'],
    [AVIF, 'image/avif'],
    [HEIC, 'image/heic'],
    ['AAAA', 'image/x-custom'],
    ['AAAA', undefined]
  ])('accepts %j under declared type %j', (data, mime) => {
    expect(isUsableDeclaredBase64Image(data, mime)).toBe(true)
  })

  it.each([
    [HELLO, 'image/png'],
    ['AAAA', 'image/png'],
    ['not base64!!!', 'image/jpeg']
  ])('rejects %j under declared type %j', (data, mime) => {
    expect(isUsableDeclaredBase64Image(data, mime)).toBe(false)
  })
})

describe('isUsableToolResultImageData', () => {
  it.each([[PNG], [`data:image/png;base64,${PNG}`], ['https://example.com/x.png']])('accepts %j', (data) => {
    expect(isUsableToolResultImageData(data)).toBe(true)
  })

  it('accepts unpadded base64 alphabet (SDK decoders tolerate it; the wire layer re-checks)', () => {
    expect(isUsableToolResultImageData('BASE64')).toBe(true)
  })

  it.each([[undefined], [null], [123], [''], ['   '], ['cherry-media://image/abc'], ['C:\\shots\\a.png'], ['!!!']])(
    'rejects %j',
    (data) => {
      expect(isUsableToolResultImageData(data)).toBe(false)
    }
  )

  it.each([['file:///tmp/x.png'], ['data:image/png;base64'], ['data:image/png;base64,!!!']])(
    'rejects %j that would throw during SDK prompt preparation before the wire transform runs',
    (data) => {
      expect(isUsableToolResultImageData(data)).toBe(false)
    }
  )

  it('rejects a data: payload labeled image/png whose bytes are not an image', () => {
    expect(isUsableToolResultImageData(`data:image/png;base64,${HELLO}`)).toBe(false)
    expect(isUsableToolResultImageData('data:image/png;base64,AAAA')).toBe(false)
  })
})

describe('normalizeImageUrlForOpenAIWire', () => {
  it.each([
    [`data:image/png;base64,${PNG}`, 'keep', undefined],
    [`data:image/png;base64,${JPEG}`, 'keep', undefined],
    [`data:image/avif;base64,${AVIF}`, 'keep', undefined],
    ['data:image/x-custom;base64,AAAA', 'keep', undefined],
    ['data:image/svg+xml,<svg></svg>', 'keep', undefined],
    ['https://example.com/x.png', 'keep', undefined],
    ['http://127.0.0.1:8000/x.png', 'keep', undefined],
    ['file:///tmp/x.png', 'keep', undefined]
  ])('keeps provider-accepted %j', (url, kind) => {
    expect(normalizeImageUrlForOpenAIWire(url)).toEqual({ kind })
  })

  it('wraps scheme-less base64 image bytes as a data URL', () => {
    expect(normalizeImageUrlForOpenAIWire(PNG)).toEqual({ kind: 'dataUrl', url: `data:image/png;base64,${PNG}` })
    expect(normalizeImageUrlForOpenAIWire(JPEG)).toEqual({
      kind: 'dataUrl',
      url: expect.stringMatching(/^data:image\/jpeg;base64,/)
    })
  })

  it.each([[''], ['   '], [undefined], [null], [123]])('drops %j', (url) => {
    expect(normalizeImageUrlForOpenAIWire(url)).toEqual({ kind: 'drop' })
  })

  it.each([['cherry-media://image/abc'], ['C:\\shots\\a.png'], ['/tmp/x.png'], ['aGVsbG8gd29ybGQ=']])(
    'drops unprovable %j instead of emitting a URL vLLM rejects',
    (url) => {
      expect(normalizeImageUrlForOpenAIWire(url)).toEqual({ kind: 'drop' })
    }
  )

  it.each([
    ['data:image/png;base64,!!!'],
    ['data:image/png;base64,cherry-media://image/abc'],
    [`data:image/png;base64,data:image/png;base64,${PNG}`],
    [`data:image/png;base64,${HELLO}`],
    ['data:image/png;base64,AAAA']
  ])('drops malformed or mislabeled base64 data: payloads like %j', (url) => {
    expect(normalizeImageUrlForOpenAIWire(url)).toEqual({ kind: 'drop' })
  })

  it('canonicalizes a spaced data: payload to its compact form instead of keeping the original', () => {
    const spaced = `data:image/png;base64,${PNG.slice(0, 8)} ${PNG.slice(8)}`
    expect(normalizeImageUrlForOpenAIWire(spaced)).toEqual({
      kind: 'dataUrl',
      url: `data:image/png;base64,${PNG}`
    })
  })
})
