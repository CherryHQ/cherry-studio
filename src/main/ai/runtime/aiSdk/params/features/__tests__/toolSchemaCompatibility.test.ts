import { createAnthropic } from '@ai-sdk/anthropic'
import { createAzure } from '@ai-sdk/azure'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { JSONSchema7, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { mockNotificationService } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import type { LanguageModelMiddleware } from 'ai'
import { asSchema, generateText, jsonSchema, streamText, tool, wrapLanguageModel } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { createCherryIn } from '@cherrystudio/ai-sdk-provider'
import { makeModel, makeProvider } from '@main/ai/__tests__/fixtures'
import { createAihubmix } from '@main/ai/provider/custom/aihubmix/aihubmixProvider'
import { createNewApi } from '@main/ai/provider/custom/newapiProvider'
import { createMcpInputSchema } from '@main/ai/tools/adapters/aiSdk/mcpSchema'
import { createToolInspectTool } from '@main/ai/tools/adapters/aiSdk/meta/toolInspect'
import { createToolInvokeTool } from '@main/ai/tools/adapters/aiSdk/meta/toolInvoke'
import { createToolSearchTool } from '@main/ai/tools/adapters/aiSdk/meta/toolSearch'
import { ToolRegistry } from '@main/ai/tools/adapters/aiSdk/registry'
import { serializeError } from '@main/ai/utils/serializeError'
import {
  hasSchemaResourceId,
  isPortableSchemaPattern,
  resolveLocalPointer,
  stripIncompatibleSchemaPatterns,
  stripTopLevelObjectKeywords
} from '@main/ai/utils/toolSchema'
import { t } from '@main/i18n'
import { readFileInputSchema } from '@shared/ai/builtinTools'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { toolSchemaCompatibilityFeature } from '../toolSchemaCompatibility'

const GEMINI_MODEL: Model = {
  id: 'custom::gemini-3.5-flash',
  apiModelId: 'gemini-3.5-flash',
  providerId: 'custom',
  name: 'Gemini',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
}

type TestScope = {
  registry?: ToolRegistry
  aiSdkProviderId?: string
  endpointType?: EndpointType
  runtimeProviderId?: string
  model?: Model
  provider?: Provider
}

async function getMiddleware(scope: TestScope = {}): Promise<LanguageModelMiddleware> {
  const [plugin] = toolSchemaCompatibilityFeature.contributeModelAdapters!({
    registry: new ToolRegistry(),
    ...scope,
    model: scope.model ?? { ...GEMINI_MODEL, id: 'custom::gpt-4o', apiModelId: 'gpt-4o', name: 'GPT-4o' },
    provider: scope.provider ?? makeProvider({ id: 'openai' }),
    sdkConfig: { providerId: scope.runtimeProviderId ?? scope.aiSdkProviderId ?? 'openai-compatible' }
  } as never)
  if (!plugin) throw new Error('Tool-schema compatibility plugin was not contributed')

  const context = { middlewares: [] as LanguageModelMiddleware[] }
  await plugin.configureContext?.(context as never)
  expect(context.middlewares).toHaveLength(1)
  return context.middlewares[0]
}

async function transform(
  params: LanguageModelV3CallOptions,
  scope: TestScope = {}
): Promise<LanguageModelV3CallOptions> {
  const middleware = await getMiddleware(scope)
  return middleware.transformParams!({ params, type: 'generate', model: {} as never })
}

function createMetaTools() {
  const registry = new ToolRegistry()
  const tools = {
    tool_search: createToolSearchTool(registry, new Set(['web_search']), new Set()),
    tool_inspect: createToolInspectTool(registry, new Set(['web_search']), new Set()),
    tool_invoke: createToolInvokeTool(registry, new Set(['web_search']), new Set())
  }
  tools.tool_search.providerOptions = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } }
  return tools
}

function captureRequest() {
  type WireSchema = { type: string; properties: Record<string, unknown> }
  type WireTool = {
    name: string
    description: string
    input_schema: WireSchema
    input_examples?: unknown
    cache_control?: unknown
  }
  type WireBody = {
    model: string
    stream?: boolean
    tools: WireTool[]
  }
  const requests: { url: string; body: WireBody; headers: Headers }[] = []
  const captureFetch: typeof globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) })
    return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'captured' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' }
    })
  }
  return { requests, captureFetch }
}

const ANTHROPIC_PROVIDER_CASES = [
  {
    provider: 'cherryin',
    modelId: 'anthropic/claude-haiku-5.5',
    createModel: (fetch: typeof globalThis.fetch) =>
      createCherryIn({
        apiKey: 'test-key',
        endpointType: 'anthropic',
        anthropicBaseURL: 'http://127.0.0.1:1',
        fetch
      })('anthropic/claude-haiku-5.5'),
    omitExamples: true
  },
  {
    provider: 'aihubmix',
    modelId: 'claude-haiku-5-5',
    createModel: (fetch: typeof globalThis.fetch) =>
      createAihubmix({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:1', fetch })('claude-haiku-5-5'),
    omitExamples: true
  },
  {
    provider: 'anthropic',
    modelId: 'claude-haiku-5.5',
    createModel: (fetch: typeof globalThis.fetch) =>
      createAnthropic({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:1', fetch })('claude-haiku-5.5'),
    omitExamples: false
  }
]

const CHAT_PROVIDER_CASES = [
  {
    provider: 'openai-compatible',
    createModel: (fetch: typeof globalThis.fetch, modelId = 'gemini-3.5-flash') =>
      createOpenAICompatible({ name: 'custom', apiKey: 'test-key', baseURL: 'https://relay.invalid/v1', fetch })(
        modelId
      )
  },
  {
    provider: 'newapi',
    createModel: (fetch: typeof globalThis.fetch, modelId = 'gemini-3.5-flash') =>
      createNewApi({ apiKey: 'test-key', baseURL: 'https://relay.invalid/v1', endpointType: 'openai', fetch })(modelId)
  }
]

function captureChatRequest() {
  const requests: {
    url: string
    body: {
      model: string
      stream?: boolean
      tools: { function: { name: string; parameters: JSONSchema7; strict?: boolean } }[]
    }
  }[] = []
  const captureFetch: typeof globalThis.fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body))
    requests.push({ url: String(input), body })
    const response = { id: 'chat-test', object: 'chat.completion', created: 1, model: body.model }
    if (body.stream) {
      const chunk = {
        ...response,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }]
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' }
      })
    }
    return new Response(
      JSON.stringify({
        ...response,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      }),
      { headers: { 'content-type': 'application/json' } }
    )
  }
  return { requests, captureFetch }
}

function recordInputSchema(key: z.ZodString) {
  return z.object({
    propertyNames: z.string(),
    nested: z.object({ options: z.record(key, z.string()) })
  })
}

const CHAT_MAP_PARAMETERS = {
  type: 'object',
  properties: {
    propertyNames: { type: 'string' },
    nested: {
      type: 'object',
      properties: { options: { type: 'object', additionalProperties: { type: 'string' } } },
      required: ['options'],
      additionalProperties: false
    }
  },
  required: ['propertyNames', 'nested'],
  additionalProperties: false
}

describe('toolSchemaCompatibilityFeature', () => {
  it('streams through CherryIN Chat Completions with a non-strict tool above its maxLength ceiling', async () => {
    const original: JSONSchema7 = {
      type: 'object',
      properties: {
        body: {
          type: 'object',
          properties: {
            script: { type: 'string', minLength: 11_000, maxLength: 12_000 },
            maxLength: { type: 'string', maxLength: 10_000 }
          }
        }
      },
      dependencies: { body: { properties: { label: { type: 'string', maxLength: 10_001 } } }, label: ['body'] }
    }
    const inputSchema = createMcpInputSchema(original)
    const { requests, captureFetch } = captureChatRequest()
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.tools[0].function.parameters.properties.body.properties.script.maxLength > 10_000) {
        return Response.json(
          { error: { message: "tools[0].parameters: 'maxLength' must not exceed 10000." } },
          {
            status: 400
          }
        )
      }
      return captureFetch(url, init)
    }
    const model = wrapLanguageModel({
      model: createCherryIn({ apiKey: 'test-key', endpointType: 'openai', fetch })('deepseek-v4-flash'),
      middleware: await getMiddleware({
        runtimeProviderId: 'cherryin-chat',
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
    })

    const result = streamText({
      model,
      prompt: 'Use workflow',
      tools: { workflow: tool({ inputSchema }) },
      maxRetries: 0
    })

    await expect(result.text).resolves.toBe('ok')
    expect(requests[0].url).toContain('/chat/completions')
    expect(requests[0].body.tools[0].function.parameters.properties?.body).toEqual({
      type: 'object',
      properties: {
        script: { type: 'string', minLength: 11_000 },
        maxLength: { type: 'string', maxLength: 10_000 }
      }
    })
    expect(requests[0].body.tools[0].function.parameters.dependencies).toEqual({
      body: { properties: { label: { type: 'string' } } },
      label: ['body']
    })
    expect(await inputSchema.validate!({ body: { script: 'a'.repeat(12_001) } })).toMatchObject({ success: false })
    expect(await inputSchema.validate!({ body: { script: 'a'.repeat(11_000) } })).toMatchObject({ success: true })
  })

  it.each([-1, 2.5, '12000'])(
    'reports the tool name and keyword for an invalid CherryIN maxLength: %s',
    async (maxLength) => {
      await expect(
        transform(
          {
            prompt: [],
            tools: [
              {
                type: 'function',
                name: 'workflow',
                inputSchema: {
                  type: 'object',
                  properties: { script: { type: 'string', maxLength: maxLength as number } }
                }
              }
            ]
          },
          {
            runtimeProviderId: 'cherryin-chat',
            endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
          }
        )
      ).rejects.toThrow(/workflow.*maxLength/)
    }
  )

  it.each([
    { not: { maxLength: 12_000 } },
    { if: { maxLength: 12_000 }, then: { const: 'short' } },
    { oneOf: [{ maxLength: 12_000 }, { const: 'long' }] },
    { type: 'array', contains: { type: 'string', maxLength: 12_000 }, maxContains: 1 } as JSONSchema7,
    { definitions: { short: { maxLength: 12_000 } }, not: { $ref: '#/properties/script/definitions/short' } }
  ] satisfies JSONSchema7[])(
    'identifies maxLength under a constraint that cannot safely be removed: %j',
    async (script) => {
      await expect(
        transform(
          {
            prompt: [],
            tools: [{ type: 'function', name: 'workflow', inputSchema: { type: 'object', properties: { script } } }]
          },
          { runtimeProviderId: 'cherryin-chat', endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
        )
      ).rejects.toThrow(/workflow.*maxLength.*cannot be removed safely/)
    }
  )

  it.each(['definitions', '$defs'])(
    'relaxes an unrelated maxLength beside a fixed reference into %s',
    async (keyword) => {
      const mode = { type: 'string', enum: ['read', 'write'] } satisfies JSONSchema7
      const ref = { $ref: `#/${keyword}/mode` }
      const schema: JSONSchema7 = {
        type: 'object',
        [keyword]: { mode },
        properties: { mode: ref, script: { type: 'string', maxLength: 12_000 }, other: { not: ref } }
      }
      const result = await transform(
        { prompt: [], tools: [{ type: 'function', name: 'workflow', inputSchema: schema }] },
        { runtimeProviderId: 'cherryin-chat', endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
      )

      expect(result.tools?.[0]).toMatchObject({
        inputSchema: {
          [keyword]: { mode },
          properties: { mode: ref, script: { type: 'string' }, other: { not: ref } }
        }
      })
      expect(result.tools?.[0]).not.toHaveProperty('inputSchema.properties.script.maxLength')
      expect(schema.properties?.script).toHaveProperty('maxLength', 12_000)
    }
  )

  it.each<{
    scenario: string
    mode: JSONSchema7 | { $dynamicRef: string }
    definitions?: Record<string, JSONSchema7>
  }>([
    {
      scenario: 'a chain that reaches a changed definition',
      mode: { $ref: '#/definitions/alias' },
      definitions: { alias: { $ref: '#/definitions/changed' }, changed: { type: 'string', maxLength: 12_000 } }
    },
    {
      scenario: 'a percent-encoded pointer',
      mode: { $ref: '#/definitions/A%2Fproperties%2Fvalue' },
      definitions: {
        A: { type: 'object', properties: { value: { type: 'string', maxLength: 12_000 } } },
        'A/properties/value': { type: 'string' }
      }
    },
    { scenario: 'an unresolved pointer', mode: { $ref: '#/definitions/missing' } },
    { scenario: 'an external reference', mode: { $ref: 'https://example.test/schema.json' } },
    { scenario: 'a nested resource ID', mode: { $id: 'nested.json', $ref: '#/definitions/fixed' } },
    { scenario: 'a dynamic reference', mode: { $dynamicRef: '#fixed' } }
  ])('rejects an oversized limit when $scenario makes reference safety uncertain', async ({ mode, definitions }) => {
    const schema: JSONSchema7 = {
      type: 'object',
      definitions: { fixed: { type: 'string', enum: ['read', 'write'] }, ...definitions },
      properties: { mode: mode as JSONSchema7, script: { type: 'string', maxLength: 12_000 } }
    }
    await expect(
      transform(
        { prompt: [], tools: [{ type: 'function', name: 'workflow', inputSchema: schema }] },
        { runtimeProviderId: 'cherryin-chat', endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
      )
    ).rejects.toThrow(/workflow.*maxLength.*references/)
  })

  it('preserves a bounded contains schema when removing an unrelated maxLength', async () => {
    const boundedArray = {
      type: 'array',
      contains: { type: 'string', maxLength: 2_000 },
      maxContains: 1
    } as JSONSchema7
    const result = await transform(
      {
        prompt: [],
        tools: [
          {
            type: 'function',
            name: 'workflow',
            inputSchema: {
              type: 'object',
              properties: { values: boundedArray, script: { type: 'string', maxLength: 12_000 } }
            }
          }
        ]
      },
      { runtimeProviderId: 'cherryin-chat', endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
    )

    expect(result.tools?.[0]).toMatchObject({
      inputSchema: { type: 'object', properties: { values: boundedArray, script: { type: 'string' } } }
    })
    expect(result.tools?.[0]).not.toHaveProperty('inputSchema.properties.script.maxLength')
  })

  it.each([
    { runtimeProviderId: 'openai-compatible', endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS },
    { runtimeProviderId: 'cherryin', endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES }
  ])('preserves longer maxLength outside CherryIN Chat Completions: %j', async (scope) => {
    const inputSchema: JSONSchema7 = { type: 'object', properties: { script: { type: 'string', maxLength: 12_000 } } }
    const result = await transform(
      {
        prompt: [],
        tools: [{ type: 'function', name: 'workflow', inputSchema }]
      },
      scope
    )
    expect(result.tools?.[0]).toMatchObject({ name: 'workflow', inputSchema })
  })

  describe.each(CHAT_PROVIDER_CASES)('Gemini chat completions via $provider', ({ provider, createModel }) => {
    it('normalizes mixed enum values in the outgoing declaration and preserves MCP validation', async () => {
      const original: JSONSchema7 = {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['auto', 1] },
          level: { enum: ['auto', 1] },
          count: { type: 'integer', enum: [1, 2] }
        },
        required: ['mode', 'level', 'count']
      }
      const before = JSON.parse(JSON.stringify(original))
      const inputSchema = createMcpInputSchema(original)
      const { requests, captureFetch } = captureChatRequest()
      const model = wrapLanguageModel({
        model: createModel(captureFetch),
        middleware: await getMiddleware({
          runtimeProviderId: provider,
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          model: GEMINI_MODEL
        })
      })

      await generateText({ model, prompt: 'Use lookup', tools: { lookup: tool({ inputSchema }) }, maxRetries: 0 })

      expect(requests[0].body.tools[0].function.parameters).toEqual({
        ...before,
        properties: {
          mode: { type: 'string', enum: ['auto'] },
          level: {
            anyOf: [
              { type: 'string', enum: ['auto'] },
              { type: 'number', description: 'Allowed values (JSON): [1].' }
            ]
          },
          count: { type: 'integer', enum: [1, 2] }
        }
      })
      expect(original).toEqual(before)
      expect(await inputSchema.validate!({ mode: 'auto', level: 1, count: 1 })).toMatchObject({ success: true })
      expect(await inputSchema.validate!({ mode: 'auto', level: 2, count: 1 })).toMatchObject({ success: false })
    })

    it('replaces nested const values in items.oneOf branches and preserves MCP validation and const property names', async () => {
      const original: JSONSchema7 = {
        type: 'object',
        properties: {
          const: { type: 'string' },
          entries: {
            type: 'array',
            items: {
              oneOf: [
                {
                  type: 'object',
                  properties: {
                    kind: { type: 'string', const: 'text' },
                    alias: { const: 'primary' },
                    version: { type: 'integer', const: 2 },
                    revision: { const: 3 },
                    enabled: { const: true },
                    empty: { const: null },
                    meta: { const: { source: 'mcp' } },
                    mismatch: { type: 'number', const: 'auto' },
                    both: { type: 'string', enum: ['a', 'b'], const: 'a' }
                  },
                  required: ['kind', 'alias', 'version', 'revision', 'enabled', 'empty', 'meta', 'both']
                }
              ]
            }
          }
        },
        required: ['const', 'entries']
      }
      const before = JSON.parse(JSON.stringify(original))
      const inputSchema = createMcpInputSchema(original)
      const { requests, captureFetch } = captureChatRequest()
      const model = wrapLanguageModel({
        model: createModel(captureFetch, 'gemini-3.8-flash'),
        middleware: await getMiddleware({
          runtimeProviderId: provider,
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          model: { ...GEMINI_MODEL, id: 'custom::gemini-3.8-flash', apiModelId: 'gemini-3.8-flash' }
        })
      })

      await generateText({ model, prompt: 'Run tool', tools: { dispatch: tool({ inputSchema }) }, maxRetries: 0 })

      const sent = requests[0].body.tools[0].function.parameters
      expect(sent).toEqual({
        type: 'object',
        properties: {
          const: { type: 'string' },
          entries: {
            type: 'array',
            items: {
              oneOf: [
                {
                  type: 'object',
                  properties: {
                    kind: { type: 'string', enum: ['text'] },
                    alias: { enum: ['primary'] },
                    version: { type: 'integer', description: 'Required value (JSON): 2.' },
                    revision: { type: 'integer', description: 'Required value (JSON): 3.' },
                    enabled: { type: 'boolean', description: 'Required value (JSON): true.' },
                    empty: { type: 'null', description: 'Required value (JSON): null.' },
                    meta: { type: 'object', description: 'Required value (JSON): {"source":"mcp"}.' },
                    mismatch: { type: 'number', description: 'Required value (JSON): "auto".' },
                    both: {
                      type: 'string',
                      description: 'Original enum values (JSON): ["a","b"]. Required value (JSON): "a".'
                    }
                  },
                  required: ['kind', 'alias', 'version', 'revision', 'enabled', 'empty', 'meta', 'both']
                }
              ]
            }
          }
        },
        required: ['const', 'entries']
      })
      expect(original).toEqual(before)
      expect(
        await inputSchema.validate!({
          const: 'value',
          entries: [
            {
              kind: 'text',
              alias: 'primary',
              version: 2,
              revision: 3,
              enabled: true,
              empty: null,
              meta: { source: 'mcp' },
              both: 'a'
            }
          ]
        })
      ).toMatchObject({ success: true })
      expect(
        await inputSchema.validate!({
          const: 'value',
          entries: [
            {
              kind: 'other',
              alias: 'primary',
              version: 2,
              revision: 3,
              enabled: true,
              empty: null,
              meta: { source: 'mcp' },
              both: 'a'
            }
          ]
        })
      ).toMatchObject({ success: false })
    })

    it('retains const values for a non-Gemini model on the same adapter', async () => {
      const original: JSONSchema7 = {
        type: 'object',
        properties: {
          kind: { type: 'string', const: 'text' }
        },
        required: ['kind']
      }
      const { requests, captureFetch } = captureChatRequest()
      const model = wrapLanguageModel({
        model: createModel(captureFetch, 'gpt-4o'),
        middleware: await getMiddleware({
          runtimeProviderId: provider,
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        })
      })

      await generateText({
        model,
        prompt: 'Run tool',
        tools: { dispatch: tool({ inputSchema: createMcpInputSchema(original) }) },
        maxRetries: 0
      })

      expect(requests[0].body.tools[0].function.parameters).toEqual(original)
    })

    it.each([
      { variant: 'plain', key: z.string(), expectedKey: { type: 'string' } },
      { variant: 'regex', key: z.string().regex(/^[a-z]+$/), expectedKey: { type: 'string', pattern: '^[a-z]+$' } }
    ])(
      'relaxes $variant record keys on the wire while preserving arguments and map values',
      async ({ key, expectedKey }) => {
        const inputSchema = recordInputSchema(key)
        const original = await asSchema(inputSchema).jsonSchema
        const before = JSON.parse(JSON.stringify(original))
        expect(original).toMatchObject({
          properties: { nested: { properties: { options: { propertyNames: expectedKey } } } }
        })
        const { requests, captureFetch } = captureChatRequest()
        const model = wrapLanguageModel({
          model: createModel(captureFetch),
          middleware: await getMiddleware({
            runtimeProviderId: provider,
            endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
            model: GEMINI_MODEL
          })
        })

        const result = await generateText({
          model,
          prompt: 'hello',
          tools: { map_tool: tool({ inputSchema }) },
          maxRetries: 0
        })

        expect(result.text).toBe('ok')
        expect(requests).toHaveLength(1)
        expect(new URL(requests[0].url).pathname).toBe('/v1/chat/completions')
        expect(requests[0].body.model).toBe('gemini-3.5-flash')
        const sent = requests[0].body.tools[0]
        expect(sent.function.name).toBe('map_tool')
        expect(sent.function.parameters).toEqual(CHAT_MAP_PARAMETERS)
        expect(sent.function).not.toHaveProperty('strict')
        expect(await asSchema(inputSchema).jsonSchema).toEqual(before)
        expect(
          inputSchema.safeParse({ propertyNames: 'argument', nested: { options: { key: 'value' } } }).success
        ).toBe(true)
        expect(inputSchema.safeParse({ propertyNames: 'argument', nested: { options: { key: 123 } } }).success).toBe(
          false
        )
      }
    )

    it('sends the cleaned declaration on a consumed stream', async () => {
      const { requests, captureFetch } = captureChatRequest()
      const model = wrapLanguageModel({
        model: createModel(captureFetch),
        middleware: await getMiddleware({
          runtimeProviderId: provider,
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          model: GEMINI_MODEL
        })
      })
      const result = streamText({
        model,
        prompt: 'hello',
        tools: { map_tool: tool({ inputSchema: recordInputSchema(z.string().regex(/^[a-z]+$/)) }) },
        maxRetries: 0
      })
      const partTypes: string[] = []
      for await (const part of result.fullStream) partTypes.push(part.type)

      expect(partTypes).not.toContain('error')
      expect(await result.text).toBe('ok')
      expect(requests).toHaveLength(1)
      expect(new URL(requests[0].url).pathname).toBe('/v1/chat/completions')
      expect(requests[0].body.stream).toBe(true)
      expect(requests[0].body.tools[0].function.name).toBe('map_tool')
      expect(requests[0].body.tools[0].function.parameters).toEqual(CHAT_MAP_PARAMETERS)
      expect(requests[0].body.tools[0].function).not.toHaveProperty('strict')
    })

    it('retains regex key constraints for a non-Gemini model on the same adapter', async () => {
      const { requests, captureFetch } = captureChatRequest()
      const model = wrapLanguageModel({
        model: createModel(captureFetch, 'gpt-4o'),
        middleware: await getMiddleware({
          runtimeProviderId: provider,
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        })
      })
      const result = await generateText({
        model,
        prompt: 'hello',
        tools: { map_tool: tool({ inputSchema: recordInputSchema(z.string().regex(/^[a-z]+$/)) }) },
        maxRetries: 0
      })

      expect(result.text).toBe('ok')
      expect(requests).toHaveLength(1)
      expect(requests[0].body.model).toBe('gpt-4o')
      expect(requests[0].body.tools[0].function).toEqual({
        name: 'map_tool',
        parameters: {
          type: 'object',
          properties: {
            propertyNames: { type: 'string' },
            nested: {
              type: 'object',
              properties: {
                options: {
                  type: 'object',
                  propertyNames: { type: 'string', pattern: '^[a-z]+$' },
                  additionalProperties: { type: 'string' }
                }
              },
              required: ['options'],
              additionalProperties: false
            }
          },
          required: ['propertyNames', 'nested'],
          additionalProperties: false
        }
      })
    })
  })

  it.each([undefined, false, true])(
    'preserves strict=%s and generic keyword policy on Gemini chat completions',
    async (strict) => {
      const result = await transform(
        {
          prompt: [],
          tools: [
            {
              type: 'function',
              name: 'map_tool',
              ...(strict === undefined ? {} : { strict }),
              inputSchema: {
                $schema: 'http://json-schema.org/draft-07/schema#',
                type: 'object',
                properties: {
                  options: {
                    type: 'object',
                    propertyNames: { pattern: '^[a-z]+$' },
                    additionalProperties: { type: 'string', minLength: 1 }
                  }
                },
                required: ['options'],
                additionalProperties: false
              }
            }
          ]
        },
        { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model: GEMINI_MODEL }
      )

      expect(result.tools).toEqual([
        {
          type: 'function',
          name: 'map_tool',
          ...(strict === undefined ? {} : { strict }),
          inputSchema: {
            type: 'object',
            properties: {
              options: {
                type: 'object',
                additionalProperties: { type: 'string', ...(strict === true ? {} : { minLength: 1 }) }
              }
            },
            required: ['options'],
            additionalProperties: false
          }
        }
      ])
    }
  )

  it.each([
    {
      identity: 'prefixed raw ID',
      model: { ...GEMINI_MODEL, id: 'custom::alias' as const, apiModelId: 'models/gemini-3.5-flash' },
      recognized: true
    },
    { identity: 'encoded ID fallback', model: { ...GEMINI_MODEL, apiModelId: undefined }, recognized: true },
    { identity: 'opaque raw ID override', model: { ...GEMINI_MODEL, apiModelId: 'my-fast-model' }, recognized: false }
  ])('uses $identity for the chat-completions heuristic', async ({ model, recognized }) => {
    const result = await transform(
      {
        prompt: [],
        tools: [
          {
            type: 'function',
            name: 'map_tool',
            inputSchema: {
              type: 'object',
              properties: {},
              propertyNames: { pattern: '^[a-z]+$' },
              additionalProperties: { type: 'string' }
            }
          }
        ]
      },
      { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model }
    )

    expect(result.tools).toEqual([
      {
        type: 'function',
        name: 'map_tool',
        inputSchema: {
          type: 'object',
          properties: {},
          ...(recognized ? {} : { propertyNames: { pattern: '^[a-z]+$' } }),
          additionalProperties: { type: 'string' }
        }
      }
    ])
  })

  it.each([ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OLLAMA_CHAT, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, undefined])(
    'leaves Gemini key constraints alone on endpoint %s',
    async (endpointType) => {
      const inputSchema: JSONSchema7 = {
        type: 'object',
        properties: {},
        propertyNames: { pattern: '^[a-z]+$' },
        additionalProperties: { type: 'string' }
      }
      const result = await transform(
        { prompt: [], tools: [{ type: 'function', name: 'map_tool', inputSchema }] },
        { endpointType, model: GEMINI_MODEL }
      )

      expect(result.tools).toEqual([
        {
          type: 'function',
          name: 'map_tool',
          inputSchema,
          ...(endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ? { strict: false } : {})
        }
      ])
    }
  )

  it('relaxes raw caller schemas through maps, lists and schema values without changing instance data or the original', async () => {
    const inputSchema = jsonSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { options: { $ref: '#/$defs/options' } },
      required: ['options'],
      additionalProperties: false,
      $defs: {
        options: {
          anyOf: [
            {
              type: 'object',
              propertyNames: { pattern: '^[a-z]+$' },
              additionalProperties: {
                type: 'object',
                propertyNames: { pattern: '^inner' },
                additionalProperties: { type: 'string' }
              }
            },
            { type: 'null' }
          ]
        }
      },
      default: { propertyNames: 'instance data', options: { propertyNames: 'also instance data' } }
    })
    const original = await inputSchema.jsonSchema
    const before = JSON.parse(JSON.stringify(original))
    const result = await transform(
      { prompt: [], tools: [{ type: 'function', name: 'raw_map', inputSchema: original }] },
      { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model: GEMINI_MODEL }
    )

    expect(result.tools).toEqual([
      {
        type: 'function',
        name: 'raw_map',
        inputSchema: {
          type: 'object',
          properties: { options: { $ref: '#/$defs/options' } },
          required: ['options'],
          additionalProperties: false,
          $defs: {
            options: {
              anyOf: [
                { type: 'object', additionalProperties: { type: 'object', additionalProperties: { type: 'string' } } },
                { type: 'null' }
              ]
            }
          },
          default: { propertyNames: 'instance data', options: { propertyNames: 'also instance data' } }
        }
      }
    ])
    expect(await inputSchema.jsonSchema).toEqual(before)
  })

  it('keeps the original MCP validator rejecting bad keys and values after provider normalization', async () => {
    const inputSchema = createMcpInputSchema({
      type: 'object',
      properties: {
        options: { type: 'object', propertyNames: { pattern: '^[a-z]+$' }, additionalProperties: { type: 'string' } }
      },
      required: ['options'],
      additionalProperties: false
    })
    const original = await inputSchema.jsonSchema
    const before = JSON.parse(JSON.stringify(original))
    const result = await transform(
      { prompt: [], tools: [{ type: 'function', name: 'mcp_map', inputSchema: original }] },
      { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model: GEMINI_MODEL }
    )

    expect(result.tools).toEqual([
      {
        type: 'function',
        name: 'mcp_map',
        inputSchema: {
          type: 'object',
          properties: { options: { type: 'object', additionalProperties: { type: 'string' } } },
          required: ['options'],
          additionalProperties: false
        }
      }
    ])
    expect(await inputSchema.jsonSchema).toEqual(before)
    expect(await inputSchema.validate!({ options: { valid: 'value' } })).toMatchObject({ success: true })
    expect(await inputSchema.validate!({ options: { 'BAD-KEY': 'value' } })).toMatchObject({ success: false })
    expect(await inputSchema.validate!({ options: { valid: 123 } })).toMatchObject({ success: false })
  })

  it('removes invalid null required lists without losing references or similarly named properties', async () => {
    const schema = {
      type: 'object',
      required: null,
      properties: { required: { type: 'string' }, value: { $ref: '#/$defs/value' } },
      $defs: { value: { anyOf: [{ type: 'object', required: null }, { type: 'string' }] } }
    }
    const result = await transform({
      prompt: [],
      tools: [{ type: 'function', name: 'lookup', inputSchema: schema as never }]
    })
    expect(result.tools?.[0]).toMatchObject({
      inputSchema: {
        type: 'object',
        properties: schema.properties,
        $defs: { value: { anyOf: [{ type: 'object' }, { type: 'string' }] } }
      }
    })
    expect(JSON.stringify(result.tools)).not.toContain('"required":null')
    expect(schema.required).toBeNull()
  })

  it.each(ANTHROPIC_PROVIDER_CASES)(
    'applies the $provider input examples policy with built-in meta tools',
    async ({ provider, modelId, createModel, omitExamples }) => {
      const { requests, captureFetch } = captureRequest()
      const tools = createMetaTools()
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      const originals = Object.values(tools).map((entry) => structuredClone(entry.inputExamples))
      const model = wrapLanguageModel({
        model: createModel(captureFetch),
        middleware: await getMiddleware({
          aiSdkProviderId: provider,
          runtimeProviderId: provider,
          endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        })
      })
      await expect(generateText({ model, prompt: 'hello', tools, maxRetries: 0 })).rejects.toBeDefined()
      expect(requests).toHaveLength(1)
      const request = requests[0]
      expect(new URL(request.url).pathname).toBe('/messages')
      expect(request.body.model).toBe(modelId)
      expect(request.body.tools.map((entry) => entry.name)).toEqual(Object.keys(tools))
      expect(request.body.tools[0].cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
      for (const [index, [name, original]] of Object.entries(tools).entries()) {
        const sent = request.body.tools[index]
        expect(sent.name).toBe(name)
        expect(sent.description).toBe(original.description)
        expect(sent.description.length).toBeGreaterThan(0)
        const expectedSchema = { ...(await asSchema(original.inputSchema).jsonSchema) }
        delete expectedSchema.$schema
        expect(sent.input_schema).toEqual(expectedSchema)
        expect(sent.input_schema.type).toBe('object')
        expect(Object.keys(sent.input_schema.properties).length).toBeGreaterThan(0)
        if (omitExamples) expect(sent).not.toHaveProperty('input_examples')
        else expect(sent.input_examples).toEqual(original.inputExamples!.map((example) => example.input))
        expect(original.inputExamples).toEqual(originals[index])
        expect(original.inputExamples!.length).toBeGreaterThan(0)
      }
      const betas =
        request.headers
          .get('anthropic-beta')
          ?.split(',')
          .map((beta) => beta.trim()) ?? []
      if (omitExamples) expect(betas).not.toContain('advanced-tool-use-2025-11-20')
      else expect(betas).toContain('advanced-tool-use-2025-11-20')
    }
  )

  it.each(ANTHROPIC_PROVIDER_CASES.filter(({ omitExamples }) => omitExamples))(
    'omits input_examples and their beta on consumed $provider Anthropic streams',
    async ({ provider, createModel }) => {
      const { requests, captureFetch } = captureRequest()
      const model = wrapLanguageModel({
        model: createModel(captureFetch),
        middleware: await getMiddleware({
          aiSdkProviderId: provider,
          runtimeProviderId: provider,
          endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        })
      })
      const result = streamText({ model, prompt: 'hello', tools: createMetaTools(), maxRetries: 0 })
      const partTypes: string[] = []
      for await (const part of result.fullStream) partTypes.push(part.type)
      expect(partTypes).toContain('error')
      expect(requests).toHaveLength(1)
      expect(new URL(requests[0].url).pathname).toBe('/messages')
      expect(requests[0].body.stream).toBe(true)
      expect(requests[0].body.tools.map((entry) => entry.name)).toEqual(['tool_search', 'tool_inspect', 'tool_invoke'])
      for (const sent of requests[0].body.tools) expect(sent).not.toHaveProperty('input_examples')
      expect(requests[0].body.tools[0].cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
      const betas =
        requests[0].headers
          .get('anthropic-beta')
          ?.split(',')
          .map((beta) => beta.trim()) ?? []
      expect(betas).not.toContain('advanced-tool-use-2025-11-20')
    }
  )

  it('strips unsupported validation keywords from nested strict schemas without mutating the source', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'lookup',
          strict: true,
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', minLength: 1, pattern: '^.+$', description: 'q' },
              offset: { type: 'integer', minimum: 0, maximum: 9007199254740991 },
              tags: { type: 'array', minItems: 1, items: { type: 'string', maxLength: 8 } },
              mode: {
                anyOf: [
                  { type: 'string', enum: ['a', 'b'] },
                  { type: 'number', multipleOf: 2 }
                ]
              }
            },
            required: ['query', 'offset'],
            additionalProperties: false
          }
        }
      ]
    }
    const originalTool = params.tools![0]
    if (originalTool.type !== 'function') throw new Error('expected a function tool fixture')

    const result = await transform(params)
    const transformed = result.tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

    expect(transformed.inputSchema).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string', description: 'q' },
        offset: { type: 'integer' },
        tags: { type: 'array', items: { type: 'string' } },
        mode: { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'number' }] }
      },
      required: ['query', 'offset'],
      additionalProperties: false
    })
    expect(originalTool.inputSchema.properties).toMatchObject({ offset: { type: 'integer', minimum: 0 } })
  })

  it('keeps a property that is named like a keyword', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'range',
          strict: true,
          inputSchema: {
            type: 'object',
            properties: { minimum: { type: 'integer', minimum: 0 }, pattern: { type: 'string' } },
            required: ['minimum', 'pattern']
          }
        }
      ]
    }

    const transformed = (await transform(params)).tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

    expect(transformed.inputSchema.properties).toEqual({
      minimum: { type: 'integer' },
      pattern: { type: 'string' }
    })
  })

  it('strips the Gemini-rejected keywords from non-strict tools too, and only those (issue #10052)', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'mcp_tool',
          inputSchema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: {
              $schema: { type: 'string' },
              ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.1, minimum: 0 },
              ids: { type: 'array', uniqueItems: true, minItems: 1, items: { type: 'string', minLength: 1 } }
            }
          }
        }
      ]
    }

    const transformed = (await transform(params)).tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

    expect(transformed.inputSchema.$schema).toBeUndefined()
    expect(transformed.inputSchema.properties).toEqual({
      // A property named `$schema` is not the dialect keyword; `minimum`/`minItems`/
      // `minLength` are real Gemini Schema fields and only strict mode rejects them.
      $schema: { type: 'string' },
      ratio: { type: 'number', minimum: 0 },
      ids: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }
    })
  })

  it('drops only tools with untyped array items on the Gemini endpoint', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'calendar_create',
          inputSchema: {
            type: 'object',
            properties: { attendeesToAdd: { type: 'array' } }
          }
        },
        {
          type: 'function',
          name: 'calendar_update',
          inputSchema: {
            type: 'object',
            properties: { reminders: { type: 'array', items: {} } }
          }
        },
        {
          type: 'function',
          name: 'lookup',
          inputSchema: {
            type: 'object',
            properties: { ids: { type: 'array', items: { type: 'string' } } }
          }
        },
        { type: 'provider', id: 'google.search', name: 'search', args: { mode: 'auto' } }
      ]
    }

    const result = await transform(params, {
      aiSdkProviderId: 'google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })

    expect(result.tools?.map((tool) => tool.name)).toEqual(['lookup', 'search'])
    expect(params.tools).toHaveLength(4)
  })

  it('keeps boolean-true array items because the Google SDK serializes them with a type', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'accept_any_value',
          inputSchema: {
            type: 'object',
            properties: { values: { type: 'array', items: true } }
          }
        }
      ]
    }

    expect(
      await transform(params, {
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        runtimeProviderId: 'google'
      })
    ).toEqual(params)
  })

  it('does not apply Gemini array filtering to Vertex MaaS tools', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'calendar_create',
          inputSchema: { type: 'object', properties: { attendees: { type: 'array' } } }
        }
      ]
    }

    expect(
      await transform(params, {
        aiSdkProviderId: 'google-vertex',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        runtimeProviderId: 'google-vertex-maas'
      })
    ).toEqual(params)
  })

  // Keep every schema-bearing traversal route covered, not just properties.
  it.each([
    ['patternProperties', { patternProperties: { nested: { type: 'array' } } }],
    ['$defs', { $defs: { nested: { type: 'array' } } }],
    ['definitions', { definitions: { nested: { type: 'array' } } }],
    ['dependentSchemas', { dependentSchemas: { nested: { type: 'array' } } }],
    ['allOf', { allOf: [{ type: 'array' }] }],
    ['anyOf', { anyOf: [{ type: 'array' }] }],
    ['oneOf', { oneOf: [{ type: 'array' }] }],
    ['prefixItems', { prefixItems: [{ type: 'array' }] }],
    ['items', { items: { type: 'array' } }],
    ['additionalItems', { additionalItems: { type: 'array' } }],
    ['additionalProperties', { additionalProperties: { type: 'array' } }],
    ['contains', { contains: { type: 'array' } }],
    ['propertyNames', { propertyNames: { type: 'array' } }],
    ['not', { not: { type: 'array' } }],
    ['if', { if: { type: 'array' } }],
    ['then', { then: { type: 'array' } }],
    ['else', { else: { type: 'array' } }]
  ] as const)('drops an incompatible array found through %s', async (branchName, branch) => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: `nested_${branchName}`,
          inputSchema: { type: 'object', properties: { nested: branch } } as never
        }
      ]
    }

    const result = await transform(params, {
      aiSdkProviderId: 'google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })

    expect(result.tools).toEqual([])
  })

  it('does not drop untyped array tools outside the Gemini endpoint', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'calendar_create',
          inputSchema: { type: 'object', properties: { attendees: { type: 'array' } } }
        }
      ]
    }

    expect(
      await transform(params, {
        aiSdkProviderId: 'anthropic',
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      })
    ).toEqual(params)
  })

  it('prevents an item-less array from reaching Google function declarations', async () => {
    let capturedBody: unknown
    const captureFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ error: { message: 'captured' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
    }

    const model = wrapLanguageModel({
      model: createGoogleGenerativeAI({ apiKey: 'test-key', fetch: captureFetch })('gemini-3.5-flash'),
      middleware: await getMiddleware({
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: {
          malformed: tool({ inputSchema: z.object({ attendees: z.array(z.unknown()) }) }),
          valid: tool({ inputSchema: z.object({ ids: z.array(z.string()) }) })
        }
      })
    ).rejects.toBeDefined()

    const declarations = (
      capturedBody as {
        tools: Array<{
          functionDeclarations: Array<{
            name: string
            parameters: { properties: Record<string, unknown> }
          }>
        }>
      }
    ).tools[0].functionDeclarations
    expect(declarations.map((declaration) => declaration.name)).toEqual(['valid'])
    expect(declarations[0].parameters.properties.ids).toEqual({ type: 'array', items: { type: 'string' } })
  })

  // Anthropic 400s on the numeric bounds (issue #18037); OpenAI's strict subset
  // rejects minLength/maxLength. Both schemas must go out clean.
  it.each([
    {
      provider: 'anthropic',
      createModel: (fetch: typeof globalThis.fetch) => createAnthropic({ apiKey: 'test-key', fetch })('claude-opus-5'),
      readTool: (body: unknown) => (body as { tools: Array<{ strict?: boolean; input_schema: unknown }> }).tools[0]
    },
    {
      provider: 'openai',
      createModel: (fetch: typeof globalThis.fetch) => createOpenAI({ apiKey: 'test-key', fetch }).chat('gpt-5'),
      readTool: (body: unknown) => {
        const { function: fn } = (body as { tools: Array<{ function: { strict?: boolean; parameters: unknown } }> })
          .tools[0]
        return { strict: fn.strict, input_schema: fn.parameters }
      }
    }
  ])('sends a $provider-acceptable read_file strict schema', async ({ createModel, readTool }) => {
    let capturedBody: unknown
    const captureFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ error: { message: 'captured' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
    }

    const model = wrapLanguageModel({ model: createModel(captureFetch), middleware: await getMiddleware() })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: { read_file: tool({ inputSchema: readFileInputSchema, strict: true }) }
      })
    ).rejects.toBeDefined()

    const sent = readTool(capturedBody)
    expect(sent.strict).toBe(true)
    expect(JSON.stringify(sent.input_schema)).not.toMatch(/"(minimum|maximum|minLength)"/)
  })

  // Responses (incl. Azure OpenAI) treat a tool without `strict` as strict and
  // mark every property required, so the model invents optional MCP arguments.
  it('opts non-strict tools out of the Azure Responses default strict mode', async () => {
    const { requests, captureFetch } = captureRequest()
    const model = wrapLanguageModel({
      model: createAzure({ resourceName: 'test', apiKey: 'test-key', fetch: captureFetch }).responses('gpt-5'),
      middleware: await getMiddleware({
        aiSdkProviderId: 'azure-responses',
        endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES
      })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: {
          sequentialthinking: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: { thought: { type: 'string' }, chainId: { type: 'string' } },
              required: ['thought']
            })
          }),
          read_file: tool({ inputSchema: readFileInputSchema, strict: true })
        }
      })
    ).rejects.toBeDefined()

    const sent = (
      requests[0].body as unknown as {
        tools: Array<{ name: string; strict?: boolean; parameters: { required?: string[] } }>
      }
    ).tools
    const byName = Object.fromEntries(sent.map((entry) => [entry.name, entry]))
    expect(byName.sequentialthinking.strict).toBe(false)
    expect(byName.sequentialthinking.parameters.required).toEqual(['thought'])
    expect(byName.read_file.strict).toBe(true)
  })

  // Strict-unaware upstreams such as Bedrock reject an unexpected `strict` key (issue #23378).
  it.each([
    {
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      createModel: (fetch: typeof globalThis.fetch) => createOpenAI({ apiKey: 'test-key', fetch }).chat('gpt-5'),
      readTool: (body: unknown) => (body as { tools: Array<{ function: object }> }).tools[0].function
    },
    {
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      createModel: (fetch: typeof globalThis.fetch) => createAnthropic({ apiKey: 'test-key', fetch })('claude-opus-5'),
      readTool: (body: unknown) => (body as { tools: object[] }).tools[0]
    }
  ])('sends no strict key for a non-strict tool on $endpointType', async ({ endpointType, createModel, readTool }) => {
    const { requests, captureFetch } = captureRequest()
    const model = wrapLanguageModel({
      model: createModel(captureFetch),
      middleware: await getMiddleware({ endpointType })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: { lookup: tool({ inputSchema: z.object({ query: z.string(), limit: z.number().optional() }) }) }
      })
    ).rejects.toBeDefined()

    expect(readTool(requests[0].body)).not.toHaveProperty('strict')
  })

  // Gemini's Schema proto types `enum` as string lists; a numeric or boolean
  // `enum`/`const` 400s the whole request (browser `click.clickCount`).
  it('replaces numeric and boolean enum/const with their bare type on the Gemini endpoint only', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'click',
          inputSchema: {
            type: 'object',
            properties: {
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              clickCount: {
                default: 1,
                anyOf: [
                  { type: 'number', const: 1 },
                  { type: 'number', const: 2 }
                ]
              },
              level: { type: 'integer', enum: [1, 2, 3] },
              ratio: { enum: [0.5, 1.5] },
              flag: { type: 'boolean', const: true }
            }
          }
        }
      ]
    }

    const transformed = (
      await transform(params, {
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    ).tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

    expect(transformed.inputSchema.properties).toEqual({
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      clickCount: { default: 1, anyOf: [{ type: 'number' }, { type: 'number' }] },
      level: { type: 'integer' },
      ratio: { type: 'number' },
      flag: { type: 'boolean' }
    })

    const untouched = (
      await transform(params, {
        aiSdkProviderId: 'anthropic',
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      })
    ).tools?.[0]
    expect(untouched).toBe(params.tools?.[0])
  })

  it('sends mixed MCP enums through CherryIN Gemini while preserving the original input contract', async () => {
    const original: JSONSchema7 = {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['auto', 1] },
        level: { type: ['string', 'integer', 'null'], enum: ['auto', 1, null] },
        detail: { enum: ['auto', true] },
        config: { type: 'object', enum: [{ enabled: true }], description: 'Configuration.' },
        status: { type: 'string', enum: ['ready', 'busy'] }
      },
      required: ['mode', 'level', 'detail', 'config', 'status']
    }
    const before = JSON.parse(JSON.stringify(original))
    const schema = createMcpInputSchema(original)
    const valid = createMcpInputSchema({ type: 'object', properties: { value: { type: 'string', enum: ['ok'] } } })
    const requests: Array<{
      tools: Array<{ functionDeclarations: Array<{ name: string; parameters: JSONSchema7 }> }>
    }> = []
    const args = { mode: 'auto', level: 1, detail: true, config: { enabled: true }, status: 'ready' }
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({
        candidates: [
          { content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args } }] }, finishReason: 'STOP' }
        ]
      })
    }
    const modelId = 'google/gemini-4-argon'
    const model = wrapLanguageModel({
      model: createCherryIn({ apiKey: 'test-key', endpointType: 'gemini', fetch })(modelId),
      middleware: await getMiddleware({
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        runtimeProviderId: 'cherryin',
        model: { ...GEMINI_MODEL, id: `cherryin::${modelId}`, providerId: 'cherryin', apiModelId: modelId }
      })
    })

    const result = await generateText({
      model,
      prompt: 'Use a tool',
      tools: {
        lookup: tool({ inputSchema: schema, execute: async (input) => input }),
        check: tool({ inputSchema: valid })
      }
    })
    expect(result.toolResults).toMatchObject([{ toolName: 'lookup', output: args }])

    expect(requests).toHaveLength(1)
    const [lookup, check] = requests[0].tools[0].functionDeclarations
    expect(lookup.name).toBe('lookup')
    expect(lookup.parameters.properties).toEqual({
      mode: { type: 'string', enum: ['auto'] },
      level: {
        nullable: true,
        anyOf: [
          { type: 'string', enum: ['auto'] },
          { type: 'integer', description: 'Allowed values (JSON): [1].' }
        ]
      },
      detail: {
        anyOf: [
          { type: 'string', enum: ['auto'] },
          { type: 'boolean', description: 'Allowed values (JSON): [true].' }
        ]
      },
      config: { type: 'object', description: 'Configuration. Original enum values (JSON): [{"enabled":true}].' },
      status: { type: 'string', enum: ['ready', 'busy'] }
    })
    expect(check.parameters).toEqual(await valid.jsonSchema)
    expect(original).toEqual(before)
    expect(await schema.jsonSchema).toEqual(before)
    expect(await schema.validate!(args)).toMatchObject({ success: true })
    expect(await schema.validate!({ ...args, level: null })).toMatchObject({ success: true })
    expect(await schema.validate!({ ...args, level: '1' })).toMatchObject({ success: false })
    expect(await schema.validate!({ ...args, mode: 1 })).toMatchObject({ success: false })
    expect(await schema.validate!({ ...args, config: { enabled: false } })).toMatchObject({ success: false })

    const openAI = await transform(
      { prompt: [], tools: [{ type: 'function', name: 'lookup', strict: true, inputSchema: original }] },
      { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
    )
    expect(openAI.tools?.[0]).toMatchObject({ inputSchema: before })
  })

  it('keeps numeric literal unions out of the wire enum field in Google function declarations', async () => {
    let capturedBody: unknown
    const captureFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ error: { message: 'captured' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
    }

    const model = wrapLanguageModel({
      model: createGoogleGenerativeAI({ apiKey: 'test-key', fetch: captureFetch })('gemini-3.5-flash'),
      middleware: await getMiddleware({
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: {
          click: tool({
            inputSchema: z.object({ clickCount: z.union([z.literal(1), z.literal(2)]).default(1) })
          })
        }
      })
    ).rejects.toBeDefined()

    const declaration = (
      capturedBody as {
        tools: Array<{
          functionDeclarations: Array<{ name: string; parameters: { properties: Record<string, unknown> } }>
        }>
      }
    ).tools[0].functionDeclarations[0]
    expect(declaration.name).toBe('click')
    // `z.union([z.literal(1), z.literal(2)])` used to reach Gemini as
    // `anyOf: [{ enum: [1] }, { enum: [2] }]` and 400 the whole request.
    expect(declaration.parameters.properties.clickCount).toEqual({ anyOf: [{ type: 'number' }, { type: 'number' }] })
  })

  it('sends tools whose const or enum the Google adapter would reject, keeping the values in the description', async () => {
    const requests: Array<{
      tools: Array<{
        functionDeclarations: Array<{ name: string; parameters: { properties: Record<string, unknown> } }>
      }>
    }> = []
    const captureFetch: typeof globalThis.fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({ error: { message: 'captured' } }, { status: 400 })
    }
    const model = wrapLanguageModel({
      model: createGoogleGenerativeAI({ apiKey: 'test-key', fetch: captureFetch })('gemini-3.5-flash'),
      middleware: await getMiddleware({
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        maxRetries: 0,
        tools: {
          search: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: {
                mode: { type: 'number', const: 'auto' },
                cursor: { type: 'string', const: null },
                scope: { type: ['string', 'null'], const: null },
                filter: { const: { kind: 'all' }, description: 'Filter.' },
                tags: { const: ['a'] },
                empty: { enum: [] },
                status: { type: 'string', enum: ['ready', 'busy'] },
                level: { enum: [1, 2, null] },
                flag: { enum: [true, null] },
                optional: {
                  anyOf: [
                    { type: 'string', enum: ['a'] },
                    { type: 'null', enum: [null] }
                  ]
                }
              }
            })
          })
        }
      })
    ).rejects.toMatchObject({ name: 'AI_APICallError' })

    expect(requests).toHaveLength(1)
    expect(requests[0].tools[0].functionDeclarations[0].parameters.properties).toEqual({
      mode: { type: 'number', description: 'Required value (JSON): "auto".' },
      cursor: { type: 'string', description: 'Required value (JSON): null.' },
      scope: { type: 'string', description: 'Required value (JSON): null.', nullable: true },
      filter: { type: 'object', description: 'Filter. Required value (JSON): {"kind":"all"}.' },
      tags: { type: 'string', description: 'Required value (JSON): ["a"].' },
      empty: { type: 'string', description: 'Original enum values (JSON): [].' },
      status: { type: 'string', enum: ['ready', 'busy'] },
      level: { type: 'integer', nullable: true },
      flag: { type: 'boolean', nullable: true },
      optional: { type: 'string', enum: ['a'], nullable: true }
    })
  })

  // Gemini's function-declaration proto has no `propertyNames` /
  // `additionalProperties` fields (issue #20939) — they 400 the whole
  // request as `Unknown name ... Cannot find field`.
  it('drops propertyNames and additionalProperties for Gemini, keeping them elsewhere', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'search',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'q' },
              options: {
                type: 'object',
                properties: { limit: { type: 'integer' } },
                propertyNames: { pattern: '^[a-z]+$' },
                additionalProperties: { type: 'string' }
              }
            },
            required: ['query'],
            additionalProperties: false
          }
        },
        {
          type: 'function',
          name: 'strict_search',
          strict: true,
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false
          }
        }
      ]
    }

    const transformed = (
      await transform(params, {
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    ).tools
    const [search, strictSearch] = transformed ?? []
    if (search?.type !== 'function' || strictSearch?.type !== 'function') {
      throw new Error('expected transformed function tools')
    }

    expect(search.inputSchema).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string', description: 'q' },
        options: { type: 'object', properties: { limit: { type: 'integer' } } }
      },
      required: ['query']
    })
    expect(strictSearch.inputSchema).toEqual({
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    })

    const untouched = (
      await transform(params, {
        aiSdkProviderId: 'anthropic',
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      })
    ).tools
    expect(untouched?.[0]).toBe(params.tools?.[0])
    expect(untouched?.[1]).toBe(params.tools?.[1])
  })

  it.each([
    ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    ENDPOINT_TYPE.OPENAI_RESPONSES,
    ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  ])(
    'removes empty additionalProperties recursively on %s without mutation and is idempotent',
    async (endpointType) => {
      const params: LanguageModelV3CallOptions = {
        prompt: [],
        tools: [
          {
            type: 'function',
            name: 'search',
            inputSchema: {
              type: 'object',
              additionalProperties: {},
              properties: {
                additionalProperties: {},
                propertyNames: { type: 'string' },
                nested: { type: 'object', properties: {}, additionalProperties: {} },
                rows: { type: 'array', items: { type: 'object', properties: {}, additionalProperties: {} } },
                choice: {
                  oneOf: [{ type: 'object', properties: {}, additionalProperties: {} }],
                  anyOf: [{ type: 'object', properties: {}, additionalProperties: {} }]
                }
              }
            }
          }
        ]
      }
      // oxlint-disable-next-line no-restricted-globals -- Keep an independent snapshot to detect nested mutations.
      const original = structuredClone(params)

      const normalized = await transform(params, { endpointType })
      const transformed = normalized.tools?.[0]
      if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

      expect(transformed.inputSchema).toEqual({
        type: 'object',
        properties: {
          additionalProperties: {},
          propertyNames: { type: 'string' },
          nested: { type: 'object', properties: {} },
          rows: { type: 'array', items: { type: 'object', properties: {} } },
          choice: {
            oneOf: [{ type: 'object', properties: {} }],
            anyOf: [{ type: 'object', properties: {} }]
          }
        }
      })
      expect(await transform(normalized, { endpointType })).toEqual(normalized)
      expect(params).toEqual(original)
    }
  )

  it('preserves own __proto__ keys when sibling schemas are normalized', async () => {
    const inputSchema = JSON.parse(`{
      "type": "object",
      "properties": {
        "__proto__": { "type": "string" },
        "options": {
          "type": "object",
          "properties": {},
          "additionalProperties": {},
          "__proto__": { "type": "number" }
        }
      },
      "required": ["__proto__", "options"],
      "additionalProperties": false,
      "__proto__": { "type": "boolean" }
    }`)
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [{ type: 'function', name: 'search', inputSchema }]
    }

    const transformed = (await transform(params)).tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')
    const schema = transformed.inputSchema
    const properties = schema.properties!

    expect(Object.hasOwn(properties, '__proto__')).toBe(true)
    expect(properties.__proto__).toEqual({ type: 'string' })
    expect(Object.keys(properties)).toEqual(['__proto__', 'options'])
    expect(schema.required).toEqual(['__proto__', 'options'])
    expect(schema.additionalProperties).toBe(false)
    expect(Object.hasOwn(schema, '__proto__')).toBe(true)
    expect(schema).toHaveProperty('__proto__', { type: 'boolean' })
    expect(Object.hasOwn(properties.options as JSONSchema7, '__proto__')).toBe(true)
    expect(properties.options).toEqual({ type: 'object', properties: {}, ['__proto__']: { type: 'number' } })
    expect(inputSchema.properties.options.additionalProperties).toEqual({})
  })

  it('preserves non-plain additionalProperties by identity while removing plain empty objects', async () => {
    class StringSchema {
      toJSON() {
        return { type: 'string' }
      }
    }
    const additionalProperties = new StringSchema() as JSONSchema7
    const inputSchema = {
      type: 'object' as const,
      properties: {
        typed: { type: 'object' as const, additionalProperties },
        empty: { type: 'object' as const, additionalProperties: {} },
        nullPrototype: { type: 'object' as const, additionalProperties: Object.create(null) }
      }
    }
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [{ type: 'function', name: 'search', inputSchema }]
    }

    const transformed = (await transform(params)).tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

    const properties = transformed.inputSchema.properties!
    const typedSchema = properties.typed as { additionalProperties: unknown }
    expect(typedSchema.additionalProperties).toBe(additionalProperties)
    expect(JSON.stringify(typedSchema)).toBe('{"type":"object","additionalProperties":{"type":"string"}}')
    expect(properties.empty).toEqual({ type: 'object' })
    expect(properties.nullPrototype).toEqual({ type: 'object' })
  })

  it.each([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.ANTHROPIC_MESSAGES])(
    'preserves absent, boolean, and typed additionalProperties and propertyNames on %s',
    async (endpointType) => {
      const inputSchema = {
        type: 'object' as const,
        properties: {
          absent: { type: 'object' as const, properties: {} },
          open: { type: 'object' as const, additionalProperties: true },
          closed: { type: 'object' as const, additionalProperties: false },
          typed: { type: 'object' as const, additionalProperties: { type: 'string' as const } }
        },
        propertyNames: { pattern: '^[a-z]+$' },
        additionalProperties: true
      }
      const params: LanguageModelV3CallOptions = {
        prompt: [],
        tools: [{ type: 'function', name: 'search', inputSchema }]
      }

      const transformed = (await transform(params, { endpointType })).tools?.[0]
      if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

      expect(transformed.inputSchema).toEqual(inputSchema)
      expect(transformed.inputSchema.properties?.absent).not.toHaveProperty('additionalProperties')
    }
  )

  it.each([true, false, undefined])('keeps the strict keyword policy with strict=%s', async (strict) => {
    for (const endpointType of [
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      ENDPOINT_TYPE.OPENAI_RESPONSES,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    ]) {
      const params: LanguageModelV3CallOptions = {
        prompt: [],
        tools: [
          {
            type: 'function',
            name: 'search',
            ...(strict === undefined ? {} : { strict }),
            inputSchema: {
              type: 'object',
              properties: { query: { type: 'string', minLength: 1 } },
              additionalProperties: {}
            }
          }
        ]
      }

      const transformed = (await transform(params, { endpointType })).tools?.[0]
      if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

      expect(transformed.inputSchema).toEqual({
        type: 'object',
        properties: { query: strict === true ? { type: 'string' } : { type: 'string', minLength: 1 } }
      })
      if (strict === undefined && endpointType !== ENDPOINT_TYPE.OPENAI_RESPONSES) {
        expect(transformed).not.toHaveProperty('strict')
      } else {
        expect(transformed.strict).toBe(strict ?? false)
      }
    }
  })

  it('sends Gemini-shaped requests without propertyNames or additionalProperties', async () => {
    // Relay-style scope (e.g. aihubmix/newapi wrapping Gemini): endpointType is
    // GOOGLE_GENERATE_CONTENT while the downstream relay translates schemas
    // literally, so the repo-owned middleware is the last choke point (issue #20939).
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'search',
          // MCP-style raw JSON schema (bypasses zod conversion, like live MCP tools).
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              options: {
                type: 'object',
                properties: { limit: { type: 'integer' } },
                propertyNames: { pattern: '^[a-z]+$' },
                additionalProperties: { type: 'string' }
              }
            },
            required: ['query'],
            additionalProperties: false
          }
        }
      ]
    }

    for (const scope of [
      { aiSdkProviderId: 'google', endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT },
      { aiSdkProviderId: 'aihubmix', endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT }
    ] as const) {
      const transformed = (await transform(params, scope)).tools?.[0]
      if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')
      expect(transformed.inputSchema).toEqual({
        type: 'object',
        properties: {
          query: { type: 'string' },
          options: { type: 'object', properties: { limit: { type: 'integer' } } }
        },
        required: ['query']
      })
    }
  })

  it('preserves OpenAI-compatible Gemini constraints and untyped-array tools on New API relays', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'relay_tool',
          inputSchema: {
            type: 'object',
            properties: {
              count: { type: 'integer', enum: [1, 2] },
              flag: { const: true },
              values: { type: 'array' }
            },
            propertyNames: { pattern: '^[a-z]+$' },
            additionalProperties: false
          }
        }
      ]
    }
    const result = await transform(params, {
      runtimeProviderId: 'newapi',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      model: makeModel({ apiModelId: 'gemini-3.8-flash' }),
      provider: makeProvider({ id: 'aionly', presetProviderId: 'aionly' })
    })
    expect(result.tools).toHaveLength(1)
    const transformed = result.tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')
    // Since #24664, propertyNames is stripped for recognizable Gemini identities on
    // chat-completions relays; every other constraint passes through untouched.
    expect(transformed.inputSchema).toEqual({
      type: 'object',
      properties: {
        count: { type: 'integer', enum: [1, 2] },
        // A bare `const` now travels as a required-value note on a plain boolean.
        flag: { type: 'boolean', description: 'Required value (JSON): true.' },
        values: { type: 'array' }
      },
      additionalProperties: false
    })
  })

  it('keeps propertyNames and additionalProperties out of Gemini wire declarations', async () => {
    // Wire-level guard for the same contract: drives the real @ai-sdk/google
    // package through a capturing fetch and pins the emitted declarations.
    let capturedBody: unknown
    const captureFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ error: { message: 'captured' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
    }

    const model = wrapLanguageModel({
      model: createGoogleGenerativeAI({ apiKey: 'test-key', fetch: captureFetch })('gemini-3.5-flash'),
      middleware: await getMiddleware({
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: {
          // MCP-style raw JSON schema (bypasses zod conversion, like live MCP tools).
          search: {
            description: 'search',
            inputSchema: jsonSchema({
              type: 'object',
              properties: {
                query: { type: 'string' },
                options: {
                  type: 'object',
                  properties: { limit: { type: 'integer' } },
                  propertyNames: { pattern: '^[a-z]+$' },
                  additionalProperties: { type: 'string' }
                }
              },
              required: ['query'],
              additionalProperties: false
            })
          }
        }
      })
    ).rejects.toBeDefined()

    const declaration = (
      capturedBody as {
        tools: Array<{
          functionDeclarations: Array<{ name: string; parameters: { properties: Record<string, unknown> } }>
        }>
      }
    ).tools[0].functionDeclarations[0]
    expect(declaration.name).toBe('search')
    expect(JSON.stringify(declaration.parameters)).not.toMatch(/"(propertyNames|additionalProperties)"/)
  })

  it('strips unsupported schema keywords from AiOnly Gemini MCP tool declarations', async () => {
    let capturedBody: unknown
    let capturedUrl = ''
    const captureFetch: typeof globalThis.fetch = async (input, init) => {
      capturedUrl = String(input)
      capturedBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ error: { message: 'captured' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
    }

    const model = wrapLanguageModel({
      model: createNewApi({
        apiKey: 'test-key',
        baseURL: 'https://api.aiionly.com/v1beta',
        endpointType: 'gemini',
        fetch: captureFetch
      })('gemini-3.8-flash'),
      middleware: await getMiddleware({
        aiSdkProviderId: 'newapi',
        runtimeProviderId: 'newapi',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: {
          search: {
            description: 'search',
            inputSchema: createMcpInputSchema({
              type: 'object',
              properties: {
                value: {
                  type: 'object',
                  propertyNames: { pattern: '^[a-z]+$' },
                  additionalProperties: { type: 'string' }
                }
              }
            })
          }
        }
      })
    ).rejects.toBeDefined()

    expect(new URL(capturedUrl).pathname).toBe('/v1beta/models/gemini-3.8-flash:generateContent')
    const parameters = (
      capturedBody as {
        tools: Array<{ functionDeclarations: Array<{ parameters: Record<string, unknown> }> }>
      }
    ).tools[0].functionDeclarations[0].parameters
    expect(JSON.stringify(parameters)).not.toMatch(/"(propertyNames|additionalProperties)"/)
  })

  // Gemini's Schema proto requires a concrete `type`: a draft-07 type array
  // (third-party MCP servers advertise nullable scalars as
  // `type: ["number", "null"]`) reaches convertJSONSchemaToOpenAPISchema, which
  // maps the array into an `anyOf` without ever setting a top-level `type`, and
  // Gemini 400s the whole request with "didn't specify the schema type field"
  // (issue #21394). Rewrite the array into explicit anyOf branches — one per
  // listed type — which the converter already folds into `nullable` + a typed
  // schema, keeping nullability instead of silently dropping the null branch.
  it('expands type arrays into anyOf branches on the Gemini endpoint only', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'cron',
          inputSchema: {
            type: 'object',
            properties: {
              timeout_minutes: {
                type: ['number', 'null'],
                minimum: 1,
                description: 'Timeout in minutes before the task is aborted.'
              },
              mode: { type: ['string', 'number'] },
              single: { type: ['string'] }
            }
          }
        }
      ]
    }

    const transformed = (
      await transform(params, {
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    ).tools?.[0]
    if (transformed?.type !== 'function') throw new Error('expected a transformed function tool')

    expect(transformed.inputSchema.properties).toEqual({
      timeout_minutes: {
        minimum: 1,
        description: 'Timeout in minutes before the task is aborted.',
        anyOf: [
          { minimum: 1, description: 'Timeout in minutes before the task is aborted.', type: 'number' },
          { type: 'null' }
        ]
      },
      mode: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      single: { type: 'string' }
    })

    const untouched = (
      await transform(params, {
        aiSdkProviderId: 'anthropic',
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      })
    ).tools?.[0]
    expect(untouched).toBe(params.tools?.[0])
  })

  it('keeps a type on nullable scalar properties in Google function declarations', async () => {
    // Wire-level guard: drives the real @ai-sdk/google package through a
    // capturing fetch. Without the rewrite the type array goes out as an
    // `anyOf` with no `type` and Gemini 400s the request.
    let capturedBody: unknown
    const captureFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ error: { message: 'captured' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
    }

    const model = wrapLanguageModel({
      model: createGoogleGenerativeAI({ apiKey: 'test-key', fetch: captureFetch })('gemini-3.5-flash'),
      middleware: await getMiddleware({
        aiSdkProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      })
    })

    await expect(
      generateText({
        model,
        prompt: 'hello',
        tools: {
          // MCP-style raw JSON schema (bypasses zod conversion, like live MCP tools).
          cron: {
            description: 'cron',
            inputSchema: jsonSchema({
              type: 'object',
              properties: {
                timeout_minutes: { type: ['number', 'null'], minimum: 1 }
              }
            })
          }
        }
      })
    ).rejects.toBeDefined()

    const declaration = (
      capturedBody as {
        tools: Array<{
          functionDeclarations: Array<{ name: string; parameters: { properties: Record<string, unknown> } }>
        }>
      }
    ).tools[0].functionDeclarations[0]
    expect(declaration.name).toBe('cron')
    expect(declaration.parameters.properties.timeout_minutes).toMatchObject({ type: 'number', nullable: true })
  })

  describe('Gemini anyOf required fields', () => {
    const googleScope = {
      aiSdkProviderId: 'google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      requestContext: { requestId: 'schema-test' }
    }
    const string = { type: 'string' } as const
    const number = { type: 'number' } as const

    async function captureGoogleTools(registry = new ToolRegistry()) {
      type Declaration = { name: string; parameters?: JSONSchema7; parametersJsonSchema?: JSONSchema7 }
      const requests: {
        tools: { functionDeclarations?: Declaration[] }[]
        toolConfig?: { functionCallingConfig?: unknown }
      }[] = []
      const fetch: typeof globalThis.fetch = async (input, init) => {
        requests.push(JSON.parse(String(init?.body)))
        const response = {
          candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }]
        }
        return String(input).includes(':streamGenerateContent')
          ? new Response(`data: ${JSON.stringify(response)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
          : Response.json(response)
      }
      const model = wrapLanguageModel({
        model: createGoogleGenerativeAI({ apiKey: 'test-key', fetch })('gemini-4-hydrogen'),
        middleware: await getMiddleware({ ...googleScope, registry })
      })
      return { model, requests }
    }

    it('identifies skipped MCP tools by their registered names and keeps wire IDs in the event key', async () => {
      const registry = new ToolRegistry()
      const alias = 'mcp__catalog__missingLookup_a03cb14334f1d76392ed'
      const broken = { type: 'object', properties: { value: { $ref: '#/$defs/missing' } } } as const
      const lookup = tool({
        inputSchema: jsonSchema(broken),
        metadata: { cherry: { tool: { type: 'mcp', serverName: 'Catalog', name: 'missing_lookup' } } }
      })
      registry.register({ name: alias, namespace: 'mcp:catalog', description: 'Lookup', defer: 'auto', tool: lookup })
      const { model, requests } = await captureGoogleTools(registry)
      mockNotificationService.publish.mockClear()
      await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          [alias]: lookup,
          plain_lookup: tool({ inputSchema: jsonSchema(broken) }),
          working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: string } }) })
        }
      })

      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
      const warning = mockNotificationService.publish.mock.calls[0]?.[0]
      expect(warning?.message).toContain('Catalog / missing_lookup, plain_lookup')
      expect(warning?.message).not.toContain(alias)
      expect(warning?.eventKey).toBe(`gemini-schema:schema-test:${alias},plain_lookup`)
    })

    it.each(['#/$defs/missing', 'https://example.test/schema.json', '#/properties/absent/value'])(
      'continues without a tool whose reference %s cannot be converted and names it in a notification',
      async (ref) => {
        const { model, requests } = await captureGoogleTools()
        mockNotificationService.publish.mockClear()
        const result = await generateText({
          model,
          prompt: 'Use a tool',
          tools: {
            broken_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: { $ref: ref } } }) }),
            working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: string } }) })
          }
        })
        expect(result.text).toBe('ok')
        expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
        const notification = mockNotificationService.publish.mock.calls[0]?.[0]
        expect(notification?.message).toContain('broken_lookup')
        expect(notification?.message).not.toContain('working_lookup')
        expect(notification).toMatchObject({
          kind: 'tool-schema-warning',
          category: 'system',
          title: t('ai.tool_schema.skipped_title')
        })
      }
    )

    it.each(['generate', 'stream'])('returns an answer through %s when every tool is omitted', async (mode) => {
      const { model, requests } = await captureGoogleTools()
      const params = {
        model,
        prompt: 'Answer without tools',
        toolChoice: 'required' as const,
        tools: {
          broken_lookup: tool({
            inputSchema: jsonSchema({ type: 'object', properties: { value: { $ref: '#/$defs/missing' } } })
          })
        }
      }
      const text = mode === 'stream' ? await streamText(params).text : (await generateText(params)).text
      expect(text).toBe('ok')
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0])).not.toContain('broken_lookup')
    })

    it.each([
      'if',
      'then',
      'else',
      'not',
      'contains',
      'additionalItems',
      'prefixItems',
      'patternProperties',
      'dependentSchemas',
      'dependencies'
    ])('retains tools with references under the ignored %s keyword', async (keyword) => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const reference = { $ref: 'https://example.test/condition.json' }
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { value: string },
        [keyword]: ['prefixItems'].includes(keyword)
          ? [reference]
          : ['patternProperties', 'dependentSchemas', 'dependencies'].includes(keyword)
            ? { ignored: reference }
            : reference
      }
      const result = await generateText({
        model,
        prompt: 'Answer',
        tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations).toEqual([
        {
          name: 'lookup',
          description: '',
          parameters: { type: 'object', properties: { value: string } }
        }
      ])
      expect(mockNotificationService.publish.mock.calls).toEqual([])
    })

    it('preserves the SDK recursive-schema fallback before later unsupported references', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { recursive: { $ref: '#/$defs/Node' }, later: { $ref: 'https://example.test/other.json' } },
        $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } }
      }
      const result = await generateText({
        model,
        prompt: 'Answer',
        tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parametersJsonSchema).toEqual(schema)
      expect(mockNotificationService.publish.mock.calls).toEqual([])
    })

    it('ignores a reference in the null branch removed by the Google converter', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const result = await generateText({
        model,
        prompt: 'Answer',
        tools: {
          lookup: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: { value: { anyOf: [{ type: 'null', $ref: 'https://example.test/unused.json' }, string] } }
            })
          })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parameters?.properties?.value).toEqual({
        type: 'string',
        nullable: true
      })
      expect(mockNotificationService.publish.mock.calls).toEqual([])
    })

    it('uses reference sibling overrides when deciding whether a tool can be sent', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const result = await generateText({
        model,
        prompt: 'Answer',
        tools: {
          lookup: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: { selected: { $ref: '#/$defs/Filter', properties: { value: string } } },
              $defs: {
                Filter: { type: 'object', properties: { ignored: { $ref: 'https://example.test/unused.json' } } }
              }
            })
          })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parameters?.properties?.selected).toEqual({
        type: 'object',
        properties: { value: string }
      })
      expect(mockNotificationService.publish.mock.calls).toEqual([])
    })

    it('continues when warning delivery fails', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockRejectedValueOnce(new Error('Notification delivery unavailable'))
      const result = await generateText({
        model,
        prompt: 'Answer',
        tools: {
          broken_lookup: tool({
            inputSchema: jsonSchema({ type: 'object', properties: { value: { $ref: '#/$defs/missing' } } })
          }),
          working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: string } }) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
    })

    it('does not satisfy a missing definition by allocating a synthetic name', async () => {
      mockNotificationService.publish.mockClear()
      const result = await transform(
        {
          prompt: [],
          tools: [
            {
              type: 'function',
              name: 'broken_lookup',
              inputSchema: {
                type: 'object',
                properties: {
                  valid: { $ref: '#/properties/container/properties/value' },
                  missing: { $ref: '#/$defs/cherry_ref_0' },
                  container: { type: 'object', properties: { value: string } }
                }
              }
            }
          ]
        },
        googleScope
      )
      expect(result.tools).toEqual([])
      expect(mockNotificationService.publish.mock.calls[0]?.[0].message).toContain('broken_lookup')
    })

    it('does not force an omitted tool when another declaration survives', async () => {
      const { model, requests } = await captureGoogleTools()
      await generateText({
        model,
        prompt: 'Use a tool',
        toolChoice: { type: 'tool', toolName: 'broken_lookup' },
        tools: {
          broken_lookup: tool({
            inputSchema: jsonSchema({ type: 'object', properties: { x: { $ref: '#/$defs/missing' } } })
          }),
          working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { x: string } }) })
        }
      })
      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
      expect(requests[0].toolConfig?.functionCallingConfig).toEqual({ mode: 'AUTO' })
    })

    it('ignores a condition pointing at a definition with an invalid Gemini union', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { x: string },
        if: { $ref: '#/$defs/a/$defs/b' },
        $defs: { a: { $defs: { b: { type: 'object', anyOf: [{ required: ['missing'] }] } } } }
      }
      await generateText({ model, prompt: 'Use a tool', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parameters?.properties).toEqual({ x: string })
    })

    it('ignores invalid unions referenced only inside an empty object', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { x: { type: 'object', allOf: [{ $ref: '#/$defs/a/$defs/b' }] } },
        $defs: { a: { $defs: { b: { type: 'object', anyOf: [{ required: ['missing'] }] } } } }
      }
      await generateText({ model, prompt: 'Answer', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      expect(requests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters?.properties).toEqual({
        x: { type: 'object' }
      })
    })

    it('does not expand a shared union graph hidden inside an empty object', async () => {
      const definitions: Record<string, JSONSchema7> = {
        N0: { type: 'object', properties: { y: string }, required: ['x'] }
      }
      for (let i = 1; i <= 30; i++) {
        const child = { $ref: `#/$defs/box/$defs/N${i - 1}` }
        const [declared, required] = i % 2 ? ['x', 'y'] : ['y', 'x']
        definitions[`N${i}`] = {
          type: 'object',
          properties: { [declared]: string },
          required: [required],
          anyOf: [child, child]
        }
      }
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { x: { type: 'object', allOf: [{ $ref: '#/$defs/box/$defs/N30' }] } },
        $defs: { box: { $defs: definitions } }
      }
      await generateText({ model, prompt: 'Answer', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      expect(requests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters?.properties).toEqual({
        x: { type: 'object' }
      })
    })

    it('preserves scoped pointers in the recursive JSON Schema fallback', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          recursive: { $ref: '#/$defs/Node' },
          value: number,
          nested: {
            $id: 'https://example.test/inner',
            type: 'object',
            properties: { value: string, selected: { $ref: '#/properties/value' } }
          }
        },
        $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } }
      }
      await generateText({ model, prompt: 'Answer', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      const advertised = requests[0].tools?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema
      expect(advertised).toEqual(schema)
      const validator = createMcpInputSchema(advertised!)
      expect(await validator.validate!({ nested: { selected: 'text' } })).toMatchObject({ success: true })
      expect(await validator.validate!({ nested: { selected: 5 } })).toMatchObject({ success: false })
    })

    it('retains a root reference with an ignored external reference in an empty object', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        $ref: '#/$defs/Input',
        $defs: {
          Input: {
            type: 'object',
            properties: {
              x: string,
              y: { type: 'object', additionalProperties: true, allOf: [{ $ref: 'https://example.test/schema' }] }
            }
          }
        }
      }
      await generateText({ model, prompt: 'Answer', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      expect(requests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters?.properties).toEqual({
        x: string,
        y: { type: 'object' }
      })
    })

    it('recognizes legacy resource ids used by the MCP validator', async () => {
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          value: number,
          nested: {
            ...{ id: 'https://example.test/inner' },
            type: 'object',
            properties: { value: string, selected: { $ref: '#/properties/value' } }
          }
        }
      }
      const validator = createMcpInputSchema(schema)
      expect(await validator.validate!({ nested: { selected: 'text' } })).toMatchObject({ success: true })
      expect(await validator.validate!({ nested: { selected: 5 } })).toMatchObject({ success: false })
      const result = await transform(
        { prompt: [], tools: [{ type: 'function', name: 'scoped', inputSchema: schema }] },
        googleScope
      )
      expect(result.tools).toEqual([])
    })

    it.each(['', '#anchor'])('keeps document-relative references for the non-resource id %s', async (id) => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          value: number,
          selected: { $ref: '#/properties/nested/properties/selected' },
          nested: { $id: id, type: 'object', properties: { value: string, selected: { $ref: '#/properties/value' } } }
        }
      }
      const validator = createMcpInputSchema(schema)
      expect(await validator.validate!({ nested: { selected: 5 } })).toMatchObject({ success: true })
      expect(await validator.validate!({ nested: { selected: 'text' } })).toMatchObject({ success: false })
      await generateText({ model, prompt: 'Answer', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      const nested = requests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters?.properties?.nested
      expect(nested).toMatchObject({ properties: { selected: number } })
      expect(requests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters?.properties?.selected).toEqual(number)
    })

    it.each(['$id', 'id'] as const)('handles a malformed nested %s without aborting the tool list', async (idKey) => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const scopedSchema = {
        type: 'object',
        properties: {
          value: { type: 'number' },
          nested: {
            [idKey]: 'http://[',
            type: 'object',
            properties: { value: { type: 'string' }, selected: { $ref: '#/properties/value' } }
          }
        }
      } as JSONSchema7
      const metadataOnlySchema = {
        type: 'object',
        properties: {
          nested: {
            [idKey]: 'http://[',
            type: 'object',
            properties: { value: { type: 'string' } }
          }
        }
      } as JSONSchema7
      const result = await generateText({
        model,
        prompt: 'Answer',
        tools: {
          scoped: tool({ inputSchema: jsonSchema(scopedSchema) }),
          metadata_only: tool({ inputSchema: jsonSchema(metadataOnlySchema) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['metadata_only'])
      const notification = mockNotificationService.publish.mock.calls[0]?.[0]
      expect(notification?.message).toContain('scoped')
      expect(notification?.message).not.toContain('metadata_only')
    })

    it('treats malformed nested resource ids as boundaries instead of throwing', () => {
      expect(hasSchemaResourceId({ $id: 'http://[::1' })).toBe(true)
      expect(hasSchemaResourceId({ id: 'https://example.com:invalid/schema' })).toBe(true)
      for (const nestedId of [{ $id: 'http://[::1' }, { id: 'https://example.com:invalid/schema' }]) {
        const schema = {
          type: 'object',
          properties: {
            nested: {
              ...nestedId,
              type: 'object',
              properties: { value: string }
            }
          }
        }
        expect(
          resolveLocalPointer(schema, '#/properties/nested/properties/value', { stopAtNestedResource: true })
        ).toBeUndefined()
      }
    })

    it.each(['$id', 'id'] as const)(
      'keeps reference-free Gemini tools whose nested %s is a malformed URI',
      async (idKey) => {
        const { model, requests } = await captureGoogleTools()
        mockNotificationService.publish.mockClear()
        const nestedId = idKey === '$id' ? { $id: 'http://[::1' } : { id: 'http://[::1' }
        const schema = {
          type: 'object',
          properties: {
            nested: {
              ...nestedId,
              type: 'object',
              properties: { value: string }
            }
          }
        } as JSONSchema7
        const result = await generateText({
          model,
          prompt: 'Answer',
          tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) }
        })
        expect(result.text).toBe('ok')
        expect(requests[0].tools?.[0]?.functionDeclarations?.map(({ name }) => name)).toEqual(['lookup'])
        expect(requests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters?.properties?.nested).toEqual({
          type: 'object',
          properties: { value: string }
        })
        expect(mockNotificationService.publish).not.toHaveBeenCalled()
      }
    )

    it('omits only the tool whose malformed nested resource id scopes a local reference', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const brokenSchema: JSONSchema7 = {
        type: 'object',
        properties: {
          value: number,
          nested: {
            $id: 'http://[::1',
            type: 'object',
            properties: { value: string, selected: { $ref: '#/properties/value' } }
          }
        }
      }
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          broken_lookup: tool({ inputSchema: jsonSchema(brokenSchema) }),
          working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: string } }) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools?.[0]?.functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
      const notification = mockNotificationService.publish.mock.calls[0]?.[0]
      expect(notification?.message).toContain('broken_lookup')
      expect(notification?.message).not.toContain('working_lookup')
    })

    it('ignores $id and $ref data inside annotation keywords on recursive Gemini tools', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const schema = {
        type: 'object',
        properties: {
          recursive: { $ref: '#/$defs/Node' },
          payload: {
            type: 'object',
            default: { $id: 'http://[::1', $ref: '#/$defs/Node' },
            examples: [{ nested: { $id: 'http://[::1', $ref: '#/$defs/Node' } }]
          }
        },
        $defs: {
          Node: {
            type: 'object',
            properties: { next: { $ref: '#/$defs/Node' } }
          }
        }
      } as JSONSchema7
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: { recursive_lookup: tool({ inputSchema: jsonSchema(schema) }) }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools?.[0]?.functionDeclarations?.map(({ name }) => name)).toEqual(['recursive_lookup'])
      expect(mockNotificationService.publish).not.toHaveBeenCalled()
    })

    it('still omits a recursive Gemini tool when a malformed $id scopes a $ref in schema positions', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const schema = {
        type: 'object',
        properties: {
          recursive: { $ref: '#/$defs/Node' },
          nested: {
            $id: 'http://[::1',
            type: 'object',
            patternProperties: { '^x-': { $ref: '#/$defs/Node' } }
          }
        },
        $defs: {
          Node: {
            type: 'object',
            properties: { next: { $ref: '#/$defs/Node' } }
          }
        }
      } as JSONSchema7
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          broken_recursive: tool({ inputSchema: jsonSchema(schema) }),
          working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: string } }) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools?.[0]?.functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
      const notification = mockNotificationService.publish.mock.calls[0]?.[0]
      expect(notification?.message).toContain('broken_recursive')
    })

    it.each([false, true])(
      'omits a shared subschema under a malformed scope regardless of branch order (%s)',
      async (malformedFirst) => {
        const { model, requests } = await captureGoogleTools()
        mockNotificationService.publish.mockClear()
        const sharedRef: JSONSchema7 = { $ref: '#/$defs/Node' }
        const cleanBranch = { patternProperties: { '^a-': sharedRef } }
        const malformedBranch = { $id: 'http://[::1', type: 'object', patternProperties: { '^b-': sharedRef } }
        const branches = malformedFirst ? { malformedBranch, cleanBranch } : { cleanBranch, malformedBranch }
        const schema = {
          type: 'object',
          properties: {
            recursive: { $ref: '#/$defs/Node' },
            ...branches
          },
          $defs: {
            Node: {
              type: 'object',
              properties: { next: { $ref: '#/$defs/Node' } }
            }
          }
        } as JSONSchema7
        const result = await generateText({
          model,
          prompt: 'Use a tool',
          tools: {
            broken_shared_scope: tool({ inputSchema: jsonSchema(schema) }),
            working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: string } }) })
          }
        })
        expect(result.text).toBe('ok')
        expect(requests[0].tools?.[0]?.functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
        const notification = mockNotificationService.publish.mock.calls[0]?.[0]
        expect(notification?.message).toContain('broken_shared_scope')
      }
    )

    it('handles deep unevaluatedProperties chains on recursive Gemini tools without overflowing the stack', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const makeDeepChain = (tail: Record<string, unknown>) => {
        let current: Record<string, unknown> = tail
        for (let i = 0; i < 15_000; i++) {
          current = { type: 'object', unevaluatedProperties: current }
        }
        return current
      }
      const validDeepSchema = {
        type: 'object',
        properties: { recursive: { $ref: '#/$defs/Node' } },
        unevaluatedProperties: makeDeepChain({ type: 'string' }),
        $defs: {
          Node: {
            type: 'object',
            properties: { next: { $ref: '#/$defs/Node' } }
          }
        }
      } as JSONSchema7
      const brokenDeepSchema = {
        type: 'object',
        properties: { recursive: { $ref: '#/$defs/Node' } },
        unevaluatedProperties: makeDeepChain({ $id: 'http://[::1', $ref: '#/$defs/Node' }),
        $defs: {
          Node: {
            type: 'object',
            properties: { next: { $ref: '#/$defs/Node' } }
          }
        }
      } as JSONSchema7
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          valid_deep: tool({ inputSchema: jsonSchema(validDeepSchema) }),
          broken_deep: tool({ inputSchema: jsonSchema(brokenDeepSchema) })
        }
      })
      expect(result.text).toBe('ok')
      // Neither 15k-deep chain may throw a stack overflow in the iterative scan before the depth budget omits both.
      expect(requests[0].tools).toBeUndefined()
      const notification = mockNotificationService.publish.mock.calls[0]?.[0]
      expect(notification?.message).toContain('valid_deep')
      expect(notification?.message).toContain('broken_deep')
    })

    it('omits a tool whose recursive property precedes a malformed nested resource id with a local reference', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const brokenSchema: JSONSchema7 = {
        type: 'object',
        properties: {
          recursive: { $ref: '#/$defs/Node' },
          value: number,
          nested: {
            $id: 'http://[::1',
            type: 'object',
            properties: { value: string, selected: { $ref: '#/properties/value' } }
          }
        },
        $defs: {
          Node: {
            type: 'object',
            properties: { next: { $ref: '#/$defs/Node' } }
          }
        }
      }
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          broken_lookup: tool({ inputSchema: jsonSchema(brokenSchema) }),
          working_lookup: tool({ inputSchema: jsonSchema({ type: 'object', properties: { value: string } }) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools?.[0]?.functionDeclarations?.map(({ name }) => name)).toEqual(['working_lookup'])
      const notification = mockNotificationService.publish.mock.calls[0]?.[0]
      expect(notification?.message).toContain('broken_lookup')
      expect(notification?.message).not.toContain('working_lookup')
    })

    it('preserves a pointer into an object before its nullable type array is expanded', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          container: { type: ['object', 'null'], properties: { value: string } },
          selected: { $ref: '#/properties/container/properties/value' }
        }
      }
      await generateText({ model, prompt: 'Use a tool', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parameters?.properties?.selected).toEqual(string)
    })

    it('omits a tool when inheriting a required property exposes an external reference', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { x: string },
        anyOf: [{ type: 'object', required: ['x'], allOf: [{ $ref: 'https://example.test/schema' }] }]
      }
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          incompatible: tool({ inputSchema: jsonSchema(schema) }),
          working: tool({ inputSchema: jsonSchema({ type: 'object', properties: { x: number } }) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working'])
    })

    it('does not advertise the outer type for a pointer scoped to a nested resource', async () => {
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          value: number,
          nested: {
            $id: 'https://example.test/inner',
            type: 'object',
            properties: { value: string, selected: { $ref: '#/properties/value' } }
          }
        }
      }
      const validator = createMcpInputSchema(schema)
      expect(await validator.validate!({ nested: { selected: 'text' } })).toMatchObject({ success: true })
      expect(await validator.validate!({ nested: { selected: 5 } })).toMatchObject({ success: false })
      const result = await transform(
        { prompt: [], tools: [{ type: 'function', name: 'scoped', inputSchema: schema }] },
        googleScope
      )
      expect(result.tools).toEqual([])
    })

    it.each(['$id', 'id'])(
      'does not promote a reference out of its enclosing resource declared by %s',
      async (idKey) => {
        const schema: JSONSchema7 = {
          type: 'object',
          properties: { value: number, selected: { $ref: '#/$defs/inner/properties/selected' } },
          $defs: {
            inner: {
              [idKey]: 'https://example.test/inner',
              type: 'object',
              properties: { value: string, selected: { $ref: '#/properties/value' } }
            }
          }
        }
        const result = await transform(
          { prompt: [], tools: [{ type: 'function', name: 'scoped', inputSchema: schema }] },
          googleScope
        )
        expect(result.tools).toEqual([])
      }
    )

    it('keeps the root resource when resolving a root reference with an id', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        $id: 'https://example.test/root',
        $ref: '#/$defs/Input',
        $defs: { Input: { type: 'object', properties: { x: { $ref: '#/$defs/Text' } } }, Text: string }
      }
      await generateText({ model, prompt: 'Use a tool', tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) } })
      expect(requests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters?.properties).toEqual({ x: string })
    })

    it('rejects a root pointer crossing a nested resource before root normalization', async () => {
      const schema: JSONSchema7 = {
        $ref: '#/$defs/inner/properties/object',
        $defs: {
          inner: {
            $id: 'https://example.test/inner',
            properties: { value: string, object: { type: 'object', properties: { x: { $ref: '#/properties/value' } } } }
          }
        },
        properties: { value: number }
      }
      const result = await transform(
        { prompt: [], tools: [{ type: 'function', name: 'scoped', inputSchema: schema }] },
        googleScope
      )
      expect(result.tools).toEqual([])
    })

    it('checks the second use of a shared definition with different sibling overrides', async () => {
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          first: { $ref: '#/$defs/shared' },
          second: { $ref: '#/$defs/shared', properties: { x: { $ref: 'https://example.test/external' } } }
        },
        $defs: { shared: { type: 'object', properties: { x: string } } }
      }
      const result = await transform(
        { prompt: [], tools: [{ type: 'function', name: 'lookup', inputSchema: schema }] },
        googleScope
      )
      expect(result.tools).toEqual([])
    })

    it.each(['inline', 'root reference', 'definition reference', 'required branch'])(
      'keeps a %s tool whose large numeric enum is removed before Google conversion (#28310)',
      async (location) => {
        const { model, requests } = await captureGoogleTools()
        mockNotificationService.publish.mockClear()
        const choice: JSONSchema7 = { type: 'integer', enum: Array.from({ length: 10_000 }, (_, i) => i) }
        const parameters: JSONSchema7 = { type: 'object', properties: { choice: { type: 'integer' } } }
        let schema: JSONSchema7 = { type: 'object', properties: { choice } }
        if (location === 'root reference') schema = { $ref: '#/$defs/params', $defs: { params: schema } }
        if (location === 'definition reference') {
          schema = { type: 'object', properties: { choice: { $ref: '#/$defs/choice' } }, $defs: { choice } }
        }
        if (location === 'required branch') {
          schema.anyOf = [{ required: ['choice'] }]
          parameters.anyOf = [{ type: 'object', properties: { choice: { type: 'integer' } }, required: ['choice'] }]
        }
        const result = await generateText({
          model,
          prompt: 'Use a tool',
          tools: {
            choices: tool({
              inputSchema: jsonSchema(schema)
            }),
            working: tool({ inputSchema: jsonSchema({ type: 'object', properties: { x: number } }) })
          }
        })
        expect(result.text).toBe('ok')
        expect(requests).toHaveLength(1)
        expect(requests[0].tools[0].functionDeclarations).toEqual([
          {
            name: 'choices',
            description: '',
            parameters
          },
          { name: 'working', description: '', parameters: { type: 'object', properties: { x: number } } }
        ])
        expect(mockNotificationService.publish).not.toHaveBeenCalled()
      }
    )

    it.each([8, 250])('keeps the turn usable with %i shared nested references (#28310)', async (count) => {
      const definitions: Record<string, JSONSchema7> = { N0: string }
      for (let i = 1; i <= 5; i++) {
        definitions[`N${i}`] = { type: 'object', properties: { next: { $ref: `#/$defs/N${i - 1}` } } }
      }
      const schema: JSONSchema7 = {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`field${i}`, { $ref: '#/$defs/N5' }])),
        $defs: definitions
      }
      const original = JSON.stringify(schema)
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const tools = {
        shared: tool({ inputSchema: jsonSchema(schema) }),
        working: tool({ inputSchema: jsonSchema({ type: 'object', properties: { x: number } }) })
      }
      expect((await generateText({ model, prompt: 'Use a tool', tools })).text).toBe('ok')
      expect(await streamText({ model, prompt: 'Use a tool', tools }).text).toBe('ok')
      expect(requests).toHaveLength(2)
      for (const request of requests) {
        expect(request.tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(
          count === 8 ? ['shared', 'working'] : ['working']
        )
      }
      expect(JSON.stringify(schema)).toBe(original)
      if (count === 250) {
        expect(mockNotificationService.publish).toHaveBeenCalledTimes(2)
        expect(mockNotificationService.publish).toHaveBeenCalledWith(
          expect.objectContaining({ message: t('ai.tool_schema.skipped_message', { tools: 'shared' }) }),
          { source: 'assistant' }
        )
      } else {
        expect(mockNotificationService.publish).not.toHaveBeenCalled()
      }
    })

    it('checks the size of a complex const after it moves into the description', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          constant: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: { value: { const: { text: '\u0001'.repeat(30_000) } } }
            })
          }),
          working: tool({ inputSchema: jsonSchema({ type: 'object', properties: { x: number } }) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests).toHaveLength(1)
      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working'])
      expect(mockNotificationService.publish).toHaveBeenCalledWith(
        expect.objectContaining({ message: t('ai.tool_schema.skipped_message', { tools: 'constant' }) }),
        { source: 'assistant' }
      )
    })

    it('omits a shared reference whose expanded metadata exceeds the size budget', async () => {
      const { model, requests } = await captureGoogleTools()
      mockNotificationService.publish.mockClear()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { a: { $ref: '#/$defs/text' }, b: { $ref: '#/$defs/text' }, c: { $ref: '#/$defs/text' } },
        $defs: { text: { type: 'string', description: 'x'.repeat(80_000) } }
      }
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          large: tool({ inputSchema: jsonSchema(schema) }),
          working: tool({ inputSchema: jsonSchema({ type: 'object', properties: { x: number } }) })
        }
      })
      expect(result.text).toBe('ok')
      expect(requests).toHaveLength(1)
      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working'])
      expect(mockNotificationService.publish).toHaveBeenCalledWith(
        expect.objectContaining({ message: t('ai.tool_schema.skipped_message', { tools: 'large' }) }),
        { source: 'assistant' }
      )
    })

    it('omits a shared schema that exceeds the Google expansion budget', async () => {
      const definitions: Record<string, JSONSchema7> = { N0: string }
      for (let i = 1; i <= 10; i++) {
        const child = { $ref: `#/$defs/N${i - 1}` }
        definitions[`N${i}`] = { type: 'object', properties: { left: child, right: child } }
      }
      const schema: JSONSchema7 = { type: 'object', properties: { tree: { $ref: '#/$defs/N10' } }, $defs: definitions }
      const { model, requests } = await captureGoogleTools()
      await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          tree: tool({ inputSchema: jsonSchema(schema) }),
          working: tool({ inputSchema: jsonSchema({ type: 'object', properties: { x: number } }) })
        }
      })
      expect(requests[0].tools[0].functionDeclarations?.map(({ name }) => name)).toEqual(['working'])
    })

    it.each(['required', 'broken_lookup'])(
      'clears an impossible forced tool choice %s when the only tool is omitted',
      async (choice) => {
        const params: LanguageModelV3CallOptions = {
          prompt: [],
          toolChoice: choice === 'required' ? { type: 'required' } : { type: 'tool', toolName: choice },
          tools: [
            {
              type: 'function',
              name: 'broken_lookup',
              inputSchema: {
                type: 'object',
                properties: { value: { $ref: '#/$defs/missing' } }
              }
            }
          ]
        }
        const result = await transform(params, googleScope)
        expect(result.tools).toEqual([])
        expect(result.toolChoice).toEqual({ type: 'auto' })
      }
    )

    it.each([
      '#/$defs/Filter/properties/value',
      '#/properties/container/$defs/value',
      '#/properties/container/properties/value'
    ])('sends a local pointer %s through the real Google converter', async (ref) => {
      const { model, requests } = await captureGoogleTools()
      const original: JSONSchema7 = {
        type: 'object',
        properties: {
          selected: { $ref: ref, description: 'Selected value' },
          container: {
            type: 'object',
            properties: { value: string },
            $defs: { value: string }
          }
        },
        $defs: {
          cherry_ref_0: { type: 'number' },
          Filter: { type: 'object', properties: { value: string } },
          'slash/name': string
        }
      }
      const before = JSON.stringify(original)
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: { lookup: tool({ inputSchema: jsonSchema(original) }) }
      })
      expect(result.text).toBe('ok')
      expect(requests).toHaveLength(1)
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parameters?.properties?.selected).toEqual({
        type: 'string',
        description: 'Selected value'
      })
      expect(JSON.stringify(original)).toBe(before)
      const validator = createMcpInputSchema(original)
      expect(await validator.validate!({ selected: 'value' })).toMatchObject({ success: true })
      expect(await validator.validate!({ selected: 42 })).toMatchObject({ success: false })
    })

    it('promotes a percent-encoded definition name that the Google converter rejects', async () => {
      const { model, requests } = await captureGoogleTools()
      const schema: JSONSchema7 = {
        type: 'object',
        properties: { value: { $ref: '#/$defs/slash%2Fname' } },
        $defs: { 'slash/name': string }
      }
      const before = JSON.stringify(schema)
      const result = await generateText({
        model,
        prompt: 'Answer',
        tools: { lookup: tool({ inputSchema: jsonSchema(schema) }) }
      })
      expect(result.text).toBe('ok')
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parameters?.properties?.value).toEqual(string)
      expect(JSON.stringify(schema)).toBe(before)
    })

    it('sends generated unions with object keywords only on the object branch', async () => {
      const { model, requests } = await captureGoogleTools()
      const fields = { properties: { a: string }, required: ['a'], minProperties: 1 }
      await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          lookup: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: {
                mixed: { ...fields, type: ['object', 'string'] },
                nullable: { ...fields, type: ['object', 'null'] },
                single: { ...fields, type: ['string'] },
                singleEnum: { ...fields, type: ['string'], enum: ['auto'] },
                mode: { ...fields, enum: ['auto', true] }
              }
            })
          }),
          check: tool({ inputSchema: z.object({ value: z.string() }) })
        }
      })

      expect(requests).toHaveLength(1)
      const declarations = requests[0].tools.flatMap(({ functionDeclarations }) => functionDeclarations ?? [])
      expect(declarations.map(({ name }) => name)).toEqual(expect.arrayContaining(['lookup', 'check']))
      const object = { type: 'object', properties: fields.properties, required: fields.required }
      expect(declarations.find(({ name }) => name === 'lookup')?.parameters?.properties).toEqual({
        mixed: { anyOf: [object, string] },
        nullable: { ...object, nullable: true },
        single: string,
        singleEnum: { ...string, enum: ['auto'] },
        mode: {
          anyOf: [
            { ...string, enum: ['auto'] },
            { type: 'boolean', description: 'Allowed values (JSON): [true].' }
          ]
        }
      })
    })

    it('sends self-contained original anyOf branches and preserves MCP validation', async () => {
      const { model, requests } = await captureGoogleTools()
      const original: JSONSchema7 = {
        type: 'object',
        properties: {
          a: string,
          b: number,
          nested: {
            properties: { own: number, inherited: string },
            anyOf: [
              { type: 'string', required: ['unused'] },
              { type: 'object', properties: { own: string }, required: ['own', 'inherited'] },
              { $ref: '#/definitions/needsInherited' }
            ]
          }
        },
        anyOf: [{ required: ['a'] }, { $ref: '#/$defs/needs~1b' }],
        $defs: {
          'needs/b': { required: ['b'] },
          unused: { type: 'object', anyOf: [{ required: ['missing'] }] }
        },
        definitions: { needsInherited: { type: 'object', required: ['inherited'] } }
      }
      const before = JSON.stringify(original)
      const inputSchema = createMcpInputSchema(original)
      await generateText({
        model,
        prompt: 'Use a tool',
        tools: { lookup: tool({ inputSchema }) }
      })

      expect(requests).toHaveLength(1)
      const declaration = requests[0].tools
        .flatMap(({ functionDeclarations }) => functionDeclarations ?? [])
        .find(({ name }) => name === 'lookup')
      expect(declaration?.parameters).toEqual({
        type: 'object',
        properties: {
          a: string,
          b: number,
          nested: {
            properties: { own: number, inherited: string },
            anyOf: [
              string,
              {
                type: 'object',
                properties: { own: string, inherited: string },
                required: ['own', 'inherited']
              },
              { type: 'object', properties: { inherited: string }, required: ['inherited'] }
            ]
          }
        },
        anyOf: [
          { type: 'object', properties: { a: string }, required: ['a'] },
          { type: 'object', properties: { b: number }, required: ['b'] }
        ]
      })
      expect(JSON.stringify(original)).toBe(before)
      const declarationSchema = createMcpInputSchema(declaration!.parameters!)
      expect(await inputSchema.validate!({})).toMatchObject({ success: false })
      expect(await declarationSchema.validate!({})).toMatchObject({ success: false })
      for (const input of [{ a: 'one' }, { b: 2 }, { a: 'one', b: 2 }]) {
        expect(await inputSchema.validate!(input)).toMatchObject({ success: true })
        expect(await declarationSchema.validate!(input)).toMatchObject({ success: true })
      }
    })

    it('sends anyOf branches normalized inside a definition referenced by a property', async () => {
      const { model, requests } = await captureGoogleTools()
      await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          lookup: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: { filter: { $ref: '#/$defs/Filter' } },
              $defs: {
                Filter: { type: 'object', properties: { a: string }, anyOf: [{ required: ['a'] }] }
              }
            })
          })
        }
      })

      expect(requests).toHaveLength(1)
      expect(requests[0].tools[0].functionDeclarations?.[0]).toMatchObject({
        name: 'lookup',
        parameters: {
          properties: {
            filter: {
              type: 'object',
              properties: { a: string },
              anyOf: [{ type: 'object', properties: { a: string }, required: ['a'] }]
            }
          }
        }
      })
    })

    it('silently removes null required from anyOf branches sent to Gemini', async () => {
      const { model, requests } = await captureGoogleTools()
      await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          lookup: tool({
            inputSchema: jsonSchema({
              type: 'object',
              properties: {
                value: { anyOf: [{ type: 'object', required: null as unknown as string[] }, string] }
              }
            })
          })
        }
      })

      expect(requests).toHaveLength(1)
      expect(requests[0].tools[0].functionDeclarations?.[0]).toMatchObject({ name: 'lookup' })
      expect(requests[0].tools[0].functionDeclarations?.[0]?.parameters?.properties?.value).toEqual({
        anyOf: [{ type: 'object' }, string]
      })
    })

    it.each([
      { name: 'Chat Gemini', endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model: GEMINI_MODEL },
      {
        name: 'Vertex MaaS',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        runtimeProviderId: 'google-vertex-maas'
      },
      { name: 'Anthropic', endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES },
      { name: 'Responses', endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES },
      { name: 'Ollama', endpointType: ENDPOINT_TYPE.OLLAMA_CHAT }
    ])('leaves anyOf required fields alone on $name', async (scope) => {
      const anyOf = [{ required: ['a'] }]
      const mode = { enum: ['auto', true], required: ['a'] }
      const params: LanguageModelV3CallOptions = {
        prompt: [],
        tools: [
          {
            type: 'function',
            name: 'lookup',
            inputSchema: {
              type: 'object',
              properties: { mode, nested: { type: 'object', properties: { a: string }, anyOf } }
            }
          }
        ]
      }
      const result = await transform(params, scope)
      const expectedMode =
        scope.name === 'Chat Gemini'
          ? { required: ['a'], anyOf: [{ type: 'string', enum: ['auto'] }, { type: 'boolean' }] }
          : mode
      expect(result.tools?.find(({ type }) => type === 'function')).toMatchObject({
        inputSchema: {
          properties: { mode: expectedMode, nested: { type: 'object', properties: { a: string }, anyOf } }
        }
      })
    })

    it.each<{ name: string; nested: JSONSchema7; detail: string }>([
      {
        name: 'a property declared only on an outer object',
        nested: { type: 'object', properties: { b: string }, anyOf: [{ type: 'object', required: ['a'] }] },
        detail: 'property "a" is not declared'
      },
      {
        name: 'a malformed required list',
        nested: { type: 'object', properties: { b: string }, anyOf: [{ required: ['a', 1] as string[] }] },
        detail: 'expected an array of property names'
      },
      {
        name: 'a non-array required value',
        nested: { type: 'object', properties: { b: string }, anyOf: [{ required: 'a' as unknown as string[] }] },
        detail: 'expected an array of property names'
      },
      {
        name: 'a typeless branch without an object context',
        nested: { properties: { a: string }, anyOf: [{ required: ['a'] }] },
        detail: 'the branch has no object type'
      }
    ])('reports $name before fetch with the tool and branch location', async ({ nested, detail }) => {
      const { model, requests } = await captureGoogleTools()
      const result = await generateText({
        model,
        prompt: 'Use a tool',
        tools: {
          lookup: tool({
            inputSchema: jsonSchema({ type: 'object', properties: { a: string, nested } })
          })
        }
      }).catch((error: unknown) => serializeError(error))

      expect(requests).toHaveLength(0)
      expect(result).toMatchObject({
        name: 'AI_UnsupportedFunctionalityError',
        message: `Tool "lookup" anyOf[0].required: ${detail}`
      })
    })

    it('preserves the Google adapter fallback for an unrelated recursive tool', async () => {
      const { model, requests } = await captureGoogleTools()
      const original: JSONSchema7 = {
        type: 'object',
        properties: { tree: { $ref: '#/$defs/node' } },
        $defs: {
          node: {
            type: 'object',
            properties: { label: string, next: { $ref: '#/$defs/node' } },
            required: ['label']
          }
        }
      }
      await generateText({
        model,
        prompt: 'Use a tool',
        tools: { tree: tool({ inputSchema: jsonSchema(original) }) }
      })

      expect(requests).toHaveLength(1)
      const declarations = requests[0].tools.flatMap(({ functionDeclarations }) => functionDeclarations ?? [])
      expect(declarations.find(({ name }) => name === 'tree')?.parametersJsonSchema).toEqual(original)
    })
  })

  it('strips non-portable regex pattern keywords while keeping portable patterns and properties named pattern (#24524)', async () => {
    const rawMcpSchema: JSONSchema7 = {
      type: 'object',
      properties: {
        fridaEscaped: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$', description: 'Frida script' },
        fridaSurrogate: { type: 'string', pattern: '^[^\uD800-\uDFFF]*$' },
        unicodeEscape: { type: 'string', pattern: '^\\u4e00+$' },
        surrogateHex: { type: 'string', pattern: '^\\x{D800}$' },
        brokenRegex: { type: 'string', pattern: '[unclosed' },
        escapedBackslashThenU: { type: 'string', pattern: '^\\\\u1234$' },
        portable: { type: 'string', pattern: '^[a-zA-Z0-9_-]+$' },
        pattern: { type: 'string', description: 'Glob pattern parameter' }
      },
      $defs: {
        Nested: {
          type: 'array',
          items: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$' }
        }
      }
    }

    const params: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [{ type: 'function', name: 'mcp__frida__load_frida_script', inputSchema: rawMcpSchema }]
    }

    const result = await transform(params)
    const transformed = result.tools?.[0]
    expect(transformed?.type).toBe('function')
    if (transformed?.type !== 'function') throw new Error('Expected function tool')

    expect(transformed.inputSchema).toEqual({
      type: 'object',
      properties: {
        fridaEscaped: { type: 'string', description: 'Frida script' },
        fridaSurrogate: { type: 'string' },
        unicodeEscape: { type: 'string' },
        surrogateHex: { type: 'string' },
        brokenRegex: { type: 'string' },
        escapedBackslashThenU: { type: 'string', pattern: '^\\\\u1234$' },
        portable: { type: 'string', pattern: '^[a-zA-Z0-9_-]+$' },
        pattern: { type: 'string', description: 'Glob pattern parameter' }
      },
      $defs: {
        Nested: {
          type: 'array',
          items: { type: 'string' }
        }
      }
    })
    // Never mutate the caller's cached schema object.
    expect((rawMcpSchema.properties?.fridaEscaped as JSONSchema7 | undefined)?.pattern).toBe('^[^\\uD800-\\uDFFF]*$')

    // Portable schemas (including valid UTF-16 surrogate pairs like emoji) stay untouched by reference.
    const portableSchema: JSONSchema7 = {
      type: 'object',
      properties: {
        emoji: { type: 'string', pattern: '^😀+$' },
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
      }
    }
    expect(stripIncompatibleSchemaPatterns(portableSchema)).toBe(portableSchema)
    expect(isPortableSchemaPattern(123)).toBe(false)
    expect(isPortableSchemaPattern('trailing\\')).toBe(false)
    expect(isPortableSchemaPattern('^\\\\\\uD800$')).toBe(false)
  })

  it('preserves own dependency names while stripping incompatible patterns', () => {
    const schema = JSON.parse('{"dependencies":{"__proto__":["body"],"body":{"type":"string","pattern":"[unclosed"}}}')
    const transformed = stripIncompatibleSchemaPatterns(schema)
    expect(Object.keys(transformed.dependencies)).toEqual(['__proto__', 'body'])
    expect(Object.hasOwn(transformed.dependencies, '__proto__')).toBe(true)
    expect(transformed.dependencies.__proto__).toEqual(['body'])
    expect(transformed.dependencies.body).toEqual({ type: 'string' })
    expect(schema.dependencies.body.pattern).toBe('[unclosed')
  })

  it('strips non-portable regex patterns nested under dependencies schemas', async () => {
    const schema: JSONSchema7 = {
      type: 'object',
      properties: {
        body: { type: 'string' },
        label: { type: 'string' }
      },
      dependencies: {
        body: {
          properties: {
            label: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$', description: 'label' }
          }
        },
        label: ['body']
      }
    }

    const result = await transform({
      prompt: [],
      tools: [{ type: 'function', name: 'lookup', inputSchema: schema }]
    })
    const transformed = result.tools?.[0]
    expect(transformed?.type).toBe('function')
    if (transformed?.type !== 'function') throw new Error('Expected function tool')

    expect(transformed.inputSchema).toEqual({
      type: 'object',
      properties: {
        body: { type: 'string' },
        label: { type: 'string' }
      },
      dependencies: {
        body: {
          properties: {
            label: { type: 'string', description: 'label' }
          }
        },
        label: ['body']
      }
    })
  })

  describe('top-level disallowed object keywords (#31195)', () => {
    const DISALLOWED_TOP_LEVEL_KEYS = ['oneOf', 'anyOf', 'allOf', 'enum', 'const', 'not'] as const

    const qaOneOfSchema: JSONSchema7 = {
      type: 'object',
      oneOf: [
        { type: 'object', properties: { alpha: { type: 'string' } }, required: ['alpha'] },
        { type: 'object', properties: { beta: { type: 'number' } }, required: ['beta'] }
      ]
    }
    const plainSchema: JSONSchema7 = {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text']
    }

    function assertProviderAcceptsRootObjectSchema(name: string, schema: Record<string, unknown>) {
      expect(schema.type, `${name} must have type object`).toBe('object')
      for (const keyword of DISALLOWED_TOP_LEVEL_KEYS) {
        expect(Object.hasOwn(schema, keyword), `${name} must not have top-level ${keyword}`).toBe(false)
      }
    }

    it('flattens QA oneof_tool on OpenAI Chat Completions and completes a 200 round-trip alongside plain_tool', async () => {
      // oxlint-disable-next-line no-restricted-globals -- Isolate snapshot to verify input immutability.
      const original = structuredClone(qaOneOfSchema)
      let sentTools: Array<{ function: { name: string; parameters: Record<string, unknown> } }> = []
      const captureFetch: typeof globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          tools: Array<{ function: { name: string; parameters: Record<string, unknown> } }>
        }
        sentTools = body.tools
        for (const entry of body.tools) {
          const params = entry.function.parameters
          const bad = DISALLOWED_TOP_LEVEL_KEYS.find((keyword) => Object.hasOwn(params, keyword))
          if (params.type !== 'object' || bad) {
            return new Response(
              JSON.stringify({
                error: {
                  message: `Invalid schema for function '${entry.function.name}': schema must have type 'object' and not have 'oneOf'/'anyOf'/'allOf'/'enum'/'const'/'not' at the top level.`,
                  type: 'AI_APICallError',
                  code: 'bad_request'
                }
              }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          }
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-31195',
            object: 'chat.completion',
            created: 1_700_000_000,
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }

      const model = wrapLanguageModel({
        model: createOpenAI({ apiKey: 'test-key', fetch: captureFetch }).chat('gpt-4o'),
        middleware: await getMiddleware({ endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS })
      })

      const result = await generateText({
        model,
        prompt: 'Call tools',
        tools: {
          mcp__qa_oneof_31195__oneof_tool: tool({ inputSchema: createMcpInputSchema(qaOneOfSchema) }),
          mcp__qa_oneof_31195__plain_tool: tool({ inputSchema: createMcpInputSchema(plainSchema) })
        }
      })

      expect(result.text).toBe('ok')
      const byName = Object.fromEntries(sentTools.map((entry) => [entry.function.name, entry.function.parameters]))
      assertProviderAcceptsRootObjectSchema('oneof_tool', byName.mcp__qa_oneof_31195__oneof_tool)
      expect(byName.mcp__qa_oneof_31195__oneof_tool.properties).toEqual({
        alpha: { type: 'string' },
        beta: { type: 'number' }
      })
      expect(byName.mcp__qa_oneof_31195__oneof_tool.required).toBeUndefined()
      expect(byName.mcp__qa_oneof_31195__oneof_tool.description).toEqual(expect.stringContaining('(alpha) OR (beta)'))
      expect(byName.mcp__qa_oneof_31195__plain_tool).toEqual(plainSchema)
      expect(qaOneOfSchema).toEqual(original)
    })

    it('flattens QA oneof_tool on OpenAI Responses and Anthropic Messages wire payloads', async () => {
      let responsesBody: { tools: Array<{ name: string; parameters: Record<string, unknown> }> } | undefined
      const responsesModel = wrapLanguageModel({
        model: createOpenAI({
          apiKey: 'test-key',
          fetch: async (_input, init) => {
            responsesBody = JSON.parse(String(init?.body))
            return new Response(
              JSON.stringify({
                id: 'resp_31195',
                object: 'response',
                created_at: 1_700_000_000,
                status: 'completed',
                model: 'gpt-4o',
                output: [
                  {
                    type: 'message',
                    id: 'msg_1',
                    status: 'completed',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'done', annotations: [] }]
                  }
                ],
                usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
        }).responses('gpt-4o'),
        middleware: await getMiddleware({ endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES })
      })
      const responsesResult = await generateText({
        model: responsesModel,
        prompt: 'Call tools',
        tools: {
          mcp__qa_oneof_31195__oneof_tool: tool({ inputSchema: createMcpInputSchema(qaOneOfSchema) }),
          mcp__qa_oneof_31195__plain_tool: tool({ inputSchema: createMcpInputSchema(plainSchema) })
        }
      })
      expect(responsesResult.text).toBe('done')
      const respByName = Object.fromEntries(responsesBody!.tools.map((entry) => [entry.name, entry.parameters]))
      assertProviderAcceptsRootObjectSchema('responses oneof_tool', respByName.mcp__qa_oneof_31195__oneof_tool)
      expect(respByName.mcp__qa_oneof_31195__oneof_tool.properties).toEqual({
        alpha: { type: 'string' },
        beta: { type: 'number' }
      })
      expect(respByName.mcp__qa_oneof_31195__plain_tool).toEqual(plainSchema)

      let anthropicBody: { tools: Array<{ name: string; input_schema: Record<string, unknown> }> } | undefined
      const anthropicModel = wrapLanguageModel({
        model: createAnthropic({
          apiKey: 'test-key',
          fetch: async (_input, init) => {
            anthropicBody = JSON.parse(String(init?.body))
            return new Response(
              JSON.stringify({
                id: 'msg_31195',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-5',
                content: [{ type: 'text', text: 'done' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 2 }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
        })('claude-sonnet-4-5'),
        middleware: await getMiddleware({ endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES })
      })
      const anthropicResult = await generateText({
        model: anthropicModel,
        prompt: 'Call tools',
        tools: {
          mcp__qa_oneof_31195__oneof_tool: tool({ inputSchema: createMcpInputSchema(qaOneOfSchema) }),
          mcp__qa_oneof_31195__plain_tool: tool({ inputSchema: createMcpInputSchema(plainSchema) })
        }
      })
      expect(anthropicResult.text).toBe('done')
      const anthByName = Object.fromEntries(anthropicBody!.tools.map((entry) => [entry.name, entry.input_schema]))
      assertProviderAcceptsRootObjectSchema('anthropic oneof_tool', anthByName.mcp__qa_oneof_31195__oneof_tool)
      expect(anthByName.mcp__qa_oneof_31195__oneof_tool.properties).toEqual({
        alpha: { type: 'string' },
        beta: { type: 'number' }
      })
      expect(anthByName.mcp__qa_oneof_31195__plain_tool).toEqual(plainSchema)
    })

    it.each([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.ANTHROPIC_MESSAGES])(
      'handles anyOf, allOf, enum, const, not, and root $ref combinators on %s',
      async (endpointType) => {
        const cases: Array<{ name: string; schema: JSONSchema7; check: (out: JSONSchema7) => void }> = [
          {
            name: 'anyof_shared_required',
            schema: {
              type: 'object',
              anyOf: [
                {
                  type: 'object',
                  properties: { id: { type: 'string' }, alpha: { type: 'string' } },
                  required: ['id', 'alpha']
                },
                {
                  type: 'object',
                  properties: { id: { type: 'string' }, beta: { type: 'number' } },
                  required: ['id', 'beta']
                }
              ]
            },
            check: (out) => {
              expect(out.properties).toEqual({
                id: { type: 'string' },
                alpha: { type: 'string' },
                beta: { type: 'number' }
              })
              expect(out.required).toEqual(['id'])
            }
          },
          {
            name: 'allof_union_required',
            schema: {
              type: 'object',
              required: ['rootField'],
              properties: { rootField: { type: 'string' } },
              allOf: [
                { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
                { type: 'object', properties: { b: { type: 'number' } }, required: ['b'] }
              ]
            },
            check: (out) => {
              expect(out.properties).toEqual({
                rootField: { type: 'string' },
                a: { type: 'string' },
                b: { type: 'number' }
              })
              expect(out.required).toEqual(['rootField', 'a', 'b'])
            }
          },
          {
            name: 'root_enum_objects',
            schema: {
              type: 'object',
              enum: [
                { mode: 'fast', tags: ['a'] },
                { mode: 'slow', count: 2 }
              ]
            },
            check: (out) => {
              expect(out.properties).toEqual({
                mode: { type: 'string', enum: ['fast', 'slow'] },
                tags: { type: 'array', items: {} },
                count: { type: 'integer' }
              })
              expect(out.description).toContain('Allowed input values (JSON):')
            }
          },
          {
            name: 'root_const_object',
            schema: {
              type: 'object',
              const: { mode: 'exact', enabled: true }
            },
            check: (out) => {
              expect(out.properties).toEqual({
                mode: { type: 'string', enum: ['exact'] },
                enabled: { type: 'boolean' }
              })
              expect(out.description).toContain('Required input value (JSON):')
            }
          },
          {
            name: 'root_not',
            schema: {
              type: 'object',
              properties: { name: { type: 'string' } },
              not: { required: ['forbidden'] }
            },
            check: (out) => {
              expect(out.properties).toEqual({ name: { type: 'string' } })
              expect(out.description).toContain('Disallowed input schema constraint (JSON):')
            }
          },
          {
            name: 'root_ref_combinator',
            schema: {
              $ref: '#/$defs/Payload',
              $defs: {
                Payload: {
                  type: 'object',
                  oneOf: [
                    { type: 'object', properties: { alpha: { type: 'string' } }, required: ['alpha'] },
                    { type: 'object', properties: { beta: { type: 'number' } }, required: ['beta'] }
                  ]
                }
              }
            },
            check: (out) => {
              expect(out.properties).toEqual({
                alpha: { type: 'string' },
                beta: { type: 'number' }
              })
              expect(out.required).toBeUndefined()
            }
          },
          {
            name: 'discriminated_oneof_without_root_type',
            schema: {
              oneOf: [
                { type: 'object', properties: { mode: { const: 'fast' } }, required: ['mode'] },
                {
                  type: 'object',
                  properties: { mode: { const: 'deep' }, limit: { type: 'integer' } },
                  required: ['mode']
                }
              ]
            },
            check: (out) => {
              expect(out.properties).toEqual({
                mode: { anyOf: [{ const: 'fast' }, { const: 'deep' }] },
                limit: { type: 'integer' }
              })
              expect(out.required).toEqual(['mode'])
            }
          }
        ]

        const result = await transform(
          {
            prompt: [],
            tools: cases.map((item) => ({ type: 'function' as const, name: item.name, inputSchema: item.schema }))
          },
          { endpointType }
        )
        for (const item of cases) {
          const transformed = result.tools?.find(
            (toolEntry) => toolEntry.type === 'function' && toolEntry.name === item.name
          )
          if (transformed?.type !== 'function') throw new Error(`Missing transformed tool ${item.name}`)
          assertProviderAcceptsRootObjectSchema(item.name, transformed.inputSchema as Record<string, unknown>)
          item.check(transformed.inputSchema)
        }

        // Idempotent second pass keeps the already-flattened schema without cloning.
        const secondPass = await transform(result, { endpointType })
        expect(secondPass).toBe(result)
      }
    )

    it('preserves nested combinators and properties named after disallowed keywords', async () => {
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          oneOf: { type: 'string' },
          anyOf: { type: 'string' },
          allOf: { type: 'string' },
          enum: { type: 'string' },
          const: { type: 'string' },
          not: { type: 'string' },
          filter: {
            type: 'object',
            oneOf: [
              { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
              { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] }
            ]
          }
        }
      }
      const result = await transform(
        { prompt: [], tools: [{ type: 'function', name: 'nested_ok', inputSchema: schema }] },
        { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
      )
      const transformed = result.tools?.[0]
      if (transformed?.type !== 'function') throw new Error('Expected function tool')
      expect(transformed.inputSchema).toBe(schema)
    })

    it('drops root additionalProperties: false unless all object branches disallow additional properties', () => {
      const relaxed = stripTopLevelObjectKeywords({
        type: 'object',
        additionalProperties: false,
        oneOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'number' } }, additionalProperties: false, required: ['b'] }
        ]
      })
      expect(relaxed.additionalProperties).toBeUndefined()

      const closed = stripTopLevelObjectKeywords({
        type: 'object',
        additionalProperties: false,
        oneOf: [
          { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false, required: ['a'] },
          { type: 'object', properties: { b: { type: 'number' } }, additionalProperties: false, required: ['b'] }
        ]
      })
      expect(closed.additionalProperties).toBe(false)
    })

    it('collapses unrepresentable scalar roots to empty object without blocking sibling tools', async () => {
      const onUnrepresentable = vi.fn()
      const scalarUnionSchema: JSONSchema7 = {
        oneOf: [{ type: 'string' }, { type: 'number' }],
        description: 'scalar only'
      }
      expect(stripTopLevelObjectKeywords(scalarUnionSchema, { onUnrepresentable })).toEqual({
        type: 'object',
        properties: {},
        description: 'scalar only'
      })
      expect(onUnrepresentable).toHaveBeenCalledTimes(1)

      mockMainLoggerService.warn.mockClear()
      const result = await transform(
        {
          prompt: [],
          tools: [
            {
              type: 'function',
              name: 'scalar_union',
              inputSchema: scalarUnionSchema
            },
            { type: 'function', name: 'scalar_enum', inputSchema: { type: 'object', enum: ['a', 'b'] } },
            { type: 'function', name: 'scalar_const', inputSchema: { type: 'object', const: 'only' } },
            { type: 'function', name: 'plain_tool', inputSchema: plainSchema }
          ]
        },
        { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
      )
      const byName = Object.fromEntries(
        (result.tools ?? [])
          .filter((entry) => entry.type === 'function')
          .map((entry) => [entry.name, entry.inputSchema])
      )
      expect(byName.scalar_union).toEqual({ type: 'object', properties: {}, description: 'scalar only' })
      expect(byName.scalar_enum).toEqual({ type: 'object', properties: {} })
      expect(byName.scalar_const).toEqual({ type: 'object', properties: {} })
      expect(byName.plain_tool).toBe(plainSchema)
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Collapsed unrepresentable top-level tool schema constraints to empty object schema',
        {
          providerId: 'openai-compatible',
          toolNames: ['scalar_union', 'scalar_enum', 'scalar_const']
        }
      )
    })
  })
})
