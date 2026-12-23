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

  it('reports the repair generation usage to the auxiliary budget counter', async () => {
    const onAuxiliaryTokenUsage = vi.fn()
    const trackedRepair = createAiRepair({
      providerId: 'openai',
      providerSettings: { apiKey: 'test' },
      modelId: 'gpt-4o-mini',
      onAuxiliaryTokenUsage
    })
    generateText.mockResolvedValue({
      output: { query: 'hello world' },
      usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 }
    })

    const repaired = await trackedRepair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }),
      tools: { [KB_SEARCH_TOOL_NAME]: { inputSchema: querySchema } },
      inputSchema: async () => ({ type: 'object', properties: { query: { type: 'string' } } }) as never,
      error: inputErr
    })

    expect(repaired).not.toBeNull()
    expect(onAuxiliaryTokenUsage).toHaveBeenCalledWith(42)
  })

  it('charges every billed retry attempt to the auxiliary budget counter, not only the successful one', async () => {
    const onAuxiliaryTokenUsage = vi.fn()
    const trackedRepair = createAiRepair({
      providerId: 'openai',
      providerSettings: { apiKey: 'test' },
      modelId: 'gpt-4o-mini',
      retryInvalidOutput: true,
      onAuxiliaryTokenUsage
    })
    // Simulate the executor: apply the repair's model wrapper (tracking
    // middleware under ai-retry's invalid-output retry) to a fake provider
    // model whose first attempt returns unusable structured output and
    // whose retry succeeds. Each attempt reports V3 nested usage; the
    // executor-level result only carries the final attempt's flat usage.
    const attemptUsages = [
      {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 }
      },
      {
        inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 }
      }
    ]
    const attemptTexts = ['not json at all', JSON.stringify({ query: 'hello world' })]
    generateText.mockImplementation(async (...args: unknown[]) => {
      const wrapModel = args[1] as (model: unknown) => { doGenerate: (options: unknown) => Promise<unknown> }
      let attempt = 0
      const fakeModel = {
        specificationVersion: 'v3',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        supportedUrls: {},
        doGenerate: async () => {
          const index = attempt++
          return {
            content: [{ type: 'text', text: attemptTexts[index] }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: attemptUsages[index],
            warnings: []
          }
        },
        doStream: vi.fn()
      }
      const model = wrapModel(fakeModel)
      await model.doGenerate({})
      return {
        output: { query: 'hello world' },
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 }
      }
    })

    const repaired = await trackedRepair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }),
      tools: { [KB_SEARCH_TOOL_NAME]: { inputSchema: querySchema } },
      inputSchema: async () => ({ type: 'object', properties: { query: { type: 'string' } } }) as never,
      error: inputErr
    })

    expect(repaired).not.toBeNull()
    // 15 (discarded first attempt) + 25 (successful retry); the final flat
    // usage must not be charged a second time on top.
    expect(onAuxiliaryTokenUsage.mock.calls.map(([total]) => total)).toEqual([15, 25])
  })

  it('does not start another billed repair generation once a charged attempt exhausts the task token budget', async () => {
    let charged = 0
    const onAuxiliaryTokenUsage = vi.fn((totalTokens: number) => {
      charged += totalTokens
    })
    const trackedRepair = createAiRepair({
      providerId: 'openai',
      providerSettings: { apiKey: 'test' },
      modelId: 'gpt-4o-mini',
      retryInvalidOutput: true,
      onAuxiliaryTokenUsage,
      // The first attempt bills 15 tokens; at a 15-token task cap that
      // charge alone exhausts the budget.
      isTokenBudgetExhausted: () => charged >= 15
    })
    const attemptUsages = [
      {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 }
      },
      {
        inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 }
      }
    ]
    const attemptTexts = ['not json at all', JSON.stringify({ query: 'hello world' })]
    let attempts = 0
    generateText.mockImplementation(async (...args: unknown[]) => {
      const wrapModel = args[1] as (model: unknown) => { doGenerate: (options: unknown) => Promise<unknown> }
      const fakeModel = {
        specificationVersion: 'v3',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        supportedUrls: {},
        doGenerate: async () => {
          const index = attempts++
          return {
            content: [{ type: 'text', text: attemptTexts[index] }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: attemptUsages[index],
            warnings: []
          }
        },
        doStream: vi.fn()
      }
      const model = wrapModel(fakeModel)
      await model.doGenerate({})
      return {
        output: { query: 'hello world' },
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 }
      }
    })

    await trackedRepair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }),
      tools: { [KB_SEARCH_TOOL_NAME]: { inputSchema: querySchema } },
      inputSchema: async () => ({ type: 'object', properties: { query: { type: 'string' } } }) as never,
      error: inputErr
    })

    // The executor mock bypasses output parsing, so the repair result is
    // not the assertion: no second provider call may be billed after the
    // first attempt's charge exhausts the budget.
    expect(attempts).toBe(1)
    expect(onAuxiliaryTokenUsage.mock.calls.map(([total]) => total)).toEqual([15])
  })

  it('propagates the task token budget error instead of returning null when already exhausted', async () => {
    const budgetError = Object.assign(new Error('task budget reached'), {
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
    const trackedRepair = createAiRepair({
      providerId: 'openai',
      providerSettings: { apiKey: 'test' },
      modelId: 'gpt-4o-mini',
      retryInvalidOutput: true,
      onAuxiliaryTokenUsage: vi.fn(),
      isTokenBudgetExhausted: () => true,
      assertCanGenerate: () => {
        throw budgetError
      }
    })
    let attempts = 0
    generateText.mockImplementation(async (...args: unknown[]) => {
      const wrapModel = args[1] as (model: unknown) => { doGenerate: (options: unknown) => Promise<unknown> }
      const fakeModel = {
        specificationVersion: 'v3',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        supportedUrls: {},
        doGenerate: async () => {
          attempts++
          return {
            content: [{ type: 'text', text: '{}' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 }
            },
            warnings: []
          }
        },
        doStream: vi.fn()
      }
      const model = wrapModel(fakeModel)
      await model.doGenerate({})
      return { output: { query: 'hello world' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
    })

    // Returning null here would let the loop bill another main call past the
    // cap; the budget error must surface as the repair's terminal outcome.
    await expect(
      trackedRepair({
        system: undefined,
        messages: [],
        toolCall: makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }),
        tools: { [KB_SEARCH_TOOL_NAME]: { inputSchema: querySchema } },
        inputSchema: async () => ({ type: 'object', properties: { query: { type: 'string' } } }) as never,
        error: inputErr
      })
    ).rejects.toBe(budgetError)
    expect(attempts).toBe(0)
  })

  it('propagates the task token budget error when a charged invalid attempt exhausts the cap', async () => {
    let charged = 0
    const budgetError = Object.assign(new Error('task budget reached'), {
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
    const assertCanGenerate = () => {
      if (charged >= 15) throw budgetError
    }
    const trackedRepair = createAiRepair({
      providerId: 'openai',
      providerSettings: { apiKey: 'test' },
      modelId: 'gpt-4o-mini',
      retryInvalidOutput: true,
      onAuxiliaryTokenUsage: (totalTokens: number) => {
        charged += totalTokens
      },
      isTokenBudgetExhausted: () => charged >= 15,
      assertCanGenerate
    })
    let attempts = 0
    generateText.mockImplementation(async (...args: unknown[]) => {
      const wrapModel = args[1] as (model: unknown) => { doGenerate: (options: unknown) => Promise<unknown> }
      const fakeModel = {
        specificationVersion: 'v3',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        supportedUrls: {},
        doGenerate: async () => {
          attempts++
          return {
            content: [{ type: 'text', text: 'not json at all' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 }
            },
            warnings: []
          }
        },
        doStream: vi.fn()
      }
      const model = wrapModel(fakeModel)
      await model.doGenerate({})
      // The executor's structured-output parsing rejects the invalid attempt
      // (no retry: the charge exhausted the cap), so no output is produced.
      return { output: undefined, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
    })

    await expect(
      trackedRepair({
        system: undefined,
        messages: [],
        toolCall: makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hello world' }),
        tools: { [KB_SEARCH_TOOL_NAME]: { inputSchema: querySchema } },
        inputSchema: async () => ({ type: 'object', properties: { query: { type: 'string' } } }) as never,
        error: inputErr
      })
    ).rejects.toBe(budgetError)
    expect(attempts).toBe(1)
    expect(charged).toBe(15)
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
})
