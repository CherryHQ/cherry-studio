import type { JSONSchema7, LanguageModelV3ToolCall } from '@ai-sdk/provider'
import { InvalidToolInputError, jsonSchema, NoSuchToolError } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { KB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'

const { createExecutor, generateText } = vi.hoisted(() => {
  const generateText = vi.fn()
  return { createExecutor: vi.fn(async () => ({ generateText })), generateText }
})

vi.mock('@cherrystudio/ai-core', () => ({ createExecutor }))

import { createMcpInputSchema } from '../mcpSchema'
import { createAiRepair } from '../repair'

const repair = createAiRepair({
  providerId: 'openai',
  providerSettings: { apiKey: 'test' },
  modelId: 'gpt-4o-mini'
})

const inputErr = new InvalidToolInputError({
  toolName: KB_SEARCH_TOOL_NAME,
  toolInput: '{}',
  cause: new Error('expected query, got q')
})

const noSuchToolErr = new NoSuchToolError({ toolName: 'mystery' })
const querySchema = z.object({ query: z.string() })

function makeToolCall(toolName: string, input: unknown): LanguageModelV3ToolCall {
  return {
    type: 'tool-call',
    toolCallType: 'function',
    toolCallId: 'tc-1',
    toolName,
    input: typeof input === 'string' ? input : JSON.stringify(input)
  } as unknown as LanguageModelV3ToolCall
}

async function callRepair(
  toolCall: LanguageModelV3ToolCall,
  error: InvalidToolInputError | NoSuchToolError = inputErr
) {
  return repair({
    system: undefined,
    messages: [],
    toolCall,
    tools: { [KB_SEARCH_TOOL_NAME]: { inputSchema: querySchema } },
    inputSchema: async () => ({ type: 'object', properties: { query: { type: 'string' } } }) as never,
    error
  })
}

describe('createAiRepair', () => {
  beforeEach(() => {
    createExecutor.mockClear()
    generateText.mockReset()
  })

  it('asks ai-core generateText with Output.object and returns the structured repair', async () => {
    generateText.mockResolvedValue({ output: { query: 'hello world' } })

    const repaired = await callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }))

    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!.input)).toEqual({ query: 'hello world' })
    expect(createExecutor).toHaveBeenCalledWith('openai', { apiKey: 'test' }, undefined)
    const [params] = generateText.mock.calls[0]
    expect(params.model).toBe('gpt-4o-mini')
    expect(params.prompt).toContain(KB_SEARCH_TOOL_NAME)
    // Structured-output mode is engaged via output
    expect(params.output).toBeDefined()
  })

  it('re-parses a double-encoded original call without asking the model', async () => {
    const doubleEncoded = JSON.stringify(JSON.stringify({ query: 'hello world' }))
    const repaired = await callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, doubleEncoded))

    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!.input)).toEqual({ query: 'hello world' })
    expect(generateText).not.toHaveBeenCalled()
  })

  it('rejects a JSON Schema repair that violates uniqueItems', async () => {
    const schemaJson: JSONSchema7 = {
      type: 'object',
      properties: { tags: { type: 'array', items: { type: 'string' }, uniqueItems: true } },
      required: ['tags'],
      additionalProperties: false
    }
    generateText.mockResolvedValue({ output: { tags: ['duplicate', 'duplicate'] } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_search', 'not json at all'),
      tools: { mcp_search: { inputSchema: jsonSchema(schemaJson) } },
      inputSchema: async () => schemaJson,
      error: inputErr
    })

    expect(repaired).toBeNull()
  })

  it('rejects a JSON Schema repair that violates contains', async () => {
    const schemaJson: JSONSchema7 = {
      type: 'object',
      properties: {
        values: { type: 'array', items: { type: 'number' }, contains: { const: 42 } }
      },
      required: ['values'],
      additionalProperties: false
    }
    generateText.mockResolvedValue({ output: { values: [1, 2] } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_search', 'not json at all'),
      tools: { mcp_search: { inputSchema: jsonSchema(schemaJson) } },
      inputSchema: async () => schemaJson,
      error: inputErr
    })

    expect(repaired).toBeNull()
  })

  it('rejects a JSON Schema repair that violates Draft 2020-12 unevaluatedProperties', async () => {
    const schemaJson = {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      unevaluatedProperties: false
    } as JSONSchema7
    generateText.mockResolvedValue({ output: { query: 'hello world', unexpected: true } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_search', 'not json at all'),
      tools: { mcp_search: { inputSchema: jsonSchema(schemaJson) } },
      inputSchema: async () => schemaJson,
      error: inputErr
    })

    expect(repaired).toBeNull()
  })

  it('unwraps a single arguments envelope when only its contents match the JSON Schema', async () => {
    const schemaJson: JSONSchema7 = {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false
    }
    generateText.mockResolvedValue({ output: { arguments: { query: 'hello world' } } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_search', { q: 'hello world' }),
      tools: { mcp_search: { inputSchema: jsonSchema(schemaJson) } },
      inputSchema: async () => schemaJson,
      error: inputErr
    })

    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!.input)).toEqual({ query: 'hello world' })
  })

  it('preserves an arguments field accepted by the tool schema', async () => {
    const schema = z.object({ arguments: z.object({ query: z.string() }) })
    generateText.mockResolvedValue({ output: { arguments: { query: 'hello world' } } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('arguments_tool', { query: 'hello world' }),
      tools: { arguments_tool: { inputSchema: schema } },
      inputSchema: async () => z.toJSONSchema(schema) as never,
      error: inputErr
    })

    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!.input)).toEqual({ arguments: { query: 'hello world' } })
  })

  it('returns null when generateText returns no structured output', async () => {
    generateText.mockResolvedValue({ output: undefined, text: 'sorry, cannot fix' })
    expect(await callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, {}))).toBeNull()
  })

  it('returns null when the structured repair still violates the tool schema', async () => {
    generateText.mockResolvedValue({ output: { query: 42 } })

    expect(await callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, { q: 42 }))).toBeNull()
  })

  it('returns null on non-input errors (NoSuchTool is the model picking a wrong tool name)', async () => {
    expect(await callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hi' }), noSuchToolErr)).toBeNull()
    expect(generateText).not.toHaveBeenCalled()
  })

  it('returns null when the input schema cannot be resolved', async () => {
    const result = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hi' }),
      tools: {},
      inputSchema: async () => {
        throw new Error('unknown tool')
      },
      error: inputErr
    })
    expect(result).toBeNull()
    expect(generateText).not.toHaveBeenCalled()
  })

  it('strips propertyNames only from schema positions without mutating the original schema', async () => {
    const buildSchema = (): JSONSchema7 => ({
      type: 'object',
      propertyNames: { minLength: 1 },
      properties: {
        options: {
          type: 'object',
          propertyNames: { pattern: '^[a-z]+$' },
          additionalProperties: { type: 'string' }
        },
        propertyNames: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            propertyNames: { pattern: '^i' },
            additionalProperties: { type: 'number' }
          }
        }
      },
      required: ['options', 'propertyNames'],
      default: { propertyNames: 'keep' },
      dependencies: {
        options: ['propertyNames'],
        extra: { type: 'object', propertyNames: { pattern: '^x' }, additionalProperties: false }
      },
      $defs: {
        entry: { type: 'object', propertyNames: { pattern: '^k' }, additionalProperties: { type: 'string' } }
      },
      anyOf: [{ type: 'object', propertyNames: { pattern: '^[a-zA-Z]+$' } }]
    })
    const schemaJson = buildSchema()
    const originalSnapshot = buildSchema()
    generateText.mockResolvedValue({ output: { options: { valid: 'ok' }, propertyNames: 'keep' } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_tool', { options: { BAD: 'x' } }),
      tools: { mcp_tool: { inputSchema: jsonSchema(schemaJson) } },
      inputSchema: async () => schemaJson,
      error: inputErr
    })

    const responseFormat = await generateText.mock.calls[0][0].output.responseFormat
    expect(responseFormat.type).toBe('json')
    expect(responseFormat.schema).toEqual({
      type: 'object',
      properties: {
        options: { type: 'object', additionalProperties: { type: 'string' } },
        propertyNames: { type: 'string' },
        items: { type: 'array', items: { type: 'object', additionalProperties: { type: 'number' } } }
      },
      required: ['options', 'propertyNames'],
      default: { propertyNames: 'keep' },
      dependencies: {
        options: ['propertyNames'],
        extra: { type: 'object', additionalProperties: false }
      },
      $defs: { entry: { type: 'object', additionalProperties: { type: 'string' } } },
      anyOf: [{ type: 'object' }]
    })
    expect(schemaJson).toEqual(originalSnapshot)
    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!.input)).toEqual({ options: { valid: 'ok' }, propertyNames: 'keep' })
  })

  const propertyNamesSchema: JSONSchema7 = {
    type: 'object',
    properties: {
      options: {
        type: 'object',
        propertyNames: { pattern: '^[a-z]+$' },
        additionalProperties: { type: 'string' }
      }
    },
    required: ['options'],
    additionalProperties: false
  }

  it.each([
    ['createMcpInputSchema', createMcpInputSchema],
    ['raw jsonSchema', jsonSchema]
  ])('repairs valid keys after stripping outbound propertyNames (%s)', async (_label, buildInputSchema) => {
    generateText.mockResolvedValue({ output: { options: { valid: 'ok' } } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_tool', { options: { INVALID: 'bad' } }),
      tools: { mcp_tool: { inputSchema: buildInputSchema(propertyNamesSchema) } },
      inputSchema: async () => propertyNamesSchema,
      error: inputErr
    })

    const responseFormat = await generateText.mock.calls[0][0].output.responseFormat
    expect(responseFormat.schema.properties.options).toEqual({
      type: 'object',
      additionalProperties: { type: 'string' }
    })
    expect(responseFormat.schema.required).toEqual(['options'])
    expect(responseFormat.schema.additionalProperties).toBe(false)
    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!.input)).toEqual({ options: { valid: 'ok' } })
  })

  it.each([
    ['createMcpInputSchema', createMcpInputSchema],
    ['raw jsonSchema', jsonSchema]
  ])('still rejects invalid keys locally against original propertyNames (%s)', async (_label, buildInputSchema) => {
    generateText.mockResolvedValue({ output: { options: { INVALID_KEY: 'v' } } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_tool', { options: { BAD: 'x' } }),
      tools: { mcp_tool: { inputSchema: buildInputSchema(propertyNamesSchema) } },
      inputSchema: async () => propertyNamesSchema,
      error: inputErr
    })

    const responseFormat = await generateText.mock.calls[0][0].output.responseFormat
    expect(responseFormat.schema.properties.options).not.toHaveProperty('propertyNames')
    expect(repaired).toBeNull()
  })

  it('forwards schemas without propertyNames unchanged', async () => {
    const schemaJson: JSONSchema7 = {
      type: 'object',
      properties: { query: { type: 'string', pattern: '^[a-z]+$' } },
      required: ['query'],
      additionalProperties: false
    }
    generateText.mockResolvedValue({ output: { query: 'hello' } })

    const repaired = await repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_tool', { query: 'BAD' }),
      tools: { mcp_tool: { inputSchema: jsonSchema(schemaJson) } },
      inputSchema: async () => schemaJson,
      error: inputErr
    })

    const responseFormat = await generateText.mock.calls[0][0].output.responseFormat
    expect(responseFormat.schema).toEqual(schemaJson)
    expect(JSON.parse(repaired!.input)).toEqual({ query: 'hello' })
  })
})
