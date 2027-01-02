import { describe, expect, it, vi } from 'vitest'

import { acpHostError } from '@cherrystudio/agent-runtime-acp/v1'
import { serializeError } from '@main/ai/utils/serializeError'

vi.mock('@main/i18n', () => ({
  t: vi.fn((key: string) => key)
}))

import { acpError } from '../acpError'

function diagnosticOf(failure: unknown): string {
  const message = (failure as Error).message
  return message.slice(message.indexOf('\n') + 1)
}

describe('acpError', () => {
  it('does not start the truncated diagnostic tail on a lone low surrogate', () => {
    // 11 ASCII units, the emoji (2 units), then 3999 ASCII units: the last 4000 units
    // begin on the emoji's low surrogate.
    const detail = `${'x'.repeat(11)}😀${'y'.repeat(3999)}`
    const diagnostic = diagnosticOf(acpError(acpHostError.invalidRequest(detail)))

    expect(diagnostic).toBe('y'.repeat(3999))
    expect(diagnostic.codePointAt(0)).toBe(0x79)
  })

  it('keeps a diagnostic tail of at most 4000 units unchanged', () => {
    const detail = `😀${'y'.repeat(3998)}`
    const diagnostic = diagnosticOf(acpError(acpHostError.invalidRequest(detail)))

    expect(diagnostic).toBe(detail)
  })

  it('explains a request header conversion failure reported by the agent', () => {
    let detail = ''
    try {
      new Headers({ Authorization: 'Bearer 错' })
    } catch (error) {
      detail = (error as Error).message
    }
    expect(detail).toMatch(/index 7.*38169.*greater than 255/)

    const failure = acpError(acpHostError.invalidRequest(detail))

    expect(diagnosticOf(failure)).toBe(detail)
    expect(serializeError(failure)).toMatchObject({ i18nKey: 'provider_request_headers_invalid' })
  })

  it('does not blame request headers when other text only quotes the conversion failure', () => {
    const detail =
      'The model replied: Cannot convert argument to a ByteString because the character at index 7 has a value of 38169 which is greater than 255.'

    expect(acpError(acpHostError.invalidRequest(detail))).not.toHaveProperty('i18nKey')
  })
})
