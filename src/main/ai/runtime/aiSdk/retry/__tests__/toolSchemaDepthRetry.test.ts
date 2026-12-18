import { createOpenAI } from '@ai-sdk/openai'
import type { JSONSchema7, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { mockNotificationService } from '@test-mocks/main/application'
import { APICallError, wrapLanguageModel } from 'ai'
import { expect, it } from 'vitest'

import { serializeError } from '@main/ai/utils/serializeError'
import { objectGatewayError } from '@main/features/apiGateway/errors'

import { normalizeProviderError, providerErrorBoundaryMiddleware } from '../../params/features/providerErrorBoundary'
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
  ],
  toolChoice: { type: 'tool', toolName: name }
}

function chat(retries: number, rejectUntil: number, rejection = message, status = 400) {
  const requests: Array<{
    tools: { function: { name: string; parameters: JSONSchema7; strict?: boolean } }[]
    tool_choice: unknown
  }> = []
  const provider = createOpenAI({
    apiKey: 'test',
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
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
  const model = wrapLanguageModel({ model: provider.chat('test'), middleware: providerErrorBoundaryMiddleware })
  const wrap = createRetryableWrap({
    fallbacks: [],
    retryPolicy: { enabled: false, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: [] },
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
  expect(requests[3].tool_choice).toBe('auto')
  const warning = mockNotificationService.publish.mock.calls[0]?.[0]
  expect(warning?.kind).toBe('tool-schema-warning')
  expect(warning?.message).toContain('lookup')
  expect(warning?.message).toContain('library')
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
    })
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
