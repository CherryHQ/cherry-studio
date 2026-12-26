import { resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { tool, type UIMessageChunk } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { AiService } from '@main/ai/AiService'
import { pipeStreamLoop } from '@main/ai/streamManager/pipeStreamLoop'
import { getTerminalModelError } from '@main/ai/utils/retryError'
import { serializeError } from '@main/ai/utils/serializeError'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'

const DEFAULT_CONFLICT_MESSAGE =
  "On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings."
const NONE_UNSUPPORTED_MESSAGE = "Unsupported value: 'reasoning_effort' does not support 'none' with this model"

function hasFunctionTools(body: Record<string, unknown>): boolean {
  return Array.isArray(body.tools) && body.tools.some((entry) => (entry as { type?: unknown })?.type === 'function')
}

function hasStreamIncludeUsage(body: Record<string, unknown>): boolean {
  const options = body.stream_options
  return (
    typeof options === 'object' && options !== null && (options as { include_usage?: unknown }).include_usage === true
  )
}

describe('normal chat tool-reasoning conflict recovery end-to-end (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  let responder: ((body: Record<string, unknown>, attempt: number) => Response | undefined) | undefined
  let attemptCount = 0
  const ai = setupAiPipeline({
    wireTap: (body) => {
      attemptCount += 1
      return responder?.(body, attemptCount)
    }
  })

  beforeEach(() => {
    responder = undefined
    attemptCount = 0
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()

    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )
  })

  afterEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
    vi.restoreAllMocks()
  })

  function seedCustomProviderAndModel(options: { providerId: string; modelId: string; endpoint: EndpointType | null }) {
    const { providerId, modelId, endpoint } = options
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: providerId,
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: ai.baseUrl,
            adapterFamily: 'openai'
          }
        },
        defaultChatEndpoint: endpoint
      })
      .run()

    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        name: modelId,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: endpoint ? [endpoint] : []
      })
      .run()
  }

  async function runNormalChatStream(options: {
    uniqueModelId: `${string}::${string}`
    reasoningEffort?: 'high'
    maxRetries?: number
  }) {
    const signal = new AbortController().signal
    const service = new AiService()
    const source = await service.streamText({
      uniqueModelId: options.uniqueModelId,
      trigger: 'submit-message',
      conversation: { id: 'conv-30367', topicId: 'topic-30367' },
      messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Check files' }] }],
      callOverrides: {
        tools: {
          fs_read: tool({
            description: 'Read file',
            inputSchema: z.object({ path: z.string() })
          })
        }
      },
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      requestOptions: {
        signal,
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {})
      }
    })
    if (source.kind !== 'chunks') throw new Error('Expected chunks stream source')
    const chunks: UIMessageChunk[] = []
    const result = await pipeStreamLoop(source.stream, signal, {
      onChunk(chunk) {
        chunks.push(chunk)
      }
    })
    const text = chunks
      .filter((chunk): chunk is Extract<UIMessageChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
      .map((chunk) => chunk.delta)
      .join('')
    return { text, chunks, streamErrorText: result.streamErrorText, threw: result.threw }
  }

  it.each([
    {
      label: 'explicit OPENAI_CHAT_COMPLETIONS',
      providerId: 'custom-explicit',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    },
    { label: 'implicit defaultChatEndpoint=null', providerId: 'custom-implicit', endpoint: null }
  ])('recovers default reasoning chat turn with tools ($label)', async ({ providerId, endpoint }) => {
    seedCustomProviderAndModel({ providerId, modelId: 'gpt-6.3-astra', endpoint })
    responder = (body) => {
      if (hasFunctionTools(body) && body.reasoning_effort !== 'none') {
        return Response.json({ error: { message: DEFAULT_CONFLICT_MESSAGE } }, { status: 400 })
      }
      return undefined
    }
    ai.on({ model: 'gpt-6.3-astra' }, { content: 'Recovered default chat' })

    const run = await runNormalChatStream({ uniqueModelId: `${providerId}::gpt-6.3-astra` })

    expect(run.text).toBe('Recovered default chat')
    expect(ai.wireRequests.map((req) => [req.path, req.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests[0].body).not.toHaveProperty('reasoning_effort')
    expect(ai.wireRequests[1].body.reasoning_effort).toBe('none')
    expect(hasFunctionTools(ai.wireRequests[1].body)).toBe(true)
  })

  it('recovers explicit high reasoning on structured param=reasoning_effort conflict in two requests', async () => {
    seedCustomProviderAndModel({
      providerId: 'custom-high',
      modelId: 'gpt-6.3-astra',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    responder = (body) => {
      if (hasFunctionTools(body) && body.reasoning_effort !== 'none') {
        return Response.json(
          {
            error: {
              message: DEFAULT_CONFLICT_MESSAGE,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return undefined
    }
    ai.on({ model: 'gpt-6.3-astra' }, { content: 'Recovered high chat' })

    const run = await runNormalChatStream({
      uniqueModelId: 'custom-high::gpt-6.3-astra',
      reasoningEffort: 'high'
    })

    expect(run.text).toBe('Recovered high chat')
    expect(ai.wireRequests.map((req) => [req.path, req.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests.map((req) => req.body.reasoning_effort)).toEqual(['high', 'none'])
  })

  it('chains stream_options.include_usage removal after reasoning_effort none repair', async () => {
    seedCustomProviderAndModel({
      providerId: 'custom-chained',
      modelId: 'gpt-6.3-astra',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    responder = (body) => {
      if (hasFunctionTools(body) && body.reasoning_effort !== 'none') {
        return Response.json(
          {
            error: {
              message: DEFAULT_CONFLICT_MESSAGE,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      if (hasStreamIncludeUsage(body)) {
        return Response.json(
          { error: { message: "Unknown parameter: 'stream_options.include_usage'" } },
          { status: 400 }
        )
      }
      return undefined
    }
    ai.on({ model: 'gpt-6.3-astra' }, { content: 'Recovered chained stream_options' })

    const run = await runNormalChatStream({
      uniqueModelId: 'custom-chained::gpt-6.3-astra',
      reasoningEffort: 'high'
    })

    expect(run.text).toBe('Recovered chained stream_options')
    expect(ai.wireRequests.map((req) => [req.path, req.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests[0].body.reasoning_effort).toBe('high')
    expect(ai.wireRequests[0].body.stream_options).toEqual({ include_usage: true })
    expect(ai.wireRequests[1].body.reasoning_effort).toBe('none')
    expect(ai.wireRequests[1].body.stream_options).toEqual({ include_usage: true })
    expect(ai.wireRequests[2].body.reasoning_effort).toBe('none')
    expect(ai.wireRequests[2].body).not.toHaveProperty('stream_options')
  })

  it('restores original conflict 400 when upstream also rejects injected none', async () => {
    seedCustomProviderAndModel({
      providerId: 'custom-strict',
      modelId: 'gpt-6.3-astra',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    responder = (body) => {
      if (hasFunctionTools(body) && body.reasoning_effort !== 'none') {
        return Response.json(
          {
            error: {
              message: DEFAULT_CONFLICT_MESSAGE,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      if (body.reasoning_effort === 'none') {
        return Response.json({ error: { message: NONE_UNSUPPORTED_MESSAGE } }, { status: 400 })
      }
      return undefined
    }
    ai.on({ model: 'gpt-6.3-astra' }, { content: 'Should not succeed' })

    const run = await runNormalChatStream({
      uniqueModelId: 'custom-strict::gpt-6.3-astra',
      reasoningEffort: 'high'
    })

    expect(ai.wireRequests.map((req) => [req.path, req.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 400]
    ])
    expect(ai.wireRequests.map((req) => req.body.reasoning_effort)).toEqual(['high', 'none'])
    expect(run.threw).toBeDefined()
    const terminal = getTerminalModelError(run.threw?.error)
    const serialized = serializeError(terminal)
    expect(serialized.statusCode).toBe(400)
    expect(serialized.message).toBe(DEFAULT_CONFLICT_MESSAGE)
    expect(serialized.message).not.toContain(NONE_UNSUPPORTED_MESSAGE)
  })

  it('restores original conflict 400 when upstream returns HTTP 422 SDK envelope with details[].loc', async () => {
    seedCustomProviderAndModel({
      providerId: 'custom-strict-details',
      modelId: 'gpt-6.3-astra',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    responder = (body) => {
      if (hasFunctionTools(body) && body.reasoning_effort !== 'none') {
        return Response.json(
          {
            error: {
              message: DEFAULT_CONFLICT_MESSAGE,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      if (body.reasoning_effort === 'none') {
        return Response.json(
          {
            error: {
              message: 'Validation failed',
              details: [{ loc: ['body', 'reasoning_effort'], input: 'none' }]
            }
          },
          { status: 422 }
        )
      }
      return undefined
    }
    ai.on({ model: 'gpt-6.3-astra' }, { content: 'Should not succeed' })

    const run = await runNormalChatStream({
      uniqueModelId: 'custom-strict-details::gpt-6.3-astra',
      reasoningEffort: 'high'
    })

    expect(ai.wireRequests.map((req) => [req.path, req.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 422]
    ])
    expect(ai.wireRequests.map((req) => req.body.reasoning_effort)).toEqual(['high', 'none'])
    expect(run.threw).toBeDefined()
    const terminal = getTerminalModelError(run.threw?.error)
    const serialized = serializeError(terminal)
    expect(serialized.statusCode).toBe(400)
    expect(serialized.message).toBe(DEFAULT_CONFLICT_MESSAGE)
    expect(serialized.message).not.toContain('Validation failed')
  })

  it('recovers high reasoning via fallback stripping when maxRetries is 0', async () => {
    seedCustomProviderAndModel({
      providerId: 'custom-no-outer-retry',
      modelId: 'gpt-6.3-astra',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    responder = (body) => {
      if (hasFunctionTools(body) && 'reasoning_effort' in body) {
        return Response.json(
          {
            error: {
              message: DEFAULT_CONFLICT_MESSAGE,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return undefined
    }
    ai.on({ model: 'gpt-6.3-astra' }, { content: 'Recovered via inner fallback' })

    const run = await runNormalChatStream({
      uniqueModelId: 'custom-no-outer-retry::gpt-6.3-astra',
      reasoningEffort: 'high',
      maxRetries: 0
    })

    expect(run.text).toBe('Recovered via inner fallback')
    expect(ai.wireRequests.map((req) => [req.path, req.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests[0].body.reasoning_effort).toBe('high')
    expect(ai.wireRequests[1].body).not.toHaveProperty('reasoning_effort')
  })

  it('recovers high reasoning via fallback stripping after stream_options exhausts chat.retry.max_attempts=1', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.max_attempts', 1)
    seedCustomProviderAndModel({
      providerId: 'custom-budget-exhausted',
      modelId: 'gpt-6.3-astra',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    responder = (body) => {
      if (hasStreamIncludeUsage(body)) {
        return Response.json(
          { error: { message: "Unknown parameter: 'stream_options.include_usage'" } },
          { status: 400 }
        )
      }
      if (hasFunctionTools(body) && 'reasoning_effort' in body) {
        return Response.json(
          {
            error: {
              message: DEFAULT_CONFLICT_MESSAGE,
              type: 'invalid_request_error',
              param: 'reasoning_effort',
              code: 'invalid_parameter'
            }
          },
          { status: 400 }
        )
      }
      return undefined
    }
    ai.on({ model: 'gpt-6.3-astra' }, { content: 'Recovered after budget exhaustion' })

    const run = await runNormalChatStream({
      uniqueModelId: 'custom-budget-exhausted::gpt-6.3-astra',
      reasoningEffort: 'high'
    })

    expect(run.text).toBe('Recovered after budget exhaustion')
    expect(run.threw).toBeUndefined()
    expect(ai.wireRequests.map((req) => [req.path, req.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests[0].body.reasoning_effort).toBe('high')
    expect(ai.wireRequests[0].body.stream_options).toEqual({ include_usage: true })
    expect(ai.wireRequests[1].body.reasoning_effort).toBe('high')
    expect(ai.wireRequests[1].body).not.toHaveProperty('stream_options')
    expect(ai.wireRequests[2].body).not.toHaveProperty('reasoning_effort')
    expect(ai.wireRequests[2].body).not.toHaveProperty('stream_options')
    expect(hasFunctionTools(ai.wireRequests[2].body)).toBe(true)
  })
})
