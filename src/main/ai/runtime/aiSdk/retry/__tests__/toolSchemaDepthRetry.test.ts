import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import type { JSONSchema7, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { mockNotificationService } from '@test-mocks/main/application'
import { APICallError, type LanguageModelMiddleware, wrapLanguageModel } from 'ai'
import { expect, it } from 'vitest'

import { buildGenUiGuidance } from '@main/ai/tools/genUi'
import { serializeError } from '@main/ai/utils/serializeError'
import { objectGatewayError } from '@main/features/apiGateway/errors'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import {
  createProviderErrorBoundaryMiddleware,
  normalizeProviderError
} from '../../params/features/providerErrorBoundary'
import { toolSchemaCompatibilityFeature } from '../../params/features/toolSchemaCompatibility'
import { createRetryableWrap } from '../createRetryableWrap'

const name = 'mcp__library__lookup_0123456789abcdef0123'
const message = 'Invalid request: tools[1].function.parameters nests deeper than the limit of 12 levels'
const shallow: JSONSchema7 = { type: 'object', properties: { q: { type: 'string' } } }
let deep: JSONSchema7 = shallow
for (let i = 0; i < 7; i++) deep = { type: 'object', properties: { child: deep }, required: ['child'] }
const options: LanguageModelV3CallOptions = {
  prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  tools: [
    { type: 'function', name: 'read', inputSchema: shallow, strict: true },
    { type: 'function', name, inputSchema: deep, strict: true }
  ]
}

function chat(
  retries: number,
  rejectUntil: number,
  rejection = message,
  status = 400,
  choice?: unknown,
  transientAt?: number
) {
  const requests: Array<{
    tools: { function: { name: string; parameters: JSONSchema7; strict?: boolean } }[]
    messages: { role: string; content: string }[]
    tool_choice: unknown
  }> = []
  const provider = createOpenAI({
    apiKey: 'test',
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === transientAt)
        return Response.json({ error: { message: 'Unavailable', type: 'server_error' } }, { status: 503 })
      if (requests.length <= rejectUntil)
        return Response.json(
          { error: { message: rejection, type: 'invalid_request_error', param: null, code: null } },
          { status }
        )
      return Response.json({
        id: 'ok',
        created: 1,
        model: 'test',
        choices: [{ index: 0, message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }]
      })
    }
  })
  const model = wrapLanguageModel({
    model: provider.chat('test'),
    middleware: createProviderErrorBoundaryMiddleware({
      trustedToolIdentities: new Map([
        [name, { toolName: 'lookup', mcpServerName: 'library' }],
        ['read', { toolName: 'read' }],
        ['render_ui', { toolName: 'render_ui' }]
      ])
    })
  })
  const wrap = createRetryableWrap({
    fallbacks: [],
    retryPolicy: {
      enabled: transientAt !== undefined,
      maxAttempts: transientAt ?? 1,
      backoffEnabled: false,
      fallbackModelIds: []
    },
    primaryToolChoice: {
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      model: {
        customParameters:
          choice === undefined ? [] : [{ name: 'tool_choice', type: 'json', value: JSON.stringify(choice) }]
      }
    },
    requestRepairRetries: retries
  })
  return { model: wrap?.(model) ?? model, requests }
}

function depth(value: unknown): number {
  return value && typeof value === 'object' ? 1 + Math.max(0, ...Object.values(value).map(depth)) : 0
}

it.each([
  ['Tool schema exceeds the maximum nesting depth of 8', 8],
  ['Tool parameters nested too deeply', 12],
  ['Tool schema nesting depth limit: 20', 15]
] as const)('adapts to a 422 rejection: %s', async (reason, limit) => {
  const { model, requests } = chat(3, 1, reason, 422)
  await model.doGenerate(options)
  expect(requests).toHaveLength(2)
  expect(depth(requests[1].tools[1].function.parameters)).toBeLessThanOrEqual(limit)
})

it('bounds strict Chat tools twice before skipping only the identified tool and warning', async () => {
  mockNotificationService.publish.mockClear()
  const { model, requests } = chat(3, 3)
  const result = await model.doGenerate(options)
  expect(requests).toHaveLength(4)
  expect(result.content).toContainEqual({ type: 'text', text: 'answer' })
  const schemas = requests.slice(0, 3).map((r) => r.tools[1].function)
  expect(schemas[0].strict).toBe(true)
  expect(schemas[1].strict).not.toBe(true)
  expect(depth(schemas[1].parameters)).toBeLessThanOrEqual(12)
  expect(depth(schemas[2].parameters)).toBeLessThanOrEqual(10)
  expect(requests[3].tools).toEqual([requests[0].tools[0]])
  expect(requests[3].tool_choice).toBeUndefined()
  const warning = mockNotificationService.publish.mock.calls[0]?.[0]
  expect(warning?.kind).toBe('tool-schema-warning')
  expect(warning?.message).toContain('lookup')
  expect(warning?.message).toContain('library')
})

it('keeps the SDK-named tool after two rejected depth reductions even with another tool available', async () => {
  mockNotificationService.publish.mockClear()
  const { model, requests } = chat(3, 4)
  await expect(model.doGenerate({ ...options, toolChoice: { type: 'tool', toolName: name } })).rejects.toThrow(
    /library \/ lookup/
  )
  expect(requests).toHaveLength(3)
  for (const request of requests) {
    expect(request.tools).toHaveLength(2)
    expect(request.tool_choice).toEqual({ type: 'function', function: { name } })
  }
  expect(depth(requests[1].tools[1].function.parameters)).toBeLessThanOrEqual(12)
  expect(depth(requests[2].tools[1].function.parameters)).toBeLessThanOrEqual(10)
  expect(mockNotificationService.publish).not.toHaveBeenCalled()
})

it('omits the rejected tool while preserving a different SDK-named tool', async () => {
  const { model, requests } = chat(3, 3)
  await model.doGenerate({ ...options, toolChoice: { type: 'tool', toolName: 'read' } })
  expect(requests).toHaveLength(4)
  expect(requests[3].tools).toEqual([requests[0].tools[0]])
  expect(requests[3].tool_choice).toEqual({ type: 'function', function: { name: 'read' } })
})

it('can recover by reducing the SDK-named tool schema without omitting it', async () => {
  const { model, requests } = chat(3, 1)
  const result = await model.doGenerate({ ...options, toolChoice: { type: 'tool', toolName: name } })
  expect(result.content).toContainEqual({ type: 'text', text: 'answer' })
  expect(requests).toHaveLength(2)
  expect(requests[1].tool_choice).toEqual({ type: 'function', function: { name } })
  expect(depth(requests[1].tools[1].function.parameters)).toBeLessThanOrEqual(12)
})

it('warns only once when a transient failure retries the request without the rejected tool', async () => {
  mockNotificationService.publish.mockClear()
  const { model, requests } = chat(3, 3, message, 400, undefined, 4)
  const result = await model.doGenerate(options)
  expect(result.content).toContainEqual({ type: 'text', text: 'answer' })
  expect(requests).toHaveLength(5)
  for (const request of requests.slice(3)) expect(request.tools).toEqual([requests[0].tools[0]])
  expect(mockNotificationService.publish).toHaveBeenCalledTimes(1)
})

it('preserves the MCP identity through serialization and gateway errors when repairs are disabled', async () => {
  const { model, requests } = chat(0, 1)
  const error = await Promise.resolve(model.doGenerate(options)).catch((cause: unknown) => cause)
  expect(requests).toHaveLength(1)
  const serialized = serializeError(error)
  for (const out of [serialized, objectGatewayError(error, serialized, 'openai')]) {
    expect(out.message).toContain('library')
    expect(out.message).toContain('lookup')
    expect(out.message).not.toContain('0123456789abcdef0123')
    expect(JSON.stringify(out)).not.toContain('child')
  }
})

it.each([
  ['tools[0].input_schema', { name: 'render_ui' }],
  ['tools[0].parameters', { name: 'render_ui' }],
  [
    'tools[0].functionDeclarations[1]',
    { functionDeclarations: [{ name: 'other' }, { name: 'mcp__cherry_tools__render_ui' }] }
  ]
])('identifies the built-in at %s from the response body', (path, tool) => {
  const error = normalizeProviderError(
    new APICallError({
      url: '',
      message: 'Invalid',
      statusCode: 422,
      requestBodyValues: { tools: [tool] },
      responseBody: JSON.stringify({ error: { message: path + ' schema nested too deeply' } })
    }),
    { allowLocalMcpLookup: true }
  )
  expect(serializeError(error).message).toContain('render_ui')
})

it('keeps a previously called tool and stops after two reductions', async () => {
  const { model, requests } = chat(3, 4)
  await expect(
    model.doGenerate({
      ...options,
      prompt: [
        ...options.prompt,
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: '1', toolName: name, input: {} }] },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: '1', toolName: name, output: { type: 'text', value: 'ok' } }]
        }
      ]
    })
  ).rejects.toThrow('lookup')
  expect(requests).toHaveLength(3)
})

it('does not drop a tool when the rejection identifies multiple tools', async () => {
  const { model, requests } = chat(3, 4, message + '; tools[0].function.parameters nested too deeply')
  await expect(model.doGenerate(options)).rejects.toThrow('tools')
  expect(requests).toHaveLength(3)
})

const declarationPath = 'tools[0].function_declarations[10].parameters nests deeper than the limit of 12 levels'

it('identifies the eleventh declaration in a native Gemini error', () => {
  const functionDeclarations = Array.from({ length: 11 }, (_, i) => ({ name: 'lookup' + i }))
  const error = normalizeProviderError(
    new APICallError({
      url: '',
      message: declarationPath,
      statusCode: 400,
      requestBodyValues: { tools: [{ functionDeclarations }] }
    }),
    { allowLocalMcpLookup: true }
  )
  expect(serializeError(error).message).toContain('(lookup10)')
})

it.each([{ type: 'function', function: { name } }, { type: 'tool', name }, { type: 'unknown' }])(
  'preserves the tool when custom choice %j prevents omission',
  async (choice) => {
    const { model, requests } = chat(3, 4, message, 400, choice)
    await expect(model.doGenerate({ ...options, toolChoice: undefined })).rejects.toThrow('lookup')
    expect(requests.map((r) => r.tools.length)).toEqual([2, 2, 2])
  }
)

it('never blames a flat relay tool for a nested Gemini path', async () => {
  const { model, requests } = chat(3, 4, declarationPath)
  const error = await Promise.resolve(model.doGenerate(options)).catch((cause: unknown) => cause)
  const diagnostic = serializeError(error).message
  expect(diagnostic).toContain(declarationPath)
  expect(diagnostic).not.toContain('(read)')
  expect(requests.map((r) => r.tools[0].function.name)).toEqual(['read', 'read', 'read'])
})

it('removes inline UI guidance only when omitting render_ui', async () => {
  const { model, requests } = chat(3, 3)
  const guidance = buildGenUiGuidance('`render_ui`')
  await model.doGenerate({
    ...options,
    toolChoice: undefined,
    tools: [options.tools![0], { type: 'function', name: 'render_ui', inputSchema: deep }],
    prompt: [{ role: 'system', content: 'Keep this\n\n' + guidance }, ...options.prompt]
  })
  expect(requests[0].messages[0].content).toContain(guidance)
  expect(requests[3].messages[0].content).toBe('Keep this')
})

it.each(['mandatory', 'historical', 'optional', 'custom'])(
  'guards a %s array tool before Gemini compatibility can silently drop it',
  async (mode) => {
    const endpointType = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    const [plugin] = toolSchemaCompatibilityFeature.contributeModelAdapters!({
      endpointType,
      sdkConfig: { providerId: 'google' },
      model: { apiModelId: 'gemini-2.5-flash' }
    } as never)
    const context = { middlewares: [] as LanguageModelMiddleware[] }
    await plugin.configureContext?.(context as never)
    const sent: string[][] = []
    const google = createGoogleGenerativeAI({
      apiKey: 'fixture',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        sent.push(body.tools?.[0]?.functionDeclarations.map((d: { name: string }) => d.name) ?? [])
        return Response.json(
          { error: { code: 400, status: 'INVALID_ARGUMENT', message: declarationPath.replace('[10]', '[0]') } },
          { status: 400 }
        )
      }
    })
    const model = wrapLanguageModel({
      model: google('gemini-2.5-flash'),
      middleware: [...context.middlewares, createProviderErrorBoundaryMiddleware({ allowLocalMcpLookup: true })]
    })
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: { enabled: false, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: [] },
      primaryToolChoice: {
        endpointType,
        model: {
          customParameters:
            mode === 'custom'
              ? [
                  {
                    name: 'toolConfig',
                    type: 'json',
                    value: JSON.stringify({ functionCallingConfig: { mode: 'ANY' } })
                  }
                ]
              : []
        }
      },
      requestRepairRetries: 3
    })!
    let arr: JSONSchema7 = { type: 'string' }
    for (let i = 0; i < 10; i++) arr = { type: 'array', items: arr }
    const params: LanguageModelV3CallOptions = {
      prompt: [...options.prompt],
      tools: [{ type: 'function', name: 'matrix', inputSchema: { type: 'object', properties: { arr } } }]
    }
    if (mode === 'mandatory') params.toolChoice = { type: 'required' }
    if (mode === 'historical')
      params.prompt.push(
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: '1', toolName: 'matrix', input: { arr: [] } }]
        },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: '1', toolName: 'matrix', output: { type: 'text', value: 'ok' } }]
        }
      )
    mockNotificationService.publish.mockClear()
    const error = await Promise.resolve(wrap(model).doGenerate(params)).catch((cause: unknown) => cause)
    expect(sent).toEqual(mode === 'optional' ? [['matrix'], []] : [['matrix']])
    expect(mockNotificationService.publish).toHaveBeenCalledTimes(mode === 'optional' ? 1 : 0)
    if (mode !== 'optional') expect(serializeError(error).message).toContain('(matrix)')
  }
)
