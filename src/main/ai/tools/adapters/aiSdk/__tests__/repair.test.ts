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
