import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { isOpenAiStrictCompatibleSchema, resolveGatewayStrictJsonSchema } from '../../prepareGatewayMessage'

const open = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
const closed = { ...open, additionalProperties: false }
const nested = (answer: unknown) => ({ ...closed, properties: { answer } })

describe('OpenAI strict output schema compatibility', () => {
  it.each([
    open,
    { ...open, additionalProperties: true },
    { ...open, additionalProperties: { type: 'string' } },
    { ...closed, required: [] },
    { ...closed, oneOf: [closed] },
    { ...closed, patternProperties: {} },
    { type: 'array', items: closed },
    { ...closed, $ref: '#/$defs/value' },
    { ...closed, anyOf: [closed] },
    nested({}),
    nested(open),
    nested({ type: ['object', 'null'] }),
    nested({ type: 'array', items: open }),
    nested({ type: 'array', items: [open] }),
    nested({ type: 'array', prefixItems: [open] }),
    nested({ anyOf: [closed, open] }),
    nested({ allOf: [open] }),
    { ...closed, $defs: { value: open } },
    { ...closed, definitions: { value: open } }
  ])('opts out for incompatible schema %j', (schema) => {
    expect(isOpenAiStrictCompatibleSchema(schema)).toBe(false)
  })

  it('accepts closed objects in arrays, nullable unions and shared definitions', () => {
    const schema = {
      ...nested({ type: 'array', items: { anyOf: [{ $ref: '#/$defs/item' }, { type: 'null' }, closed] } }),
      $defs: { item: closed }
    }
    expect(isOpenAiStrictCompatibleSchema(schema)).toBe(true)
  })

  it('opts out for a circular schema', () => {
    const schema = nested(null)
    schema.properties.answer = schema
    expect(isOpenAiStrictCompatibleSchema(schema)).toBe(false)
  })
})

describe('gateway output strictness', () => {
  const params = { output_config: { format: { type: 'json_schema', schema: open } } }
  it.each([
    ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
    ENDPOINT_TYPE.OLLAMA_CHAT,
    undefined
  ])('leaves %s untouched', (endpoint) => {
    expect(resolveGatewayStrictJsonSchema('anthropic', params, endpoint)).toBeUndefined()
  })

  it.each([ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])(
    'keeps schema defaults and explicit choices for %s',
    (endpoint) => {
      expect(resolveGatewayStrictJsonSchema('anthropic', params, endpoint)).toBe(false)
      expect(
        resolveGatewayStrictJsonSchema(
          'anthropic',
          { output_config: { format: { type: 'json_schema', schema: closed } } },
          endpoint
        )
      ).toBeUndefined()
      expect(resolveGatewayStrictJsonSchema('gemini', { generationConfig: { responseSchema: open } }, endpoint)).toBe(
        false
      )
      expect(
        resolveGatewayStrictJsonSchema(
          'gemini',
          { generationConfig: { responseJsonSchema: open, responseSchema: closed } },
          endpoint
        )
      ).toBe(false)
      expect(resolveGatewayStrictJsonSchema('anthropic', {}, endpoint)).toBeUndefined()
      expect(
        resolveGatewayStrictJsonSchema('openai', { response_format: { type: 'json_object' } }, endpoint)
      ).toBeUndefined()
      for (const [schema, strict, expected] of [
        [open, undefined, false],
        [closed, undefined, undefined],
        [closed, false, false],
        [open, true, true]
      ] as const) {
        const config = { schema, strict }
        expect(
          resolveGatewayStrictJsonSchema(
            'openai-responses',
            { text: { format: { type: 'json_schema', ...config } } },
            endpoint
          )
        ).toBe(expected)
        expect(
          resolveGatewayStrictJsonSchema(
            'openai',
            { response_format: { type: 'json_schema', json_schema: config } },
            endpoint
          )
        ).toBe(expected)
      }
    }
  )
})
