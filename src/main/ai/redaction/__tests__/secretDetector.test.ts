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

  it.each([
    ['gsk_', 52],
    ['hf_', 34],
    ['xai-', 64],
    ['pplx-', 48],
    ['nvapi-', 64],
    ['r8_', 37],
    ['tvly-dev-', 32],
    ['LTAI', 20],
    ['AKID', 32],
    ['npm_', 36],
    ['pypi-AgEIcHlwaS5vcmc', 45],
    ['dckr_pat_', 27]
  ] as const)('masks the full %s key and leaves short lookalikes intact', (prefix, size) => {
    const key = prefix + 'z9'.repeat(size).slice(0, size)
    const text = 'key ' + key + ' / ' + prefix + 'sample'
    expect(detectSecrets(text, ctx).map((s) => text.slice(s.start, s.end))).toEqual([key])
  })

  it('recognizes cloud, Chinese and session fields without swallowing surrounding text', () => {
    const text = [
      '华为云密钥：云端示例值123456，完成',
      'HUAWEICLOUD_SDK_AK=Q7W9E5R3T1Y2U8I6O4PA',
      'ALIBABA_CLOUD_ACCESS_KEY_SECRET=orchid-value',
      'TENCENTCLOUD_SECRET_ID=cloud-value',
      '密码="小秘密"',
      '访问令牌：orchid-1234',
      'session_id=abcd123456789',
      'DB_PASSWORD=orchid-demo'
    ].join('\n')
    expect(detectSecrets(text, ctx).map((s) => s.value)).toEqual([
      '云端示例值123456',
      'Q7W9E5R3T1Y2U8I6O4PA',
      'orchid-value',
      'cloud-value',
      '小秘密',
      'orchid-1234',
      'abcd123456789',
      'orchid-demo'
    ])
  })

  it('preserves authentication schemes, cookie names and Set-Cookie attributes', () => {
    const basic = Buffer.from('alice:orchid').toString('base64')
    const text =
      'Authorization: Basic ' +
      basic +
      '\nCookie: sid=x7kY8; auth=z9=3\nSet-Cookie: id=abc321; Path=/; HttpOnly; SameSite=Strict'
    expect(
      detectSecrets(text, ctx)
        .map((s) => text.slice(s.start, s.end))
        .sort()
    ).toEqual([basic, 'x7kY8', 'z9=3', 'abc321'].sort())
  })

  it('ignores common prose, examples, lookalike config names and unrelated Basic strings', () => {
    expect(
      detectSecrets(
        'Basic programming\nAuthorization: Basic Zm9vYmFy\nCookie: chocolate chip\n密码提示=not-private\n密钥=你的密钥\nSESSION_ID_HINT=public-example\nmyAKID' +
          'A'.repeat(32),
        ctx
      )
    ).toEqual([])
  })

  it('handles multiple serialized Cookie headers and short labeled sessions', () => {
    const text = JSON.stringify([{ Cookie: 'id=abc01' }, { Cookie: 'other=xyz02' }]) + '\nsessionId=x9d42'
    expect(
      detectSecrets(text, ctx)
        .map((s) => s.value)
        .sort()
    ).toEqual(['abc01', 'x9d42', 'xyz02'])
  })
})
