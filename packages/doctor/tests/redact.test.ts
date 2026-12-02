import { describe, expect, it } from 'vitest'

import { Secrets } from '../src/redact'

describe('Secrets', () => {
  it('removes known provider keys and common key shapes', () => {
    const secrets = new Secrets()
    secrets.add('test-key-1234567890')
    const text = secrets.redact('Authorization: Bearer test-key-1234567890 and sk-abcdefghijklmnopqrstuvwxyz')
    expect(text).not.toContain('test-key-1234567890')
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
  })

  it('detects leftover secrets of eight characters or longer', () => {
    const secrets = new Secrets()
    secrets.add('short')
    secrets.add('long-enough-secret')
    expect(secrets.containsSecret('short')).toBe(false)
    expect(secrets.containsSecret('long-enough-secret')).toBe(true)
    expect(secrets.containsSecret('sk-abcdefghijklmnopqrstuvwxyz')).toBe(true)
  })
})
