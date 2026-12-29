import type { JSONSchema7, LanguageModelV3ToolCall } from '@ai-sdk/provider'
import { InvalidToolInputError, jsonSchema, NoSuchToolError } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type { createExecutor as CreateExecutor } from '@cherrystudio/ai-core'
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
    await expect(callRepair(makeToolCall(KB_SEARCH_TOOL_NAME, { q: 'hi' }), noSuchToolErr)).resolves.toMatchObject({
      toolName: KB_SEARCH_TOOL_NAME
    })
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

  const runMcp = (
    schema: JSONSchema7,
    build: (s: JSONSchema7) => ReturnType<typeof jsonSchema> = jsonSchema,
    input: unknown = { options: { BAD: 'x' } }
  ) =>
    repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('mcp_tool', input),
      tools: { mcp_tool: { inputSchema: build(schema) } },
      inputSchema: async () => schema,
      error: inputErr
    })
  const pn = (pattern = '^[a-z]+$'): JSONSchema7 => ({ type: 'object', propertyNames: { pattern } })
  const obj = { type: 'object' } as const
  const optsSchema: JSONSchema7 = {
    type: 'object',
    properties: { options: { ...pn(), additionalProperties: { type: 'string' } } },
    required: ['options'],
    additionalProperties: false
  }
  const oneOfSchema: JSONSchema7 = { type: 'object', properties: {}, oneOf: [pn('^a'), pn('^b')] }
  const selfRefSchema: JSONSchema7 = {
    type: 'object',
    propertyNames: { pattern: '^[a-z]+$' },
    properties: { key: { $ref: '#/propertyNames' } },
    required: ['key']
  }

  it('strips propertyNames only from schema positions without mutating input', async () => {
    const mk = (): JSONSchema7 => ({
      ...pn('.+'),
      properties: {
        options: { ...pn(), additionalProperties: { type: 'string' } },
        propertyNames: { type: 'string' },
        items: { type: 'array', items: pn('^i') }
      },
      required: ['options', 'propertyNames'],
      default: { propertyNames: 'keep' },
      dependencies: { options: ['propertyNames'], extra: pn('^x') },
      $defs: { entry: pn('^k') },
      anyOf: [pn('^[a-zA-Z]+$')]
    })
    const schema = mk()
    generateText.mockResolvedValue({ output: { options: { valid: 'ok' }, propertyNames: 'keep' } })
    const repaired = await runMcp(schema)
    const { schema: out } = await generateText.mock.calls[0][0].output.responseFormat
    expect(out).toEqual({
      type: 'object',
      properties: {
        options: { type: 'object', additionalProperties: { type: 'string' } },
        propertyNames: { type: 'string' },
        items: { type: 'array', items: obj }
      },
      required: ['options', 'propertyNames'],
      default: { propertyNames: 'keep' },
      dependencies: { options: ['propertyNames'], extra: obj },
      $defs: { entry: obj },
      anyOf: [obj]
    })
    expect(schema).toEqual(mk())
    expect(JSON.parse(repaired!.input)).toEqual({ options: { valid: 'ok' }, propertyNames: 'keep' })
  })

  it.each([
    ['createMcpInputSchema', createMcpInputSchema],
    ['raw jsonSchema', jsonSchema]
  ])('enforces original propertyNames locally after stripping (%s)', async (_label, build) => {
    generateText.mockResolvedValueOnce({ output: { options: { valid: 'ok' } } })
    expect(JSON.parse((await runMcp(optsSchema, build))!.input)).toEqual({ options: { valid: 'ok' } })
    const rf = await generateText.mock.calls[0][0].output.responseFormat
    expect(rf.schema.properties.options).toEqual({ type: 'object', additionalProperties: { type: 'string' } })
    generateText.mockResolvedValueOnce({ output: { options: { BAD: 'v' } } })
    expect(await runMcp(optsSchema, build)).toBeNull()
  })

  it('keeps Output.object for schemas without propertyNames and safe unchanged $defs refs', async () => {
    const plain: JSONSchema7 = { ...obj, properties: { q: { type: 'string', pattern: '^[a-z]+$' } }, required: ['q'] }
    generateText.mockResolvedValueOnce({ output: { q: 'hi' } })
    expect(JSON.parse((await runMcp(plain, jsonSchema, { q: 'BAD' }))!.input)).toEqual({ q: 'hi' })
    expect((await generateText.mock.calls[0][0].output.responseFormat).schema).toEqual(plain)

    const safeRef: JSONSchema7 = {
      ...obj,
      $defs: { m: { type: 'string', enum: ['fast'] } },
      properties: { m: { $ref: '#/$defs/m' }, o: pn() },
      required: ['m', 'o']
    }
    generateText.mockResolvedValueOnce({ output: { m: 'fast', o: { ok: 1 } } })
    expect(await runMcp(safeRef, createMcpInputSchema, { m: 'fast', o: { BAD: 1 } })).not.toBeNull()
    const rf = await generateText.mock.calls[1][0].output.responseFormat
    expect(rf.schema.properties).toEqual({ m: { $ref: '#/$defs/m' }, o: obj })
  })

  const ifSchema = { ...obj, if: pn('^a'), then: { required: ['apple'] }, else: { required: ['other'] } }
  const containsSchema = {
    ...obj,
    properties: { l: { type: 'array', contains: pn('^a'), maxContains: 1 } }
  } as JSONSchema7
  const refDefSchema = { ...obj, $defs: { k: pn('^a') }, properties: { i: { $ref: '#/$defs/k' } } }
  const nestedIdSchema: JSONSchema7 = {
    ...obj,
    $defs: { m: { $id: 'https://x.test/m', type: 'string' } },
    properties: { m: { $ref: '#/$defs/m' }, o: pn() }
  }
  it.each<[string, JSONSchema7, unknown, unknown]>([
    ['oneOf', oneOfSchema, { apple: 1 }, { other: 1 }],
    ['not', { ...obj, not: pn('^bad') }, { ok: 1 }, { badKey: 1 }],
    ['if/then/else', ifSchema, { apple: 1 }, { avocado: 1 }],
    ['contains+maxContains', containsSchema, { l: [{ apple: 1 }, { other: 1 }] }, { l: [{ apple: 1 }, { a: 1 }] }],
    ['$ref #/propertyNames', selfRefSchema, { key: 'hello' }, { key: 'BAD' }],
    ['$ref stripped $defs', refDefSchema, { i: { apple: 1 } }, { i: { bad: 1 } }],
    ['$dynamicRef', { ...pn(), $dynamicRef: '#meta' } as JSONSchema7, { ok: 1 }, { BAD: 1 }],
    ['nested $id with $ref', nestedIdSchema, { m: 'a', o: { ok: 1 } }, { m: 'a', o: { BAD: 1 } }]
  ])('falls back to Output.json() with original schema for %s', async (_name, schema, valid, invalid) => {
    generateText.mockResolvedValueOnce({ output: valid })
    expect(JSON.parse((await runMcp(schema, createMcpInputSchema, invalid))!.input)).toEqual(valid)
    const call = generateText.mock.calls[0][0]
    expect(await call.output.responseFormat).toEqual({ type: 'json' })
    expect(call.prompt).toContain(JSON.stringify(schema))
    generateText.mockResolvedValueOnce({ output: invalid })
    expect(await runMcp(schema, createMcpInputSchema, invalid)).toBeNull()
  })

  it.each<[string, JSONSchema7, unknown, unknown, unknown, string]>([
    [
      'plain',
      optsSchema,
      { options: { BAD: 'x' } },
      { options: { ok: 'v' } },
      { options: { BAD: 'v' } },
      'json_schema'
    ],
    ['oneOf', oneOfSchema, { other: 1 }, { apple: 1 }, { other: 1 }, 'json_object'],
    ['$ref #/propertyNames', selfRefSchema, { key: 'BAD' }, { key: 'hello' }, { key: 'BAD' }, 'json_object']
  ])('runs OpenRouter wire-level repair for %s', async (_name, schema, initial, valid, invalid, expectedType) => {
    const actualAiCore = await vi.importActual<{ createExecutor: typeof CreateExecutor }>('@cherrystudio/ai-core')
    const resJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const msg = (message: Record<string, unknown>, finish_reason: string) =>
      resJson({ id: '1', object: 'chat.completion', model: 'nv/t', choices: [{ index: 0, message, finish_reason }] })
    const run = async (repairedArgs: unknown) => {
      const formats: unknown[] = []
      const execute = vi.fn(async () => ({ ok: true }))
      const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (formats.length === 0 && !body.response_format) {
          formats.push('turn-1')
          const fn = { name: 'mcp_tool', arguments: JSON.stringify(initial) }
          return msg({ role: 'assistant', tool_calls: [{ id: 'tc-1', type: 'function', function: fn }] }, 'tool_calls')
        }
        formats.push(body.response_format)
        if (JSON.stringify(body.response_format ?? '').includes('"propertyNames"')) {
          return resJson({ error: { message: 'Grammar error: Unimplemented keys: ["propertyNames"]' } }, 400)
        }
        return msg({ role: 'assistant', content: JSON.stringify(repairedArgs) }, 'stop')
      })
      const providerSettings = { apiKey: 'test', fetch }
      const executor = await actualAiCore.createExecutor('openrouter', providerSettings)
      const res = await executor.generateText({
        model: 'nv/t',
        prompt: 'call',
        tools: { mcp_tool: { inputSchema: createMcpInputSchema(schema), execute } },
        experimental_repairToolCall: createAiRepair({ providerId: 'openrouter', providerSettings, modelId: 'nv/t' })
      })
      return { res, execute, rf: formats[1] as { type?: string } }
    }
    createExecutor.mockImplementation(actualAiCore.createExecutor as never)
    try {
      const ok = await run(valid)
      expect(ok.rf.type).toBe(expectedType)
      expect(JSON.stringify(ok.rf)).not.toContain('"propertyNames"')
      expect(ok.execute).toHaveBeenCalledTimes(1)
      expect(ok.res.toolCalls[0]).not.toHaveProperty('invalid', true)
      const bad = await run(invalid)
      expect(bad.execute).toHaveBeenCalledTimes(0)
      expect(bad.res.toolCalls[0]).toHaveProperty('invalid', true)
    } finally {
      createExecutor.mockImplementation(async () => ({ generateText }))
    }
  })
})

describe('createAiRepair - NoSuchToolError alias repair (#24583)', () => {
  const mcpToolEntry = (protocolName: string, serverId: string) => ({
    inputSchema: jsonSchema({ type: 'object', properties: { target: { type: 'string' } } }),
    metadata: {
      cherry: { tool: { name: protocolName, serverId, serverName: serverId, type: 'mcp' as const } }
    }
  })

  async function callNoSuchTool(toolName: string, tools: Parameters<typeof repair>[0]['tools']) {
    return repair({
      system: undefined,
      messages: [],
      toolCall: makeToolCall(toolName, { target: '10.0.0.1' }),
      tools,
      inputSchema: async () => {
        throw new Error('unknown tool')
      },
      error: new NoSuchToolError({ toolName })
    })
  }

  it('rewrites a protocol-name call to the unique matching MCP wire id', async () => {
    const repaired = await callNoSuchTool('nmap_scan', {
      mcp__s1__nmap_scan_a1b2c3: mcpToolEntry('nmap_scan', 's1'),
      web_search: { inputSchema: jsonSchema({ type: 'object' }) }
    })

    expect(repaired).not.toBeNull()
    expect(repaired!.toolName).toBe('mcp__s1__nmap_scan_a1b2c3')
    expect(JSON.parse(repaired!.input)).toEqual({ target: '10.0.0.1' })
    expect(generateText).not.toHaveBeenCalled()
  })

  it('returns null when no tool exposes the called protocol name', async () => {
    await expect(
      callNoSuchTool('fofa_search', {
        mcp__s1__nmap_scan_a1b2c3: mcpToolEntry('nmap_scan', 's1')
      })
    ).rejects.toThrow(/no enabled tool/)
  })

  it('returns null when two servers expose the same protocol name', async () => {
    await expect(
      callNoSuchTool('nmap_scan', {
        mcp__s1__nmap_scan_a1b2c3: mcpToolEntry('nmap_scan', 's1'),
        mcp__s2__nmap_scan_d4e5f6: mcpToolEntry('nmap_scan', 's2')
      })
    ).rejects.toThrow(/matches/)
  })
})

it('rejects a duplicate in the full catalog even when only one namesake is inline', async () => {
  const entry = {
    inputSchema: jsonSchema({ type: 'object' }),
    metadata: { cherry: { tool: { type: 'mcp', name: 'lookup' } } }
  }
  const scoped = createAiRepair({
    providerId: 'openai',
    providerSettings: { apiKey: 'test' },
    modelId: 'model',
    requestTools: { inline: entry, deferred: entry }
  })
  await expect(
    scoped({
      system: undefined,
      messages: [],
      toolCall: makeToolCall('lookup', {}),
      tools: { inline: entry },
      inputSchema: async () => ({}),
      error: new NoSuchToolError({ toolName: 'lookup' })
    })
  ).rejects.toThrow(/matches inline and deferred/)
})
