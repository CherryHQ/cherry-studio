import { describe, expect, it } from 'vitest'

import { createMcpInputSchema } from '../../mcpSchema'

describe('createMcpInputSchema', () => {
  it.each([undefined, 'object'] as const)('preserves root references without adding siblings (type=%s)', (type) => {
    const input = {
      ...(type ? { type } : {}),
      $ref: '#/$defs/Input',
      $defs: {
        Input: { type: 'object' as const, properties: { query: { type: 'string' as const } }, required: ['query'] }
      }
    }
    expect(createMcpInputSchema(input).jsonSchema).toEqual(input)
    expect(input).not.toHaveProperty('properties')
  })

  it('fills in an object type and empty properties for parameterless tools', () => {
    const schema = createMcpInputSchema({})

    expect(schema.jsonSchema).toEqual({ type: 'object', properties: {} })
  })

  it('adds properties when an object schema omits them', () => {
    const schema = createMcpInputSchema({ type: 'object' })

    expect(schema.jsonSchema).toEqual({ type: 'object', properties: {} })
  })

  it('keeps existing parameters unchanged', () => {
    const input = { type: 'object' as const, properties: { path: { type: 'string' as const } }, required: ['path'] }
    const schema = createMcpInputSchema(input)

    expect(schema.jsonSchema).toEqual(input)
    expect(input).toEqual({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] })
  })

  it('accepts boolean arguments for MCP schemas that use the bool alias', () => {
    const schema = createMcpInputSchema({
      type: 'object',
      properties: {
        enabled: { $ref: '#/$defs/Flag' },
        flags: { type: 'array', items: { type: ['bool', 'null'] } },
        label: { const: { type: 'bool' } }
      },
      required: ['enabled', 'flags'],
      $defs: { Flag: { type: 'bool' } }
    } as never)

    expect(schema.jsonSchema).toMatchObject({
      properties: {
        flags: { items: { type: ['boolean', 'null'] } },
        label: { const: { type: 'bool' } }
      },
      $defs: { Flag: { type: 'boolean' } }
    })
    expect(schema.validate!({ enabled: false, flags: [true, null] })).toMatchObject({ success: true })
    expect(schema.validate!({ enabled: 'false', flags: [] })).toMatchObject({ success: false })
    expect(schema.validate!({ enabled: true, flags: ['true'] })).toMatchObject({ success: false })
  })

  it('normalizes schema dependencies while preserving property names in dependency lists', () => {
    const schema = createMcpInputSchema({
      type: 'object',
      dependencies: {
        bool: { properties: { confirmed: { type: 'bool' } } },
        confirmed: ['bool']
      }
    } as never)

    expect(schema.jsonSchema).toMatchObject({
      dependencies: { bool: { properties: { confirmed: { type: 'boolean' } } }, confirmed: ['bool'] }
    })
    expect(schema.validate!({ bool: 1, confirmed: false })).toMatchObject({ success: true })
    expect(schema.validate!({ bool: 1, confirmed: 'false' })).toMatchObject({ success: false })
    expect(schema.validate!({ confirmed: true })).toMatchObject({ success: false })
  })

  it('normalizes boolean types for unevaluated array items and object properties', () => {
    const schema = createMcpInputSchema({
      type: 'object',
      properties: { flags: { type: 'array', unevaluatedItems: { type: 'bool' } } },
      unevaluatedProperties: { type: 'bool' }
    } as never)

    expect(schema.jsonSchema).toMatchObject({
      properties: { flags: { unevaluatedItems: { type: 'boolean' } } },
      unevaluatedProperties: { type: 'boolean' }
    })
    expect(schema.validate!({ flags: [true], debug: false })).toMatchObject({ success: true })
    expect(schema.validate!({ flags: ['true'] })).toMatchObject({ success: false })
    expect(schema.validate!({ debug: 'false' })).toMatchObject({ success: false })
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['string', 'object'],
    ['boolean', true],
    ['array', []],
    ['non-object type', { type: 'string', minLength: 1 }],
    ['non-object type array', { type: ['string', 'number'] }]
  ])('normalizes %s root schema to a valid object schema for local validation and wire use', (_label, input) => {
    const schema = createMcpInputSchema(input as never)

    expect(schema.jsonSchema).toEqual({ type: 'object', properties: {} })
    expect(schema.validate!({})).toMatchObject({ success: true })
  })

  it('normalizes nullable object and root combinator MCP schemas to type object', () => {
    const nullable = createMcpInputSchema({
      type: ['object', 'null'] as never,
      properties: { query: { type: 'string' } }
    })
    expect(nullable.jsonSchema).toEqual({
      type: 'object',
      properties: { query: { type: 'string' } }
    })

    const union = createMcpInputSchema({
      anyOf: [
        { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] }
      ]
    } as never)
    expect(union.jsonSchema).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' }, slug: { type: 'string' } }
    })
    expect(union.validate!({ id: 'abc' })).toMatchObject({ success: true })
    expect(union.validate!({ other: 1 })).toMatchObject({ success: false })
  })
})
