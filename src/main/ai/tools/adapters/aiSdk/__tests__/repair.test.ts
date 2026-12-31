import type { JSONSchema7, LanguageModelV3ToolCall } from '@ai-sdk/provider'
import { InvalidToolInputError, jsonSchema, NoSuchToolError } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type { createExecutor as CreateExecutor } from '@cherrystudio/model-runtime/runtime'
import { KB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'

const { createExecutor, generateText } = vi.hoisted(() => {
  const generateText = vi.fn()
  return { createExecutor: vi.fn(async () => ({ generateText })), generateText }
})

vi.mock('@cherrystudio/model-runtime/runtime', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createExecutor
}))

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
    const actualAiCore = await vi.importActual<{ createExecutor: typeof CreateExecutor }>(
      '@cherrystudio/model-runtime/runtime'
    )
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
