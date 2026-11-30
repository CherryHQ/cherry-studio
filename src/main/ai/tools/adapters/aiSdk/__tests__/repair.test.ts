import type { JSONSchema7, LanguageModelV3ToolCall } from '@ai-sdk/provider'
import { generateText as sdkGenerateText, InvalidToolInputError, jsonSchema, NoSuchToolError } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { KB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'

const { createExecutor, generateText } = vi.hoisted(() => {
  const generateText = vi.fn()
  return { createExecutor: vi.fn(async () => ({ generateText })), generateText }
})

vi.mock('@cherrystudio/ai-core', () => ({ createExecutor }))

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
    createExecutor.mockReset().mockResolvedValue({ generateText })
  })

  it('asks ai-core generateText with Output.object and returns the structured repair', async () => {
    generateText.mockResolvedValue({ output: { query: 'hello world' } })

    const repaired = await callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }))

    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!.input)).toEqual({ query: 'hello world' })
    expect(generateText).toHaveBeenCalledTimes(1)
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

  it('disables SDK retries so one bad tool call cannot multiply repair requests', async () => {
    generateText.mockResolvedValue({ output: { query: 'hello world' } })

    await callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }))

    expect(generateText.mock.calls[0][0].maxRetries).toBe(0)
  })

  it('makes only one model request when a repair response is schema-invalid', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: {
        content: [{ type: 'text', text: '{"query":42}' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 5, text: 5, reasoning: undefined }
        },
        warnings: []
      }
    })
    generateText.mockImplementation((options, transform) =>
      sdkGenerateText({ ...options, model: transform ? transform(model) : model })
    )
    const chatRepairContext = {
      providerId: 'openai' as const,
      providerSettings: { apiKey: 'test' },
      modelId: 'gpt-4o-mini',
      retryInvalidOutput: true
    }
    const repairWithRetry = createAiRepair(chatRepairContext)
    const repaired = await repairWithRetry({
      system: undefined,
      messages: [],
      toolCall: makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello' }),
      tools: { [KB_SEARCH_TOOL_NAME]: { inputSchema: querySchema } },
      inputSchema: async () => z.toJSONSchema(querySchema) as never,
      error: inputErr
    })

    expect(repaired).toBeNull()
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(generateText).toHaveBeenCalledTimes(1)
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
})
