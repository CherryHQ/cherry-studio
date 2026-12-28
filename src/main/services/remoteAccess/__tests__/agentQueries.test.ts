import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { decodeInlineDataUrl, projectMessagePart } from '../agentQueries'

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('decodeInlineDataUrl', () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff])
  const base64 = pngBytes.toString('base64')

  it('decodes lowercase base64 data URLs', () => {
    expect(decodeInlineDataUrl(`data:image/png;base64,${base64}`)).toEqual(new Uint8Array(pngBytes))
  })

  it.each([
    ['uppercase scheme', `DATA:image/png;base64,${base64}`],
    ['mixed-case base64 parameter', `data:image/png;Base64,${base64}`],
    ['uppercase scheme and parameter', `DATA:IMAGE/PNG;charset=utf-8;BASE64,${base64}`]
  ])('decodes mixed-case data URLs same as lowercase (%s)', (_label, url) => {
    expect(decodeInlineDataUrl(url)).toEqual(new Uint8Array(pngBytes))
  })

  it('percent-decodes text payloads under mixed-case schemes', () => {
    expect(decodeInlineDataUrl('DATA:text/plain,Hello%20World')).toEqual(new TextEncoder().encode('Hello World'))
  })

  it('keeps returning undefined for non-data URLs and malformed payloads', () => {
    expect(decodeInlineDataUrl('https://example.test/a.png')).toBeUndefined()
    expect(decodeInlineDataUrl('data:image/png;base64')).toBeUndefined()
    expect(decodeInlineDataUrl('data:text/plain,%E0%A4%A')).toBeUndefined()
    expect(decodeInlineDataUrl(undefined)).toBeUndefined()
  })
})

describe('projectMessagePart for inline file data URLs', () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const base64 = pngBytes.toString('base64')

  it.each([`data:image/png;base64,${base64}`, `DATA:image/png;base64,${base64}`, `data:image/png;Base64,${base64}`])(
    'projects %s as a readable inline file with its decoded digest',
    (url) => {
      const [projected] = projectMessagePart({ type: 'file', mediaType: 'image/png', url }, 'message-1:0', 'revision-1')
      expect(projected.part).toEqual({
        partId: 'message-1:0',
        revision: 'revision-1',
        kind: 'file',
        name: 'image.png',
        ref: {
          contentId: 'message-1:0',
          revision: 'revision-1',
          byteLength: String(pngBytes.byteLength),
          mediaType: 'image/png',
          sha256: sha256(pngBytes)
        }
      })
    }
  )
})
