import type { JSONSchema7 } from '@ai-sdk/provider'
import { asSchema } from 'ai'
import { expect, it } from 'vitest'

import { genUiInputSchema } from '@cherrystudio/gen-ui-protocol'

import { boundToolSchemaDepth, measureJsonContainerDepth } from '../toolSchema'

it('leaves schemas exactly at the limit untouched, including shared subtrees', () => {
  const shared: JSONSchema7 = { type: 'string', enum: ['a', 'b'] }
  const schema: JSONSchema7 = { properties: { a: shared, b: { items: shared } } }
  expect(measureJsonContainerDepth(schema)).toBe(5)
  expect(boundToolSchemaDepth(schema, 5).schema).toBe(schema)
})

it('bounds the real render_ui schema without mutating its validator input', async () => {
  const schema = await asSchema(genUiInputSchema).jsonSchema
  const original = JSON.stringify(schema)
  const bounded = boundToolSchemaDepth(schema, 12)
  expect(bounded.collapsed).toBe(true)
  expect(measureJsonContainerDepth(bounded.schema)).toBeLessThanOrEqual(12)
  expect(JSON.stringify(schema)).toBe(original)
})

it('keeps leaf hints, removes dangling required and unused definitions, and terminates cycles', () => {
  const schema: JSONSchema7 = {
    type: 'object',
    properties: {
      mode: { type: ['string', 'null'], enum: ['a', 'b', null] },
      nested: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] }
    },
    definitions: { unused: { items: { type: 'string' } } }
  }
  schema.properties!.loop = schema
  const result = boundToolSchemaDepth(schema, 3).schema
  expect(result.properties?.mode).toMatchObject({ type: 'string', description: expect.stringContaining('a, b') })
  expect(result.properties?.nested).not.toHaveProperty('required')
  expect(result.definitions).toBeUndefined()
  expect(measureJsonContainerDepth(result)).toBeLessThanOrEqual(3)
})

it('keeps reachable definitions and simplifies references whose targets were folded away', () => {
  const schema: JSONSchema7 = {
    type: 'object',
    properties: { mode: { $ref: '#/$defs/Mode%20Name' }, child: { $ref: '#/$defs/Tree/properties/child' } },
    $defs: {
      'Mode Name': { type: 'string' },
      Tree: { type: 'object', properties: { child: { type: 'object', properties: { nested: { type: 'string' } } } } },
      unused: { type: 'number' }
    }
  }
  const { schema: bounded } = boundToolSchemaDepth(schema, 4)
  expect(bounded).toMatchObject({
    $defs: { 'Mode Name': { type: 'string' } },
    properties: { child: { type: 'object' } }
  })
  expect(bounded.properties?.child).not.toHaveProperty('$ref')
  expect(bounded).not.toHaveProperty('$defs.unused')
})
