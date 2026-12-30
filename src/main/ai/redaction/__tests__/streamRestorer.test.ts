import { describe, expect, it } from 'vitest'

import { restoreJsonArguments, restoreUnknownValue, StreamRestorer } from '../streamRestorer'

describe('streamRestorer', () => {
  it('reconstructs placeholders split across 1-character chunks without stalling plain text', () => {
    const token = '[CS_API_KEY_1]'
    const restorer = new StreamRestorer(new Map([[token, 'sk-proj-secret-123']]))

    expect(restorer.push('Hello world! ')).toBe('Hello world! ')

    const input = `Use ${token} now.`
    let output = ''
    for (const ch of input) {
      output += restorer.push(ch)
    }
    output += restorer.flush()

    expect(output).toBe('Use sk-proj-secret-123 now.')
    expect(restorer.getStats().restoredCount).toBe(1)
  })

  it('flushes false-start prefixes immediately and never swallows incomplete tokens on abort', () => {
    const restorer = new StreamRestorer(new Map())

    expect(restorer.push('array[0] and [CS_bad! ')).toBe('array[0] and [CS_bad! ')
    expect(restorer.push('[CS_EM')).toBe('')
    expect(restorer.flush()).toBe('[CS_EM')
  })

  it('streams long pending reasoning verbatim when waiting for a possible signature', () => {
    const token = '[CS_EMAIL_1]'
    const restorer = new StreamRestorer(new Map([[token, 'alice@example.test']]))
    expect(restorer.push('Starting ' + token, true)).toBe('Starting ')
    const remainder = 'a'.repeat(8192)
    expect(restorer.push(remainder, true)).toBe(token + remainder)
    expect(restorer.push(token, true) + restorer.flush()).toBe(token)
  })

  it('restores JSON tool-call arguments and escapes quotes/newlines safely', () => {
    const secret = 'pass"with\nnewline'
    const token = '[CS_PASSWORD_1]'
    const mapper = new Map([[token, secret]])

    const parsedResult = restoreJsonArguments(JSON.stringify({ password: token, count: 2 }), mapper)
    expect(JSON.parse(parsedResult.value)).toEqual({ password: secret, count: 2 })
    expect(parsedResult.restoredCount).toBe(1)

    const partialResult = restoreJsonArguments(`{"password":"${token}`, mapper)
    expect(partialResult.value).toBe('{"password":"pass\\"with\\nnewline')
    expect(partialResult.restoredCount).toBe(1)

    const objectResult = restoreUnknownValue({ nested: [token], ok: true }, mapper)
    expect(objectResult.value).toEqual({ nested: [secret], ok: true })
  })

  it('decodes Unicode escapes in JSON placeholders without interpreting literal backslashes', () => {
    const raw = '{"email":"\\u005bCS_EMAIL_1]","literal":"\\\\u005bCS_EMAIL_1]"}'
    const restored = restoreJsonArguments(raw, new Map([['[CS_EMAIL_1]', 'alice@example.test']]))
    expect(JSON.parse(restored.value)).toEqual({ email: 'alice@example.test', literal: '\\u005bCS_EMAIL_1]' })
    expect(restored.restoredCount).toBe(1)
  })

  it('counts only unmapped complete placeholders in output as unrestoredCount', () => {
    const known = '[CS_EMAIL_1]'
    const restorer = new StreamRestorer(new Map([[known, 'alice@example.com']]))

    const out = restorer.push(`ok ${known} leftover [CS_EMAIL_99]`) + restorer.flush()
    expect(out).toBe('ok alice@example.com leftover [CS_EMAIL_99]')
    expect(restorer.getStats()).toMatchObject({ restoredCount: 1, unrestoredCount: 1 })

    const jsonRes = restoreJsonArguments('{"a":"[CS_PHONE_42]"}', new Map())
    expect(jsonRes.restoredCount).toBe(0)
    expect(jsonRes.unrestoredCount).toBe(1)
  })
})
