import { describe, expect, it } from 'vitest'

import { genUiImageSource } from '../src'

describe('genUiImageSource', () => {
  it('tells URLs from file paths', () => {
    expect(genUiImageSource('https://example.com/a.png')).toEqual({ kind: 'url', url: 'https://example.com/a.png' })
    expect(genUiImageSource('./out/a.png')).toEqual({ kind: 'file', path: './out/a.png' })
    expect(genUiImageSource('~/a.png')).toEqual({ kind: 'file', path: '~/a.png' })
    expect(genUiImageSource('D:/out/a.png')).toEqual({ kind: 'file', path: 'D:/out/a.png' })
  })

  // Drawing a network path makes Windows send the user's credentials to that host. Readers strip wrapping
  // punctuation from paths, so a quote in front must not hide one.
  it.each([
    '\\\\host\\share\\a.png',
    '//host/share/a.png',
    '/\\host/a.png',
    '"\\\\host\\share\\a.png',
    ' //host/a.png'
  ])('refuses the network path %s', (src) => {
    expect(genUiImageSource(src)).toBeUndefined()
  })
})
