import { describe, expect, it } from 'vitest'

import { decodeMarkdownNote, MarkdownNoteEncodingError, resolveMarkdownImportFolderPaths } from '../markdownNotes'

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

describe('resolveMarkdownImportFolderPaths', () => {
  it('separates colliding .NET and _.NET siblings deterministically regardless of input order', async () => {
    expect(await resolveMarkdownImportFolderPaths([['.NET'], ['_.NET'], ['Other']])).toEqual([
      ['_.NET1'],
      ['_.NET'],
      ['Other']
    ])
    expect(await resolveMarkdownImportFolderPaths([['_.NET'], ['.NET'], ['Other']])).toEqual([
      ['_.NET'],
      ['_.NET1'],
      ['Other']
    ])
  })

  it('preserves shared parent mapping for nested files and avoids case-insensitive collisions', async () => {
    expect(
      await resolveMarkdownImportFolderPaths([
        ['bundle', '.NET', 'sub'],
        ['bundle', '.NET', 'other'],
        ['bundle', '_.NET', 'sub'],
        ['bundle', '.net']
      ])
    ).toEqual([
      ['bundle', '_.NET1', 'sub'],
      ['bundle', '_.NET1', 'other'],
      ['bundle', '_.NET', 'sub'],
      ['bundle', '_.net2']
    ])
  })

  it('reserves generated names across Unicode spellings without rewriting the chosen names', async () => {
    expect(await resolveMarkdownImportFolderPaths([['.Cafe\u0301'], ['.Café'], ['_.CAFÉ1']])).toEqual([
      ['_.Cafe\u0301'],
      ['_.Café2'],
      ['_.CAFÉ1']
    ])
    expect(await resolveMarkdownImportFolderPaths([['.aΣ'], ['_.aσ'], ['_.aς1'], ['.ſK'], ['_.sk']])).toEqual([
      ['_.aΣ2'],
      ['_.aσ'],
      ['_.aς1'],
      ['_.ſK1'],
      ['_.sk']
    ])
  })

  it('fails only transformed subtrees that depend on an unreadable destination parent', async () => {
    const resolved = await resolveMarkdownImportFolderPaths(
      [
        ['Restricted', '.NET'],
        ['Restricted', '.NET', 'deep'],
        ['Restricted', '.Other'],
        ['Restricted', 'literal'],
        ['Healthy', '.NET'],
        []
      ],
      {
        listTargetNames: async ([parent]) => {
          if (parent === 'Restricted') throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
          return ['_.NET']
        }
      }
    )
    expect(resolved).toEqual([null, null, null, ['Restricted', 'literal'], ['Healthy', '_.NET1'], []])
  })

  it('clamps 255-byte dot-prefixed segments and deduplicates colliding truncated siblings within the byte limit', async () => {
    const encoder = new TextEncoder()
    const a = `.${'a'.repeat(253)}x`
    const b = `.${'a'.repeat(253)}y`
    const emoji = `.${'😀'.repeat(63)}z` // 1 + 252 + 1 = 254 UTF-8 bytes; prefixed becomes 255 bytes
    const emojiOverflow = `.${'😀'.repeat(63)}zz` // 255 UTF-8 bytes; prefixed overflows to 256 bytes

    const resolved = await resolveMarkdownImportFolderPaths([[a], [b], [emoji], [emojiOverflow]])
    const names = resolved.map((segments) => segments![0])

    expect(new Set(names).size).toBe(4)
    for (const name of names) {
      expect(name.startsWith('.')).toBe(false)
      expect(name.length).toBeLessThanOrEqual(255)
      expect(encoder.encode(name).length).toBeLessThanOrEqual(255)
    }
  })

  it('avoids merging transformed dot-prefixed folders into pre-existing target folders while preserving unchanged folders', async () => {
    const resolved = await resolveMarkdownImportFolderPaths([['.NET'], ['Other']], {
      listTargetNames: async () => ['_.NET', 'Other']
    })
    expect(resolved).toEqual([['_.NET1'], ['Other']])
  })
})
