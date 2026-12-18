import type { JSONSchema7 } from '@ai-sdk/provider'
import { asSchema } from 'ai'
import { expect, it } from 'vitest'

import { genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import { createMcpJsonSchemaValidator } from '@main/ai/tools/adapters/aiSdk/mcpSchema'

import { boundToolSchemaDepth, measureJsonContainerDepth, resolveLocalPointer } from '../toolSchema'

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

it('admits valid MCP arguments after folding a closed object', () => {
  let schema: JSONSchema7 = {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
    minProperties: 1
  }
  let input: unknown = { id: 'abc' }
  for (let i = 0; i < 5; i++) {
    schema = { type: 'object', properties: { child: schema }, required: ['child'] }
    input = { child: input }
  }
  expect(createMcpJsonSchemaValidator(schema)(input).success).toBe(true)
  const bounded = boundToolSchemaDepth(schema, 12).schema
  expect(measureJsonContainerDepth(bounded)).toBeLessThanOrEqual(12)
  expect(createMcpJsonSchemaValidator(bounded)(input).success).toBe(true)
})

it('preserves the original definition map at a depth limit of two', () => {
  const schema = { properties: { x: { $ref: '#/definitions/keep' } }, definitions: { keep: true } }
  boundToolSchemaDepth(schema, 2)
  expect(schema.definitions.keep).toBe(true)
})

it.each([true, false])('repairs a pointer to a folded boolean schema (%s)', (flag) => {
  let tree: JSONSchema7 = { type: 'object', properties: { flag } }
  for (let i = 0; i < 5; i++) tree = { type: 'object', properties: { child: tree } }
  const ref = '#/$defs/T' + '/properties/child'.repeat(5) + '/properties/flag'
  const schema = {
    properties: { f: { $ref: ref }, other: { $ref: '#/$defs/Other' } },
    $defs: { T: tree, Other: { type: 'string' as const } }
  }
  expect(resolveLocalPointer(schema, ref)).toBe(flag)
  const bounded = boundToolSchemaDepth(schema, 12).schema
  expect(bounded.properties?.f).not.toHaveProperty('$ref')
  expect(resolveLocalPointer(bounded, '#/$defs/Other')).toEqual({ type: 'string' })
})

it('declines an unrepresentable array chain and folds a boundary object before losing array items', () => {
  let arr: JSONSchema7 = { type: 'string' }
  for (let i = 0; i < 10; i++) arr = { type: 'array', items: arr }
  const schema: JSONSchema7 = { type: 'object', properties: { arr } }
  expect(boundToolSchemaDepth(schema, 12)).toEqual({ schema, collapsed: false })
  const parent: JSONSchema7 = {
    type: 'object',
    properties: { values: { type: 'array', items: { type: 'number' } } },
    additionalProperties: false
  }
  expect(boundToolSchemaDepth(parent, 3).schema).toEqual({ type: 'object', description: 'Fields: values' })
})
