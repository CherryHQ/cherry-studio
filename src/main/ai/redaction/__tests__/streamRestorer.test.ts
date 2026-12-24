import { describe, expect, it } from 'vitest'

import { RedactionSessionMapper } from '../sessionMapper'
import { restoreJsonArguments, restoreUnknownValue, StreamRestorer } from '../streamRestorer'

describe('streamRestorer', () => {
  it('reconstructs placeholders split across 1-character chunks without stalling plain text', () => {
    const mapper = new RedactionSessionMapper()
    const token = mapper.getOrCreatePlaceholder('sk-proj-secret-123', 'api_key')
    const restorer = new StreamRestorer(mapper)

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
    const mapper = new RedactionSessionMapper()
    mapper.getOrCreatePlaceholder('alice@example.com', 'email')
    const restorer = new StreamRestorer(mapper)

    expect(restorer.push('array[0] and [CS_bad! ')).toBe('array[0] and [CS_bad! ')
    expect(restorer.push('[CS_EM')).toBe('')
    expect(restorer.flush()).toBe('[CS_EM')
  })

  it('restores JSON tool-call arguments and escapes quotes/newlines safely', () => {
    const mapper = new RedactionSessionMapper()
    const secret = 'pass"with\nnewline'
    const token = mapper.getOrCreatePlaceholder(secret, 'password')

    const parsedResult = restoreJsonArguments(JSON.stringify({ password: token, count: 2 }), mapper)
    expect(JSON.parse(parsedResult.value)).toEqual({ password: secret, count: 2 })
    expect(parsedResult.restoredCount).toBe(1)

    const partialResult = restoreJsonArguments(`{"password":"${token}`, mapper)
    expect(partialResult.value).toBe('{"password":"pass\\"with\\nnewline')
    expect(partialResult.restoredCount).toBe(1)

    const objectResult = restoreUnknownValue({ nested: [token], ok: true }, mapper)
    expect(objectResult.value).toEqual({ nested: [secret], ok: true })
  })

  it('counts only unmapped complete placeholders in output as unrestoredCount', () => {
    const mapper = new RedactionSessionMapper()
    const known = mapper.getOrCreatePlaceholder('alice@example.com', 'email')
    const restorer = new StreamRestorer(mapper)

    const out = restorer.push(`ok ${known} leftover [CS_EMAIL_99]`) + restorer.flush()
    expect(out).toBe('ok alice@example.com leftover [CS_EMAIL_99]')
    expect(restorer.getStats()).toMatchObject({ restoredCount: 1, unrestoredCount: 1 })

    const jsonRes = restoreJsonArguments('{"a":"[CS_PHONE_42]"}', new RedactionSessionMapper())
    expect(jsonRes.restoredCount).toBe(0)
    expect(jsonRes.unrestoredCount).toBe(1)
  })
})
