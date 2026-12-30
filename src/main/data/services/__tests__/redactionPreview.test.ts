import { describe, expect, it } from 'vitest'

import { maskValuePreview } from '../redactionPreview'

describe('redaction audit previews', () => {
  it('hides at least one character even for short identifiers and literal masks', () => {
    expect(maskValuePreview('a@example.com', 'email')).toBe('***@example.com')
    expect(maskValuePreview('1234567', 'phone').replaceAll('*', '')).not.toBe('1234567')
    for (const original of ['x', '*', '**', '***', '****', 'ab****', 'abcd****xyz']) {
      expect(maskValuePreview(original, 'password')).not.toContain(original)
    }
  })

  it('masks audit previews according to their category', () => {
    expect(maskValuePreview('sk-proj-1234567890', 'api_key')).toBe('sk-p****890')
    expect(maskValuePreview('13812345678', 'phone')).toBe('138****5678')
    expect(maskValuePreview('alice@example.com', 'email')).toBe('a***@example.com')
    expect(maskValuePreview('abc', 'custom')).toBe('***')
    expect(maskValuePreview('postgres://admin:secret123@db:5432/app', 'connection_string')).toBe('postgres://****')
  })
})
