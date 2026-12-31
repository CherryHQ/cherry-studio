import { describe, expect, it } from 'vitest'

import { isPortableSchemaPattern, normalizeRootObjectSchema, stripIncompatibleSchemaPatterns } from '../tools'

describe('toolSchema', () => {
  it('resolves root $ref and promotes combinator schemas to root object', () => {
    const normalized = normalizeRootObjectSchema({
      $ref: '#/$defs/Input',
      $defs: {
        Input: {
          anyOf: [
            { type: 'object', properties: { a: { type: 'string' } } },
            { type: 'object', properties: { b: { type: 'number' } } }
          ]
        }
      }
    })
    expect(normalized.type).toBe('object')
    expect(normalized.properties).toHaveProperty('a')
    expect(normalized.properties).toHaveProperty('b')
  })

  it('strips non-portable regex escapes from schema patterns without mutating object property named pattern', () => {
    expect(isPortableSchemaPattern('^[a-z]+$')).toBe(true)
    expect(isPortableSchemaPattern('^\\u0041+$')).toBe(false)

    const cleaned = stripIncompatibleSchemaPatterns({
      type: 'object',
      properties: {
        pattern: { type: 'string', pattern: '^\\u0041+$' },
        safe: { type: 'string', pattern: '^[a-z]+$' }
      }
    })
    expect(cleaned.properties.pattern).toEqual({ type: 'string' })
    expect(cleaned.properties.safe).toEqual({ type: 'string', pattern: '^[a-z]+$' })
  })
})
