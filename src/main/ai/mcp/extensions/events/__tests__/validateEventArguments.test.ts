import { describe, expect, it } from 'vitest'

import { validateEventArgumentsAgainstSchema } from '../schemas'

const strictSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { query: { type: 'string' } }
}

describe('validateEventArgumentsAgainstSchema', () => {
  it('rejects unknown arguments named after inherited Object.prototype keys', () => {
    for (const unknownKey of ['toString', '__proto__', 'constructor']) {
      const args = JSON.parse(`{"query":"cherry","${unknownKey}":"unexpected"}`) as Record<string, unknown>
      expect(() => validateEventArgumentsAgainstSchema('component.updated', strictSchema, args)).toThrow(
        `does not accept unknown argument(s): ${unknownKey}`
      )
    }
  })

  it('treats required arguments named after inherited Object.prototype keys as missing', () => {
    expect(() =>
      validateEventArgumentsAgainstSchema('component.updated', { type: 'object', required: ['toString'] }, {})
    ).toThrow('requires argument(s): toString')
  })

  it('still accepts valid arguments', () => {
    expect(() =>
      validateEventArgumentsAgainstSchema('component.updated', strictSchema, { query: 'cherry' })
    ).not.toThrow()
  })
})
