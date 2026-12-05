import iconv from 'iconv-lite'
import { describe, expect, it } from 'vitest'

import { decodeMarkdownNote, MarkdownNoteEncodingError } from '../markdownNotes'

describe('decodeMarkdownNote', () => {
  it('decodes UTF-8 and BOM-marked UTF-16 losslessly without a fallback encoding', () => {
    const text = '# Notes\r\nHello 世界'
    expect(decodeMarkdownNote(Buffer.from(text, 'utf8'))).toBe(text)
    expect(decodeMarkdownNote(Buffer.from('\uFEFF' + text, 'utf8'))).toBe(text)
    expect(decodeMarkdownNote(Buffer.from('\uFEFF' + text, 'utf16le'))).toBe(text)
    expect(decodeMarkdownNote(Buffer.from('\uFEFF' + text, 'utf16le').swap16())).toBe(text)
  })

  it('rejects unverified legacy GBK and Windows-1252 bytes unless an explicit encoding is supplied', () => {
    const shortGbk = Uint8Array.from([0x23, 0x20, 0xcf, 0xee, 0xc4, 0xbf, 0x0a])
    const mixedGbk = Uint8Array.from([
      0x23, 0x23, 0x20, 0x52, 0x65, 0x6e, 0x64, 0x65, 0x72, 0x65, 0x72, 0x20, 0xcf, 0xfb, 0xb7, 0xd1, 0xd5, 0xdf
    ])
    const frenchWin1252 = Uint8Array.from(iconv.encode('# Café\nRésumé du projet : coût prévu, 20 €.', 'windows-1252'))

    expect(() => decodeMarkdownNote(shortGbk)).toThrow(MarkdownNoteEncodingError)
    expect(() => decodeMarkdownNote(mixedGbk)).toThrow(MarkdownNoteEncodingError)
    expect(() => decodeMarkdownNote(frenchWin1252)).toThrow(MarkdownNoteEncodingError)

    expect(decodeMarkdownNote(shortGbk, 'gb18030')).toBe('# 项目\n')
    expect(decodeMarkdownNote(mixedGbk, 'gb18030')).toBe('## Renderer 消费者')
    expect(decodeMarkdownNote(frenchWin1252, 'windows-1252')).toBe('# Café\nRésumé du projet : coût prévu, 20 €.')
  })

  it('rejects truncated UTF-16 and NUL bytes even when a fallback encoding is provided', () => {
    const truncatedUtf16 = Uint8Array.from([0xff, 0xfe, 0x41])
    const nulBytes = Uint8Array.from([0x23, 0x20, 0x00, 0xcf, 0xee])

    expect(() => decodeMarkdownNote(truncatedUtf16, 'gb18030')).toThrow()
    expect(() => decodeMarkdownNote(truncatedUtf16)).not.toThrow(MarkdownNoteEncodingError)
    expect(() => decodeMarkdownNote(nulBytes, 'gb18030')).toThrow('Unexpected NUL in Markdown note')
  })
})
