import { describe, expect, it } from 'vitest'

import { decodeMarkdownNote, MarkdownNoteEncodingError } from '../markdownNotes'

function encodeUtf16(text: string, bigEndian = false): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2)
  bytes[0] = bigEndian ? 0xfe : 0xff
  bytes[1] = bigEndian ? 0xff : 0xfe
  for (let index = 0; index < text.length; index++) {
    const codeUnit = text.charCodeAt(index)
    const offset = 2 + index * 2
    bytes[offset] = bigEndian ? codeUnit >> 8 : codeUnit & 0xff
    bytes[offset + 1] = bigEndian ? codeUnit & 0xff : codeUnit >> 8
  }
  return bytes
}

describe('decodeMarkdownNote', () => {
  it('decodes UTF-8 and BOM-marked UTF-16 losslessly without a fallback encoding', () => {
    const text = '# Notes\r\nHello 世界'
    const encoder = new TextEncoder()
    expect(decodeMarkdownNote(encoder.encode(text))).toBe(text)
    expect(decodeMarkdownNote(encoder.encode('\uFEFF' + text))).toBe(text)
    expect(decodeMarkdownNote(encodeUtf16(text, false))).toBe(text)
    expect(decodeMarkdownNote(encodeUtf16(text, true))).toBe(text)
  })

  it('rejects unverified legacy GBK and Windows-1252 bytes unless an explicit encoding is supplied', () => {
    const shortGbk = Uint8Array.from([0x23, 0x20, 0xcf, 0xee, 0xc4, 0xbf, 0x0a])
    const mixedGbk = Uint8Array.from([
      0x23, 0x23, 0x20, 0x52, 0x65, 0x6e, 0x64, 0x65, 0x72, 0x65, 0x72, 0x20, 0xcf, 0xfb, 0xb7, 0xd1, 0xd5, 0xdf
    ])
    const frenchWin1252 = Uint8Array.from([
      0x23, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x0a, 0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x20, 0x64, 0x75, 0x20, 0x70, 0x72,
      0x6f, 0x6a, 0x65, 0x74, 0x20, 0x3a, 0x20, 0x63, 0x6f, 0xfb, 0x74, 0x20, 0x70, 0x72, 0xe9, 0x76, 0x75, 0x2c, 0x20,
      0x32, 0x30, 0x20, 0x80, 0x2e
    ])

    expect(() => decodeMarkdownNote(shortGbk)).toThrow(MarkdownNoteEncodingError)
    expect(() => decodeMarkdownNote(mixedGbk)).toThrow(MarkdownNoteEncodingError)
    expect(() => decodeMarkdownNote(frenchWin1252)).toThrow(MarkdownNoteEncodingError)

    expect(decodeMarkdownNote(shortGbk, 'gb18030')).toBe('# 项目\n')
    expect(decodeMarkdownNote(mixedGbk, 'gb18030')).toBe('## Renderer 消费者')
    expect(decodeMarkdownNote(frenchWin1252, 'windows-1252')).toBe('# Café\nRésumé du projet : coût prévu, 20 €.')
  })

  it('decodes Windows-1252 C1 bytes explicitly and rejects the duplicate iso-8859-1 label', () => {
    const ellipsisWin1252 = Uint8Array.from([0x23, 0x20, 0x85])
    expect(decodeMarkdownNote(ellipsisWin1252, 'windows-1252')).toBe('# \u2026')
    expect(() => decodeMarkdownNote(ellipsisWin1252, 'iso-8859-1' as never)).toThrow(MarkdownNoteEncodingError)
  })

  it('rejects truncated UTF-16 and NUL bytes even when a fallback encoding is provided', () => {
    const truncatedUtf16 = Uint8Array.from([0xff, 0xfe, 0x41])
    const nulBytes = Uint8Array.from([0x23, 0x20, 0x00, 0xcf, 0xee])

    expect(() => decodeMarkdownNote(truncatedUtf16, 'gb18030')).toThrow()
    expect(() => decodeMarkdownNote(truncatedUtf16)).not.toThrow(MarkdownNoteEncodingError)
    expect(() => decodeMarkdownNote(nulBytes, 'gb18030')).toThrow('Unexpected NUL in Markdown note')
  })
})
