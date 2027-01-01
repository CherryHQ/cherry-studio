import { parse as parseToml } from 'smol-toml'
import { describe, expect, it } from 'vitest'

import {
  isSensitiveKey,
  maskSecretTokens,
  providerRequestSecrets,
  redactDeep,
  redactEmbeddedUrls,
  REDACTED,
  redactDiagnosticText,
  redactLiteral,
  redactRecord,
  redactSecretLiterals,
  redactSecretText,
  redactSecretTokens,
  redactServerKey,
  redactUrlParams,
  redactUrlToOrigin
} from '../redaction'

/** Parse malformed TOML and return smol-toml's own thrown message (which embeds a raw source
 * codeblock), so redaction is tested against a real error shape rather than a hand-crafted string. */
function realTomlParseErrorMessage(malformedToml: string): string {
  try {
    parseToml(malformedToml)
    throw new Error('expected malformed TOML to throw')
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

describe('isSensitiveKey', () => {
  it('keeps every documented stem active (this list is the whole project key knowledge)', () => {
    for (const stem of ['key', 'token', 'secret', 'auth', 'credential', 'pass', 'cookie', 'session']) {
      expect(isSensitiveKey(`X_${stem.toUpperCase()}_VALUE`), `stem "${stem}"`).toBe(true)
    }
  })

  it('matches stems case-insensitively as substrings', () => {
    expect(isSensitiveKey('GITHUB_PERSONAL_ACCESS_TOKEN')).toBe(true)
    expect(isSensitiveKey('X-Api-Key')).toBe(true)
    expect(isSensitiveKey('dify_key')).toBe(true)
    expect(isSensitiveKey('Authorization')).toBe(true)
    expect(isSensitiveKey('DATABASE_PASSWORD')).toBe(true)
    expect(isSensitiveKey('MEMORY_FILE_PATH')).toBe(false)
    expect(isSensitiveKey('MODEL')).toBe(false)
  })

  it('matches exact names that no stem covers (httpTrace header regression)', () => {
    expect(isSensitiveKey('openai-organization')).toBe(true)
    expect(isSensitiveKey('OpenAI-Project')).toBe(true)
    expect(isSensitiveKey('openai-model')).toBe(false)
  })

  it('does NOT treat bare "code" as sensitive — it is query/text-scope only', () => {
    // Redacting every "code" key globally would mask source code in JSON bodies.
    expect(isSensitiveKey('code')).toBe(false)
  })
})

describe('redactRecord', () => {
  it('redacts sensitive keys, keeps benign values visible', () => {
    const out = redactRecord({
      OPENAI_API_KEY: 'sk-secret123',
      GITHUB_PERSONAL_ACCESS_TOKEN: 'github_pat_x',
      DIFY_KEY: 'app-secret',
      BASIC_AUTH: 'dXNlcjpwYXNz',
      MODEL: 'gpt-4',
      MEMORY_FILE_PATH: '/tmp/memory'
    })
    expect(out.OPENAI_API_KEY).toBe(REDACTED)
    expect(out.GITHUB_PERSONAL_ACCESS_TOKEN).toBe(REDACTED)
    expect(out.DIFY_KEY).toBe(REDACTED)
    expect(out.BASIC_AUTH).toBe(REDACTED)
    expect(out.MODEL).toBe('gpt-4')
    expect(out.MEMORY_FILE_PATH).toBe('/tmp/memory')
  })

  it('is case-insensitive', () => {
    const out = redactRecord({ api_key: 'a', Api_Key: 'b', 'X-Auth-Token': 'c' })
    expect(out.api_key).toBe(REDACTED)
    expect(out.Api_Key).toBe(REDACTED)
    expect(out['X-Auth-Token']).toBe(REDACTED)
  })

  it('keeps an own __proto__ key as a data property instead of routing it through the prototype setter', () => {
    const record = JSON.parse('{"__proto__":"literal","MODEL":"gpt-4"}') as Record<string, string>
    const out = redactRecord(record)
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')).toEqual({
      value: 'literal',
      writable: true,
      enumerable: true,
      configurable: true
    })
    expect(out.MODEL).toBe('gpt-4')
    expect(JSON.parse(JSON.stringify(out))).toEqual(JSON.parse('{"__proto__":"literal","MODEL":"gpt-4"}'))
  })
})

describe('redactDeep', () => {
  it('hides arbitrary local runtime secrets in direct, wrapped, and array configurations without mutating them', () => {
    const config = { protocol: 'acp', env: { CUSTOM: 'private' }, args: ['secret'] }
    const safeConfig = { protocol: 'acp', env: REDACTED, args: REDACTED }
    expect(redactDeep(config)).toEqual(safeConfig)
    expect(redactDeep({ configuration: { localRuntime: config } })).toEqual({
      configuration: { localRuntime: safeConfig }
    })
    expect(redactDeep([config])).toEqual([safeConfig])
    expect(config.env.CUSTOM).toBe('private')
    expect(config.args).toEqual(['secret'])
  })

  it('redacts opaque environment and argument payloads regardless of their domain', () => {
    const command = { env: { MODE: 'test' }, args: ['--help'] }
    expect(redactDeep(command)).toEqual({ env: REDACTED, args: REDACTED })
    expect(redactDeep({ localRuntime: command })).toEqual({ localRuntime: { env: REDACTED, args: REDACTED } })
  })

  it('terminates circular localRuntime wrappers without copying their secrets', () => {
    const value: Record<string, unknown> = { protocol: 'acp', env: { CUSTOM: 'private' }, args: ['secret'] }
    value.localRuntime = value
    expect(redactDeep(value)).toEqual({ protocol: 'acp', env: REDACTED, args: REDACTED, localRuntime: '[Circular]' })
  })

  it('redacts sensitive keys at any depth, keeps benign ones', () => {
    const out = redactDeep({ authorization: 'Bearer x', keep: 'ok', nested: { apiKey: 'k' } }) as Record<string, any>
    expect(out.authorization).toBe(REDACTED)
    expect(out.keep).toBe('ok')
    expect(out.nested.apiKey).toBe(REDACTED)
  })

  it('does not stack-overflow on a circular enumerable graph', () => {
    const a: Record<string, unknown> = { name: 'a' }
    const b: Record<string, unknown> = { name: 'b', a }
    a.b = b // a -> b -> a cycle
    expect(() => redactDeep(a)).not.toThrow()
    expect(redactDeep(a)).toMatchObject({ name: 'a', b: { name: 'b', a: '[Circular]' } })
  })

  it('redacts a shared reference at every occurrence instead of reporting [Circular]', () => {
    const shared = { name: 'shared-config', apiKey: 'sk-live' }
    const out = redactDeep({ primary: shared, secondary: shared }) as Record<string, any>
    expect(out.primary).toEqual({ name: 'shared-config', apiKey: REDACTED })
    expect(out.secondary).toEqual({ name: 'shared-config', apiKey: REDACTED })
    expect(out.secondary).not.toBe('[Circular]')
  })

  it('redacts a shared array element at every index', () => {
    const shared = { name: 'endpoint', token: 't' }
    const out = redactDeep({ endpoints: [shared, shared] }) as Record<string, any>
    expect(out.endpoints[0]).toEqual({ name: 'endpoint', token: REDACTED })
    expect(out.endpoints[1]).toEqual({ name: 'endpoint', token: REDACTED })
  })

  it('still short-circuits a self-referencing node', () => {
    const node: Record<string, unknown> = { name: 'self' }
    node.self = node
    expect(redactDeep(node)).toMatchObject({ name: 'self', self: '[Circular]' })
  })

  it('leaves plain "code" keys intact (devtools body fidelity)', () => {
    const out = redactDeep({ code: 'print("hi")' }) as Record<string, string>
    expect(out.code).toBe('print("hi")')
  })

  it('keeps surrogate pairs intact when truncating a long string', () => {
    const prefix = 'a'.repeat(299)
    const out = redactDeep({ value: `${prefix}😀tail` }) as Record<string, string>
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

    expect(loneSurrogate.test(out.value)).toBe(false)
    expect(out.value).toBe(`${prefix}…<6 more>`)
  })

  it('redacts and preserves an own __proto__ key without changing the result prototype', () => {
    const input = JSON.parse('{"__proto__":{"token":"sk-live","name":"probe"},"keep":"ok"}')
    const out = redactDeep(input) as Record<string, unknown>

    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')).toEqual({
      value: { token: REDACTED, name: 'probe' },
      writable: true,
      enumerable: true,
      configurable: true
    })
    expect(Object.keys(out)).toEqual(['__proto__', 'keep'])
    expect(out.token).toBeUndefined()
    expect(out.keep).toBe('ok')
    expect(JSON.parse(JSON.stringify(out))).toEqual(
      JSON.parse(`{"__proto__":{"token":"${REDACTED}","name":"probe"},"keep":"ok"}`)
    )
  })
})

describe('redactServerKey (issue #18648)', () => {
  it('redacts env and headers values from a serialized server key', () => {
    const key = JSON.stringify({
      baseUrl: '',
      command: 'npx',
      args: ['@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'github_pat_secret' },
      headers: { Authorization: 'Bearer secret' }
    })
    const out = redactServerKey(key)
    expect(out).not.toContain('github_pat_secret')
    expect(out).not.toContain('Bearer secret')
    expect(out).toContain(REDACTED)
    // non-sensitive fields stay visible for debugging
    expect(out).toContain('@modelcontextprotocol/server-github')
    expect(JSON.parse(out).env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe(REDACTED)
  })

  it('fails closed: redacts credential-bearing values whose names match no sensitive pattern', () => {
    // Review regression (#18650): DATABASE_URL carries credentials in the VALUE —
    // key-name heuristics must not decide secrecy at this boundary.
    const key = JSON.stringify({
      command: 'npx',
      env: { DATABASE_URL: 'postgresql://user:password@host/db', DEBUG: '1' },
      headers: { 'X-Custom-Trace': 'secret-trace-value' }
    })
    const out = redactServerKey(key)
    expect(out).not.toContain('password')
    expect(out).not.toContain('secret-trace-value')
    const parsed = JSON.parse(out)
    expect(parsed.env.DATABASE_URL).toBe(REDACTED)
    expect(parsed.env.DEBUG).toBe(REDACTED)
    expect(parsed.headers['X-Custom-Trace']).toBe(REDACTED)
  })

  it('returns a placeholder for an unparseable server key', () => {
    expect(redactServerKey('not-json')).toBe('<unparseable-serverKey>')
  })

  it('leaves a key without env or headers untouched', () => {
    const key = JSON.stringify({ baseUrl: 'https://example.com', id: 'a1' })
    expect(redactServerKey(key)).toBe(key)
  })
})

describe('redactUrlToOrigin', () => {
  it('keeps only the origin for authenticated URLs with paths and query tokens', () => {
    expect(redactUrlToOrigin('http://user:pass@proxy.example:8080/path?token=secret#frag')).toBe(
      'http://proxy.example:8080'
    )
    expect(redactUrlToOrigin('https://api-key@server.example/mcp?access_token=secret')).toBe('https://server.example')
    expect(redactUrlToOrigin('socks5://user:pass@127.0.0.1:1080/path?token=secret')).toBe('socks5://127.0.0.1:1080')
  })

  it('redacts scheme-less proxy values to host and port only', () => {
    expect(redactUrlToOrigin('user:pass@proxy.example:8080/path?token=secret#frag')).toBe('proxy.example:8080')
    expect(redactUrlToOrigin('proxy.example:8080/path?token=secret')).toBe('proxy.example:8080')
  })

  it('falls back to a conservative marker for unparseable values', () => {
    expect(redactUrlToOrigin('not a url')).toBe('configured')
    expect(redactUrlToOrigin('http://')).toBe('configured')
    expect(redactUrlToOrigin('')).toBe('configured')
  })
})

describe('redactUrlParams', () => {
  it('redacts sensitive query values while keeping structure', () => {
    const out = redactUrlParams('https://api.example.com/v1?key=SECRET&model=test&token=SECRET2')
    expect(out).not.toContain('SECRET')
    expect(out).toContain('model=test')
    expect(new URL(out).searchParams.get('key')).toBe(REDACTED)
  })

  it('replaces userinfo credentials with the marker', () => {
    const out = redactUrlParams('https://user:pass@example.com/v1')
    expect(out).not.toContain('user')
    expect(out).not.toContain('pass')
    expect(out).toContain(encodeURIComponent(REDACTED))
  })

  it('redacts scope-limited extras like OAuth "code" only when passed', () => {
    const url = 'https://example.com/callback?code=OAUTH_SECRET&x=1'
    expect(redactUrlParams(url)).toContain('OAUTH_SECRET')
    expect(redactUrlParams(url, ['code'])).not.toContain('OAUTH_SECRET')
  })

  it('returns malformed input untouched', () => {
    expect(redactUrlParams('not a url')).toBe('not a url')
  })
})

// Regex design notes (kept here so the source stays under its inline-comment cap):
// - Triple-quoted alternatives must come before the bare-value fallback — otherwise a
//   multiline TOML secret is only redacted up to the first embedded newline.
// - The bare-value fallback intentionally consumes the rest of the line (not just one
//   token): a malformed source line can put the real secret past a broken/empty quoted
//   value (e.g. `api_key = "" sk-real-secret`), or inside a double-quoted value
//   containing an apostrophe — matching only a single quoted pair or token would leave
//   those trailing fragments unredacted.
// - Bearer/Basic is redacted before the key=value pass, which would otherwise consume
//   the literal word "Bearer" as the "value" for a preceding "Authorization:" key and
//   leave the real token intact.
// - Bearer/Basic tokens may be wrapped in literal quotes (OAuth error bodies echo the
//   header back as `Bearer "sk-..."`), so the quoted alternatives — including escaped
//   quotes inside — must match before the bare-token fallback, which excludes quotes.
describe('redactSecretText', () => {
  it.each(['API key', 'API key provided'])('redacts a provider echo labelled %s', (label) => {
    expect(redactSecretText(`Incorrect ${label}: sk-mp92-invalid-secret`)).toBe(`Incorrect ${label}: "<redacted>"`)
  })

  it('redacts a quoted TOML-style api_key assignment', () => {
    expect(redactSecretText('unexpected character at line 3: api_key = "sk-ant-real-secret"')).toBe(
      'unexpected character at line 3: api_key = "<redacted>"'
    )
  })

  it('redacts a quoted JSON-style "apiKey" field', () => {
    expect(redactSecretText('invalid JSONC near "apiKey": "sk-ant-real-secret"')).toBe(
      'invalid JSONC near "apiKey": "<redacted>"'
    )
  })

  it('redacts a bare dotenv-style token value', () => {
    expect(redactSecretText('bad line: AUTH_TOKEN=sk-ant-real-secret')).toBe('bad line: AUTH_TOKEN="<redacted>"')
  })

  it('redacts secret/password/credential variants', () => {
    expect(redactSecretText('client_secret = "abc123"')).toBe('client_secret = "<redacted>"')
    expect(redactSecretText('password: "hunter2"')).toBe('password: "<redacted>"')
    expect(redactSecretText('credentials = "abc"')).toBe('credentials = "<redacted>"')
  })

  it('leaves a message with no sensitive-looking keys unchanged', () => {
    const message = 'unexpected character at line 3, column 5: expected "," or "}"'
    expect(redactSecretText(message)).toBe(message)
  })

  it('does not redact benign English words containing stem letters', () => {
    const message = 'tests PASSED = 42, MONKEY = enabled'
    expect(redactSecretText(message)).toBe(message)
  })

  it('fully redacts a multiline TOML triple-quoted secret', () => {
    const message = 'unexpected character: api_key = """\nsk-ant-real-secret\nmore-secret-lines\n"""'
    const result = redactSecretText(message)
    expect(result).not.toContain('sk-ant-real-secret')
    expect(result).not.toContain('more-secret-lines')
    expect(result).toBe('unexpected character: api_key = "<redacted>"')
  })

  it('redacts Bearer and Basic scheme tokens instead of the scheme word alone', () => {
    expect(redactSecretText('request failed: Authorization: Bearer sk-ant-real-secret')).not.toContain(
      'sk-ant-real-secret'
    )
    expect(redactSecretText('proxy auth: Basic dXNlcjpwYXNz')).not.toContain('dXNlcjpwYXNz')
  })

  it('redacts quoted Bearer/Basic tokens, including escaped quotes inside', () => {
    // Regression (#18656 review): pre-consolidation call sites used Bearer\s+\S+, which
    // matched quoted tokens; the bare-token fallback alone excludes quotes and leaks them.
    expect(redactSecretText('detail: Bearer "sk-ant-quoted-secret"')).not.toContain('sk-ant-quoted-secret')
    expect(redactSecretText('detail: Bearer "sk-ant-quoted-secret"')).toBe('detail: Bearer <redacted>')
    expect(redactSecretText('err: Basic "dXNlcjpwYXNz"')).not.toContain('dXNlcjpwYXNz')
    expect(redactSecretText("err: Bearer 'sk-ant-single-quoted'")).not.toContain('sk-ant-single-quoted')
    expect(redactSecretText('Bearer "sk-with\\"escape"')).not.toContain('escape')
  })

  it('redacts scope-limited extras like OAuth "code=" only when passed', () => {
    const message = 'redirect: code=OAUTH_SECRET&x=1'
    expect(redactSecretText(message)).toContain('OAUTH_SECRET')
    expect(redactSecretText(message, ['code'])).not.toContain('OAUTH_SECRET')
  })

  it('escapes regex metacharacters in extraKeys instead of breaking the alternation', () => {
    const message = 'api_key = "sk-1"\nxtoken(v2) = "sk-2"'
    const result = redactSecretText(message, ['xtoken(v2)'])
    expect(result).toContain('api_key = "<redacted>"')
    expect(result).toContain('xtoken(v2) = "<redacted>"')
  })

  it('redacts a secret stranded after a broken/empty quoted value on a real smol-toml error', () => {
    // A missing separator splits the value into an empty quoted pair followed by the real secret as
    // a bare trailing token — smol-toml's own message embeds the raw source line verbatim.
    const message = realTomlParseErrorMessage('api_key = "" sk-ant-REALSECRET')
    expect(message).toContain('sk-ant-REALSECRET') // sanity: the real message does leak it pre-redaction
    expect(redactSecretText(message)).not.toContain('sk-ant-REALSECRET')
  })

  it('redacts a double-quoted secret containing an apostrophe on a real smol-toml error', () => {
    // smol-toml's codeblock includes the line before the actual error line too, so a perfectly valid
    // secret line can still end up embedded in the message when a later line is what fails to parse.
    // A naive ["'][^"']*["'] value match stops at the embedded apostrophe, leaking the tail (the part
    // of the secret after it) even though the quoted value read as a whole is fully redacted.
    const message = realTomlParseErrorMessage(`api_key = "sk-ant-don't-SECRET"\nbroken=====`)
    expect(message).toContain('SECRET') // sanity: the real message does leak it pre-redaction
    expect(redactSecretText(message)).not.toContain('SECRET')
  })
})

describe('redactDiagnosticText', () => {
  it.each([
    ['open /Users/alice/Documents/a.pdf', 'open ~/Documents/a.pdf'],
    ['open /home/carol/c.pdf', 'open ~/c.pdf'],
    ['open C:\\Users\\bob\\Desktop\\b.pdf', 'open ~\\Desktop\\b.pdf'],
    ['open c:\\users\\bob\\Desktop', 'open ~\\Desktop'],
    ['{"path":"C:\\\\Users\\\\bob\\\\Desktop"}', '{"path":"~\\\\Desktop"}'],
    ['open C:\\Users\\John Smith\\AppData\\x.log', 'open ~\\AppData\\x.log'],
    ['open C:/Users/John Smith/AppData', 'open ~/AppData'],
    ['read C:\\Users\\Jane Mary Doe\\prefs.json', 'read ~\\prefs.json'],
    ['read C:/Users/Jane Mary Doe/prefs.json', 'read ~/prefs.json'],
    ['read C:\\Users\\Jane Doe/prefs.json', 'read ~/prefs.json'],
    ['read C:/Users/Jane Doe\\prefs.json', 'read ~\\prefs.json'],
    ['{"path":"C:\\\\Users\\\\Jane Doe/prefs.json"}', '{"path":"~/prefs.json"}'],
    ['{"path":"C:\\\\Users\\\\Jane Mary Doe\\\\prefs.json"}', '{"path":"~\\\\prefs.json"}'],
    ['read C:\\Users\\Jane 123\\prefs.json', 'read ~\\prefs.json'],
    ['read C:/Users/Jane 123/prefs.json', 'read ~/prefs.json'],
    ['read C:\\Users\\Jane 123\\2024\\x.log', 'read ~\\2024\\x.log'],
    ['{"path":"C:\\\\Users\\\\Jane 123\\\\prefs.json"}', '{"path":"~\\\\prefs.json"}'],
    ['open C:/Users/Jane Doe/My Documents/file.txt', 'open ~/My Documents/file.txt'],
    ['C:/Users/Jane Doe/Documents is missing', '~/Documents is missing'],
    ['C:/Users/Jane Doe/projects is missing', '~/projects is missing'],
    ['Cannot find C:/Users/Jane Doe/Documents.', 'Cannot find ~/Documents.'],
    ['Cannot open C:/Users/Jane Doe/projects.', 'Cannot open ~/projects.'],
    ['Cannot open C:/Users/Jane Doe/projects: EPERM', 'Cannot open ~/projects: EPERM'],
    ['Cannot open C:\\Users\\Jane Doe/downloads, please check', 'Cannot open ~/downloads, please check'],
    ['C:\\Users\\Jane Doe/projects is missing', '~/projects is missing']
  ])('replaces the home directory in %s', (text, expected) => {
    expect(redactDiagnosticText(text)).toBe(expected)
  })

  it('stops a username at the first word when no separator follows it', () => {
    expect(redactDiagnosticText('missing C:\\Users\\bob is gone; retry')).toBe('missing ~ is gone; retry')
  })

  it('does not absorb the rest of a sentence into a Windows username', () => {
    expect(redactDiagnosticText('C:\\Users\\bob failed with code 5/6')).toBe('~ failed with code 5/6')
    expect(redactDiagnosticText('C:/Users/bob failed with code 5/6')).toBe('~ failed with code 5/6')
    expect(redactDiagnosticText('C:/Users/bob failed with code 5/6.')).toBe('~ failed with code 5/6.')
    expect(redactDiagnosticText('C:/Users/bob last modified on 5/6/2026')).toBe('~ last modified on 5/6/2026')
    expect(redactDiagnosticText('Cannot open C:\\Users\\bob for read/write access')).toBe(
      'Cannot open ~ for read/write access'
    )
  })

  it.each([
    ['Cannot open C:/Users/bob for read/write.', 'Cannot open ~ for read/write.'],
    ['Cannot open C:/Users/bob for read/write, then retry', 'Cannot open ~ for read/write, then retry'],
    ['{"message":"Cannot open C:/Users/bob for read/write."}', '{"message":"Cannot open ~ for read/write."}'],
    [
      '{"message":"Cannot open C:\\\\Users\\\\bob for read/write access"}',
      '{"message":"Cannot open ~ for read/write access"}'
    ]
  ])('keeps a sentence-ending slash expression after a Windows home directory in %s', (text, expected) => {
    expect(redactDiagnosticText(text)).toBe(expected)
  })

  it('masks the whole account name when a forward-slash path could continue into prose', () => {
    // `bob for read/write access` reads like `Jane Doe/projects is missing`; leaking a surname costs more than prose.
    expect(redactDiagnosticText('Cannot open C:/Users/bob for read/write access')).toBe('Cannot open ~/write access')
  })

  it('still masks a multi-word username when a backslash path follows it in prose', () => {
    expect(redactDiagnosticText('C:\\Users\\John Smith\\Documents is missing')).toBe('~\\Documents is missing')
    expect(redactDiagnosticText('{"path":"C:\\\\Users\\\\John Smith\\\\x"}')).toBe('{"path":"~\\\\x"}')
  })

  it('leaves lowercase API routes that look like POSIX home paths intact', () => {
    expect(redactDiagnosticText('GET /users/me returned 404')).toBe('GET /users/me returned 404')
  })

  it('leaves URL paths that merely contain a home-like segment intact', () => {
    const text = 'GET https://example.com/home/docs and https://example.com/Users/list failed'
    expect(redactDiagnosticText(text)).toBe(text)
  })

  it('redacts secrets together with the home directory', () => {
    const result = redactDiagnosticText('Bearer sk-proj-abcdefghijklmnopqrstuvwxyz123456 at /Users/alice/app.js')
    expect(result).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456')
    expect(result).not.toContain('alice')
  })
})

describe('redactSecretTokens', () => {
  const keyBody = 'MC4CAQAwBQYDK2VwBCIEIIJ0r5k4mQvVZ8xH2kYk0mQvZ8xH2kYk0mQvZ8xH2kYk'

  it('redacts a complete PEM private key', () => {
    const text = `-----BEGIN RSA PRIVATE KEY-----\n${keyBody}\n-----END RSA PRIVATE KEY-----`
    expect(redactSecretTokens(text)).not.toContain(keyBody)
  })

  it('redacts a footerless PEM private key instead of leaking the whole body', () => {
    // Log lines truncate: a BEGIN header without its END footer still carries the key.
    const text = `ERROR provider rejected key -----BEGIN PRIVATE KEY-----\n${keyBody}`
    const redacted = redactSecretTokens(text)
    expect(redacted).not.toContain(keyBody)
    expect(redacted.startsWith('ERROR provider rejected key ')).toBe(true)
  })

  it('redacts each key when a complete block precedes a footerless one', () => {
    const text = `first -----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY----- middle -----BEGIN PRIVATE KEY-----\n${keyBody}`
    const redacted = redactSecretTokens(text)
    expect(redacted).not.toContain(keyBody)
    expect(redacted).toContain('first ')
    expect(redacted).toContain(' middle ')
  })
})

describe('redactLiteral', () => {
  it('replaces an exact runtime-known secret everywhere', () => {
    expect(redactLiteral('prefix sk-abc middle sk-abc end', 'sk-abc')).toBe(`prefix ${REDACTED} middle ${REDACTED} end`)
  })

  it('ignores an empty secret instead of destroying the text', () => {
    expect(redactLiteral('text', '')).toBe('text')
    expect(redactLiteral('text', undefined)).toBe('text')
  })
})

describe('redactSecretLiterals', () => {
  it('masks every known secret in nested strings and leaves other values intact', () => {
    const value = { statusCode: 401, body: { detail: ['bad key gw7Qx9LmZ2vR4nT8'] }, note: 'other gw7Qx9LmZ2vR4nT8' }
    expect(redactSecretLiterals(value, ['gw7Qx9LmZ2vR4nT8'])).toEqual({
      statusCode: 401,
      body: { detail: [`bad key ${REDACTED}`] },
      note: `other ${REDACTED}`
    })
  })

  it('ignores an empty secret instead of destroying the text', () => {
    expect(redactSecretLiterals('text', [''])).toBe('text')
  })

  // A shorter key masked first used to break the longer key's match and leak its suffix.
  it('masks a longer secret whole when a shorter secret is its prefix, in either order', () => {
    expect(redactSecretLiterals('key gw7Qx9LmZ2vR4nT8', ['gw7Qx9Lm', 'gw7Qx9LmZ2vR4nT8'])).toBe(`key ${REDACTED}`)
    expect(redactSecretLiterals('key gw7Qx9LmZ2vR4nT8', ['gw7Qx9LmZ2vR4nT8', 'gw7Qx9Lm'])).toBe(`key ${REDACTED}`)
  })

  it('masks secrets that partially overlap in the original text without leaving either tail', () => {
    const result = redactSecretLiterals('token abcXYZdef end', ['abcXYZ', 'XYZdef'])
    expect(result).toBe(`token ${REDACTED} end`)
  })

  it('masks the start of a secret that a length limit cut before an ellipsis', () => {
    expect(redactSecretLiterals('bad key gw7Qx9LmZ2…\n    at check', ['gw7Qx9LmZ2vR4nT8'])).toBe(
      `bad key ${REDACTED}…\n    at check`
    )
    expect(redactSecretLiterals('{"message":"bad key gw7\\"Qx…"}', ['gw7"Qx9LmZ2vR4nT8'])).toBe(
      `{"message":"bad key ${REDACTED}…"}`
    )
    expect(redactSecretLiterals('Waiting for gw…', ['gw7Qx9LmZ2vR4nT8'])).toBe('Waiting for gw…')
  })

  // Providers echo a rejected key inside a JSON body, which escapes quotes, backslashes and non-ASCII.
  it('masks a secret echoed in escaped JSON, doubly serialized JSON, ASCII-only JSON or a URL', () => {
    const secret = 'gw7"Qx\\9<é>&Lm'
    const body = JSON.stringify({ error: { message: `invalid key ${secret}` } })
    const echoes = {
      body,
      nested: JSON.stringify({ responseBody: body }),
      ascii: body.replace(/[<>&\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`),
      url: `https://api.example.com/v1?key=${encodeURIComponent(secret)}`
    }

    const redacted = redactSecretLiterals(echoes, [secret])

    for (const text of Object.values(redacted)) {
      expect(text).toContain(REDACTED)
      expect(text).not.toMatch(/Qx/)
    }
  })

  // Other JSON encoders (System.Text.Json, for one) write `"` as " and use uppercase hex, which JSON.stringify never emits.
  it.each([
    ['\\u escapes with uppercase hex', 'gw7\\u0022Qx\\u005C9\\u003C\\u00E9\\u003E\\u0026Lm'],
    ['simple and \\u escapes mixed', 'gw7\\"Qx\\u005c9<\\u00e9>&Lm'],
    ['\\u escapes serialized twice', 'gw7\\\\u0022Qx\\\\u005C9\\\\u003C\\\\u00E9\\\\u003E\\\\u0026Lm']
  ])('masks a secret echoed with %s', (_label, spelling) => {
    const secret = 'gw7"Qx\\9<é>&Lm'
    expect(redactSecretLiterals(`{"error":"invalid key ${spelling} rejected"}`, [secret])).toBe(
      `{"error":"invalid key ${REDACTED} rejected"}`
    )
  })

  // Span maps index UTF-16 units; counting code points would drop the last unit after an astral character.
  it('masks an escaped echo that ends the text after raw and escaped surrogate pairs', () => {
    const text = '😀 \\uD83D\\uDE00 key gw7\\u0022Qx\\u005C9'
    expect(redactSecretLiterals(text, ['gw7"Qx\\9'])).toBe(`😀 \\uD83D\\uDE00 key ${REDACTED}`)
  })

  // Percent escapes are case-insensitive and a server may quote a URL decoded.
  it.each([
    ['lowercase escapes', 'sig=Opaque%2fCredential'],
    ['decoded', 'sig=Opaque/Credential'],
    ['lowercase escapes inside JSON', '{\\"url\\":\\"sig=Opaque%2fCredential\\"}']
  ])('masks a percent-encoded secret echoed with %s', (_label, echo) => {
    expect(redactSecretLiterals(`read ${echo} failed`, ['sig=Opaque%2FCredential'])).not.toContain('Credential')
  })

  it('masks a secret holding a lone surrogate instead of throwing', () => {
    expect(redactSecretLiterals('key sig=\uD800 rejected', ['sig=\uD800'])).toBe(`key ${REDACTED} rejected`)
  })
})

describe('redactEmbeddedUrls', () => {
  it('redacts an opaque query credential and userinfo in URLs inside free text', () => {
    const out = redactEmbeddedUrls('gateway exited, see https://user:pw@host.test/ui?key=abc123opaque&x=1. Retry later')
    expect(out).not.toContain('abc123opaque')
    expect(out).not.toContain('pw@')
    expect(out).toContain('x=1')
    expect(out).toContain('Retry later')
  })

  it('leaves text without URLs untouched', () => {
    expect(redactEmbeddedUrls('Gateway failed on port 18789')).toBe('Gateway failed on port 18789')
  })
})

describe('maskSecretTokens', () => {
  // Built from parts so the fixture itself never contains a complete key literal.
  const openai = ['sk-', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('')
  const google = ['AIza', '0123456789abcdefghijklmnopqrstuvwxy'].join('')
  const jwt = [
    'eyJhbGciOiJIUzI1NiJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    'dozjgNryP4J3jVmNHl0w5N0XgL0n3I9PlFUP0THsR8U'
  ].join('.')
  const basicPadded = ['dGVzdHVzZXI6', 'dGVzdHBhc3M='].join('')
  const basicUnpadded = ['dXNlcj', 'pwYXNz'].join('')
  const basicShort = ['YT', 'pi'].join('')
  const shape = (head: string, tail: string) => [head, '****', tail].join('')

  it('keeps the first two and last four characters of a recognized key', () => {
    expect(maskSecretTokens(`calling vendor with ${openai} now`)).toBe(`calling vendor with ${shape('sk', '6789')} now`)
  })

  it('keeps the scheme of a Bearer token and masks only the token', () => {
    expect(maskSecretTokens('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345')).toBe(
      `Authorization: Bearer ${shape('ab', '2345')}`
    )
    expect(maskSecretTokens('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345 status=401')).toBe(
      `Authorization: Bearer ${shape('ab', '2345')} status=401`
    )
    expect(maskSecretTokens('{"Authorization":"Bearer abcdefghijklmnopqrstuvwxyz012345","status":401}')).toBe(
      `{"Authorization":"Bearer ${shape('ab', '2345')}","status":401}`
    )
    expect(maskSecretTokens('authorization: bearer abcdefghijklmnopqrstuvwxyz012345')).toBe(
      `authorization: bearer ${shape('ab', '2345')}`
    )
  })

  it('keeps the scheme of a Basic auth header (case-insensitive) and masks the credential while keeping status 401', () => {
    expect(maskSecretTokens(`Authorization: Basic ${basicPadded} status=401`)).toBe(
      `Authorization: Basic ${shape('dG', 'c3M=')} status=401`
    )
    expect(maskSecretTokens(`authorization: basic ${basicUnpadded}`)).toBe(
      `authorization: basic ${shape('dX', 'YXNz')}`
    )
    expect(maskSecretTokens(`Proxy-Authorization: Basic ${basicPadded}`)).toBe(
      `Proxy-Authorization: Basic ${shape('dG', 'c3M=')}`
    )
    expect(maskSecretTokens(`{"Authorization":"Basic ${basicPadded}","status":401}`)).toBe(
      `{"Authorization":"Basic ${shape('dG', 'c3M=')}","status":401}`
    )
    expect(maskSecretTokens(`Authorization: Basic "${basicPadded}"`)).toBe(
      `Authorization: Basic "${shape('dG', 'c3M=')}"`
    )
    expect(maskSecretTokens('Authorization: Basic shorttok')).toBe('Authorization: Basic ****')
  })

  it('masks standalone Basic base64 credentials without disturbing ordinary prose', () => {
    expect(maskSecretTokens(`proxy auth: Basic ${basicPadded} (401)`)).toBe(
      `proxy auth: Basic ${shape('dG', 'c3M=')} (401)`
    )
    expect(maskSecretTokens(`Basic ${basicUnpadded}`)).toBe(`Basic ${shape('dX', 'YXNz')}`)
    expect(maskSecretTokens(`basic ${basicShort}`)).toBe('basic ****')

    const prose =
      'Basic authentication failed in Basic OpenClaw with Basic TypeScript; WWW-Authenticate: Basic realm="api"'
    expect(maskSecretTokens(prose)).toBe(prose)
    expect(maskSecretTokens('the bearer of bad news')).toBe('the bearer of bad news')
  })

  it('does not re-mask already redacted Authorization placeholders', () => {
    expect(maskSecretTokens(`Authorization: Basic ${REDACTED}`)).toBe(`Authorization: Basic ${REDACTED}`)
    expect(maskSecretTokens(`Authorization: Bearer ${REDACTED}`)).toBe(`Authorization: Bearer ${REDACTED}`)
  })

  it('masks Basic credentials embedded in URL userinfo while leaving plain URLs untouched', () => {
    const cred = ['alice', 's3cr3tp4ss'].join(':')
    expect(maskSecretTokens(`GET https://${cred}@api.example.com/v1 returned 401`)).toBe(
      `GET https://${REDACTED}@api.example.com/v1 returned 401`
    )
    expect(maskSecretTokens('GET https://api.example.com/v1/@alice returned 200')).toBe(
      'GET https://api.example.com/v1/@alice returned 200'
    )
  })

  it('masks a short recognized token entirely', () => {
    expect(maskSecretTokens('Bearer abcdefgh')).toBe('Bearer ****')
  })

  it('recognizes Google and JWT shapes', () => {
    expect(maskSecretTokens(`key ${google}`)).toBe(`key ${shape('AI', 'vwxy')}`)
    expect(maskSecretTokens(`secret ${jwt}`)).toBe(`secret ${shape('ey', 'sR8U')}`)
  })

  it('keeps the key of a key=value secret and masks the value', () => {
    expect(maskSecretTokens(`api_key=${openai}`)).toBe(`api_key=${shape('sk', '6789')}`)
  })

  it('recognizes a Google key that ends in a dash', () => {
    const dashed = ['AIza', 'abcdefghijklmnopqrstuvwxyz01234567', '-'].join('')
    expect(maskSecretTokens(`key ${dashed} next`)).toBe(`key ${shape('AI', '567-')} next`)
  })

  it('does not expand $ sequences of a masked value back into the line', () => {
    const dollarSecret = ['api_key=', 'abcdefghijklmnopqrstuvwxyz', '$&'].join('')
    expect(maskSecretTokens(dollarSecret)).toBe('api_key=ab****yz$&')
  })

  it('redacts a PEM block whole', () => {
    const pem = ['-----BEGIN RSA PRIVATE KEY-----', 'AAAA', '-----END RSA PRIVATE KEY-----'].join('\n')
    expect(maskSecretTokens(pem)).toBe(REDACTED)
  })

  it('leaves ordinary diagnostic detail untouched', () => {
    const text = 'GET /v1/models 200 in 42ms promptTokens=123 hash=xxh3-64:0c44f40705618cba id=sk-short'
    expect(maskSecretTokens(text)).toBe(text)
  })

  it('still replaces whole tokens when given a string', () => {
    expect(redactSecretTokens(`key ${openai}`, '[hidden]')).toBe('key [hidden]')
    expect(redactSecretTokens(`Authorization: Basic ${basicPadded}`, '[hidden]')).toBe('Authorization: [hidden]')
  })
})

describe.each([maskSecretTokens, redactSecretText])('%s serialized diagnostics', (redact) => {
  it('keeps a plain endpoint and a separate email address intact', () => {
    const line = '{"origin":"https://api.example.test","account":"alice@example.test","status":401}'
    expect(redact(line)).toBe(line)
  })

  it.each(['p(ass)', "123'),x", 'p,account=foo', 'p"ass'])(
    'masks a proxy password with punctuation (%s) only inside its field',
    (password) => {
      const line = JSON.stringify([
        { proxy: 'http://alice:' + password + '@proxy.example:8080', account: 'a@example.test' }
      ])
      expect(redact(line)).toBe('[{"proxy":"http://<redacted>@proxy.example:8080","account":"a@example.test"}]')
    }
  )

  it('keeps masking raw URLs in non-JSON diagnostics', () => {
    expect(redact("{proxy='http://alice:123'),x@proxy.example:8080'}")).toBe(
      "{proxy='http://<redacted>@proxy.example:8080'}"
    )
  })
})

describe('providerRequestSecrets', () => {
  const maskEcho = (text: string, apiKeys: string[], extraHeaders: Record<string, string>) =>
    redactSecretLiterals(text, providerRequestSecrets(apiKeys, extraHeaders))

  // Short credentials used to be skipped in headers, and short keys were masked inside ordinary words.
  it.each([
    ['in prose', 'k1, ab and xy were rejected', `${REDACTED}, ${REDACTED} and ${REDACTED} were rejected`],
    ['with its header', 'got Token ab; sid=xy', `got ${REDACTED}; ${REDACTED}`],
    ['in JSON', '{"key":"k1","sid":"xy"}', `{"key":"${REDACTED}","sid":"${REDACTED}"}`],
    ['after an escaped line break', '{"error":"rejected\\nab"}', `{"error":"rejected\\n${REDACTED}"}`],
    ['in a URL', '/v1/models?key=k1&next=%20ab', `/v1/models?key=${REDACTED}&next=%20${REDACTED}`],
    ['between Chinese characters', '密钥k1无效', `密钥${REDACTED}无效`]
  ])('masks a short key or header credential echoed %s', (_label, echo, masked) => {
    expect(maskEcho(echo, ['k1'], { Authorization: 'Token ab', Cookie: 'sid=xy' })).toBe(masked)
  })

  it('keeps ordinary error text readable next to short credentials and descriptive headers', () => {
    const text = 'HTTP 2 proxy error in the eu: table k12 is not available, retry in 20 s (request req-abc1)'
    const headers = { Authorization: 'Token ab', Cookie: 'sid=xy', 'X-Version': '2', 'X-Region': 'eu' }

    expect(maskEcho(text, ['k1', 'gw7Qx9LmZ2vR4nT8'], headers)).toBe(text)
  })

  it('masks key and custom header values inside longer text and keeps the header names', () => {
    const headers = { 'X-Gateway-Pass': 'hv2Mf6JrX4zP9qL7', 'X-Tenant-Route': 'opaque/tenant route' }
    const echo = [
      'Key prefixgw7Qx9LmZ2vR4nT8suffix is unknown.',
      'X-Gateway-Pass: hv2Mf6JrX4zP9qL7',
      'X-Tenant-Route=opaque%2Ftenant%20route'
    ].join('\n')

    expect(maskEcho(echo, ['gw7Qx9LmZ2vR4nT8'], headers)).toBe(
      [`Key prefix${REDACTED}suffix is unknown.`, `X-Gateway-Pass: ${REDACTED}`, `X-Tenant-Route=${REDACTED}`].join(
        '\n'
      )
    )
  })
})
