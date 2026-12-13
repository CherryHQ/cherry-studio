import { describe, expect, it } from 'vitest'

import {
  isValidPosixFileName,
  isValidWindowsFileName,
  sanitizeFilename,
  validateFileName,
  validateRenamedFileName
} from '../filename'
import { isValidPosixFileName, isValidWindowsFileName, sanitizeFilename, validateFileName } from '../filename'

describe('Windows device names with superscript digits', () => {
  it.each(['COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³'])('recognizes %s with an extension', (device) => {
    const name = `${device}.txt`

    expect(isValidWindowsFileName(name)).toBe(false)
    expect(validateFileName(name, 'win32').valid).toBe(false)
    expect(isValidPosixFileName(name)).toBe(true)
    expect(sanitizeFilename(name)).toBe('_.txt')
  })

  it('preserves a name when a superscript digit is outside the reserved set', () => {
    expect(validateFileName('COM⁴.txt', 'win32').valid).toBe(true)
    expect(sanitizeFilename('COM⁴.txt')).toBe('COM⁴.txt')
  })
})

describe('sanitizeFilename', () => {
  it('replaces forbidden characters with underscore by default', () => {
    expect(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j')
  })

  it('uses caller-provided replacement string', () => {
    expect(sanitizeFilename('a/b', '-')).toBe('a-b')
  })

  it('preserves valid characters unchanged', () => {
    expect(sanitizeFilename('hello world.txt')).toBe('hello world.txt')
  })

  it('preserves Unicode letters / digits', () => {
    expect(sanitizeFilename('文档2026.txt')).toBe('文档2026.txt')
  })

  it('replaces all forbidden characters in a string of only-forbidden chars', () => {
    expect(sanitizeFilename('///')).toBe('___')
  })

  it('replaces Windows reserved-name prefixes while preserving the trailing dot+ext', () => {
    expect(sanitizeFilename('CON.txt')).toBe('_.txt')
    expect(sanitizeFilename('PRN')).toBe('_')
    expect(sanitizeFilename('COM1.log')).toBe('_.log')
  })

  it.each(['CON ', 'lpt9   ', `AUX${' '.repeat(252)}suffix`])(
    'avoids a Windows device name after trimming %j',
    (name) => {
      const sanitized = sanitizeFilename(name)

      expect(sanitized).toBe('untitled')
      expect(validateFileName(sanitized, 'win32').valid).toBe(true)
    }
  )

  it('trims trailing whitespace and dots (Windows convention)', () => {
    expect(sanitizeFilename('hello.')).toBe('hello')
    expect(sanitizeFilename('hello  ')).toBe('hello')
    expect(sanitizeFilename('hello. .')).toBe('hello')
  })

  it('truncates to 255 characters', () => {
    const long = 'a'.repeat(300)
    const result = sanitizeFilename(long)
    expect(result.length).toBe(255)
  })

  it('trims trailing whitespace exposed by truncation', () => {
    // A space sits exactly at the 255-char cut: pre-fix left it as the final
    // character, producing a Windows-illegal name ending in whitespace.
    const name = 'x'.repeat(254) + ' ' + 'y'.repeat(50)
    const result = sanitizeFilename(name)
    expect(result).toBe('x'.repeat(254))
    expect(result.endsWith(' ')).toBe(false)
  })

  it('trims trailing dot exposed by truncation', () => {
    const name = 'x'.repeat(254) + '.' + 'y'.repeat(50)
    const result = sanitizeFilename(name)
    expect(result).toBe('x'.repeat(254))
    expect(result.endsWith('.')).toBe(false)
  })

  it('returns "untitled" when every character was sanitised away', () => {
    expect(sanitizeFilename('...')).toBe('untitled')
    expect(sanitizeFilename('   ')).toBe('untitled')
  })

  it('returns the empty string for empty input (distinct from the all-sanitised case)', () => {
    expect(sanitizeFilename('')).toBe('')
  })

  it('replaces ASCII control characters (0x00-0x1f)', () => {
    expect(sanitizeFilename('foo\x01bar\x1fbaz')).toBe('foo_bar_baz')
  })
})

describe('validateFileName', () => {
  it('rejects empty filename', () => {
    expect(validateFileName('')).toEqual({ valid: false, error: expect.stringMatching(/empty/i) })
  })

  it('rejects filename with null byte', () => {
    expect(validateFileName('foo\0bar')).toEqual({ valid: false, error: expect.stringMatching(/null/i) })
  })

  it('rejects filename longer than 255 characters', () => {
    const longName = 'a'.repeat(256)
    expect(validateFileName(longName)).toEqual({ valid: false, error: expect.stringMatching(/length/i) })
  })

  it('rejects Windows-forbidden characters under win32 platform', () => {
    expect(validateFileName('a:b', 'win32')).toEqual({
      valid: false,
      error: expect.stringMatching(/Windows/)
    })
  })

  it('rejects Windows reserved names under win32 platform', () => {
    expect(validateFileName('CON.txt', 'win32')).toEqual({
      valid: false,
      error: expect.stringMatching(/reserved/i)
    })
  })

  it('rejects names ending with dot or space under win32 platform', () => {
    expect(validateFileName('foo.', 'win32').valid).toBe(false)
    expect(validateFileName('foo ', 'win32').valid).toBe(false)
  })

  it('accepts a clean filename', () => {
    expect(validateFileName('hello.txt')).toEqual({ valid: true })
  })
})

describe('filename edge cases', () => {
  it('keeps surrogate pairs whole when truncating to 255 code units', () => {
    const sanitized = sanitizeFilename('😀'.repeat(200))

    expect(sanitized.length).toBeLessThanOrEqual(255)
    expect([...sanitized].every((character) => character.length === 2)).toBe(true)
  })

  it('rejects ASCII control characters for win32 names', () => {
    const result = validateFileName('report\u0001.pdf', 'win32')

    expect(result.valid).toBe(false)
    if (!result.valid) expect(result.error).toMatch(/control/i)
  })
})

describe('validateRenamedFileName', () => {
  it('accepts a new stem with the same extension (case-insensitive) and trims it', () => {
    expect(validateRenamedFileName('paper.pdf', '  Q4 report.PDF ')).toEqual({ valid: true, name: 'Q4 report.PDF' })
    expect(validateRenamedFileName('README', 'NOTES')).toEqual({ valid: true, name: 'NOTES' })
  })

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['a'.repeat(252) + '.pdf', 'too_long'],
    ['CON.pdf', 'invalid'],
    ['lpt1.pdf', 'invalid'],
    ['a<b.pdf', 'invalid'],
    ['a:b.pdf', 'invalid'],
    ['a\\b.pdf', 'invalid'],
    ['a/b.pdf', 'invalid'],
    ['report\u0001.pdf', 'invalid'],
    ['name..pdf.', 'invalid'],
    ['..', 'invalid'],
    ['paper.docx', 'extension_changed'],
    ['paper', 'extension_changed'],
    ['.pdf', 'extension_changed']
  ])('rejects %j as %s', (name, reason) => {
    expect(validateRenamedFileName('paper.pdf', name)).toEqual({ valid: false, reason })
  })
})
