import { describe, expect, it } from 'vitest'

import { getFileTypeByExt } from '../fileType'

describe('getFileTypeByExt', () => {
  it('classifies .png as image', () => {
    expect(getFileTypeByExt('png')).toBe('image')
  })

  it('classifies extension regardless of leading dot', () => {
    expect(getFileTypeByExt('.png')).toBe('image')
  })

  it('classifies unknown extension as other', () => {
    expect(getFileTypeByExt('xyz123')).toBe('other')
  })

  it('classifies inherited object property names as other', () => {
    for (const ext of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(getFileTypeByExt(ext)).toBe('other')
    }
  })

  it('classifies empty string as other', () => {
    expect(getFileTypeByExt('')).toBe('other')
  })

  it('is case-insensitive', () => {
    expect(getFileTypeByExt('PNG')).toBe('image')
  })

  it('classifies common video / audio / text / document / image extensions', () => {
    expect(getFileTypeByExt('mp4')).toBe('video')
    expect(getFileTypeByExt('webm')).toBe('video')
    expect(getFileTypeByExt('ogv')).toBe('video')
    expect(getFileTypeByExt('m4v')).toBe('video')
    expect(getFileTypeByExt('ogg')).toBe('audio')
    expect(getFileTypeByExt('mp3')).toBe('audio')
    expect(getFileTypeByExt('pdf')).toBe('document')
    expect(getFileTypeByExt('jpg')).toBe('image')
  })

  it('classifies both legacy .xls and modern .xlsx as document', () => {
    expect(getFileTypeByExt('xls')).toBe('document')
    expect(getFileTypeByExt('xlsx')).toBe('document')
  })

  it('classifies C# / CSS / shell sources as text so they attach in chat', () => {
    for (const ext of ['cs', 'css', 'sh', 'bash']) {
      expect(getFileTypeByExt(ext)).toBe('text')
    }
  })

  it('classifies common configuration formats as text so they attach in chat', () => {
    for (const ext of ['conf', 'config', 'yaml', 'yml', 'toml', 'ini', 'json']) {
      expect(getFileTypeByExt(ext)).toBe('text')
    }
  })

  it('keeps binary formats as other so they stay rejected in chat', () => {
    for (const ext of ['exe', 'zip', 'dat', 'bin']) {
      expect(getFileTypeByExt(ext)).toBe('other')
    }
  })

  it('keeps AVIF/HEIC/TIFF as other so agent routing keeps its path fallback (#20030)', () => {
    // Agent multi-image counting uses its own superset (AGENT_IMAGE_EXTS);
    // the shared routing table must stay untouched so non-vision turns keep
    // the local-path fallback instead of rerouting into OCR.
    for (const ext of ['avif', 'heic', 'heif', 'tif', 'tiff']) {
      expect(getFileTypeByExt(ext)).toBe('other')
    }
  })
})
