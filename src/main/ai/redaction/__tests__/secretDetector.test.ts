import { describe, expect, it } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

import { detectSecrets } from '../detectors/secretDetector'

const ctx = { settings: DEFAULT_REDACTION_SETTINGS }

describe('secretDetector (L1)', () => {
  it('detects vendor API keys, JWTs, and Bearer tokens without eating header prefixes', () => {
    const apiKey = 'sk-proj-1234567890abcdefghijklmnop'
    const ghToken = 'ghp_1234567890abcdefghijklmnopqrstuvwx'
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789'
    const bearer = 'opaque-bearer-token-9876543210'
    const text = `key=${apiKey}\ngh=${ghToken}\njwt=${jwt}\nAuthorization: Bearer ${bearer}`

    const spans = detectSecrets(text, ctx)
    const values = spans.map((s) => s.value)

    expect(values).toContain(apiKey)
    expect(values).toContain(ghToken)
    expect(values).toContain(jwt)
    expect(values).toContain(bearer)
    expect(values).not.toContain(`Bearer ${bearer}`)
  })

  it('detects PEM private keys and credentialed connection strings', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----'
    const conn = 'postgres://admin:supersecret@db.internal:5432/app'
    const spans = detectSecrets(`${pem}\nDATABASE_URL=${conn}`, ctx)

    expect(spans.find((s) => s.category === 'private_key')?.value).toBe(pem)
    expect(spans.find((s) => s.category === 'connection_string')?.value).toBe(conn)
  })

  it('recognizes the same secret names in serialized tool results without matching unrelated keys', () => {
    const text = JSON.stringify({ secret: 'orchid demo 123', clientSecret: 'private value', secretHint: 'public hint' })
    expect(detectSecrets(text, ctx).map((span) => span.value)).toEqual(['orchid demo 123', 'private value'])
  })

  it.each(['"', "'"])('masks quoted assignment fragments at the end of an attachment page (%s)', (quote) => {
    const prefix = 'PASSWORD=' + quote
    for (const value of ['partial', 'partial with spaces', 'partial\\', 'escaped\\' + quote + 'quote']) {
      expect(detectSecrets(prefix + value, ctx)).toEqual([
        expect.objectContaining({ start: prefix.length, end: prefix.length + value.length, value })
      ])
    }
    expect(detectSecrets(prefix + 'partial\npublic text', ctx).map((span) => span.value)).toEqual(['partial'])
  })

  it('captures only the secret value in config assignments and skips obvious placeholders', () => {
    const text = 'PASSWORD=my_real_password_99\nAPI_KEY=changeme\nDB_PASS=${DB_PASSWORD}'
    const spans = detectSecrets(text, ctx)

    expect(spans).toHaveLength(1)
    expect(spans[0].value).toBe('my_real_password_99')
    expect(spans[0].category).toBe('password')
  })
})
