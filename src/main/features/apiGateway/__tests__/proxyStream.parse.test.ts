import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { CHERRY_CLOUD_MODEL_GROUP, CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { createUniqueModelId } from '@shared/data/types/model'

/**
 * Pins the gateway model-id contract: `model` is `providerId:apiModelId`, split on
 * the FIRST `:` (v1 used `::`).
 */

const {
  mockStreamText,
  mockGetProvider,
  mockListModels,
  mockIsInternalRequest,
  mockGetAgentSessionId,
  mockExtractStreamOptions,
  mockExtractProviderOptions,
  captured
} = vi.hoisted(() => ({
  mockStreamText: vi.fn(),
  mockGetProvider: vi.fn(),
  mockListModels: vi.fn(),
  mockIsInternalRequest: vi.fn<(headers: Headers) => boolean>(),
  mockGetAgentSessionId: vi.fn<(headers: Headers) => string | undefined>(),
  mockExtractStreamOptions: vi.fn(),
  mockExtractProviderOptions: vi.fn(),
  captured: {
    opts: undefined as
      | {
          uniqueModelId?: string
          contextOwner?: 'cherry' | 'caller'
          reasoningEffort?: string
          serviceTier?: string
          fastMode?: boolean
        }
      | undefined
  }
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'AiService') return { streamText: mockStreamText }
      if (name === 'ApiGatewayService') {
        return {
          getAgentSessionId: mockGetAgentSessionId,
          resolveAgentSessionUsage: vi.fn(),
          isInternalRequest: mockIsInternalRequest,
          getCredentialScope: () => undefined
        }
      }
      return undefined
    })
  }
}))
vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: mockGetProvider }
}))
vi.mock('@data/services/ModelService', () => ({
  modelService: { list: mockListModels }
}))
vi.mock('@logger', () => ({
  loggerService: { withContext: vi.fn(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })) }
}))
vi.mock('../adapters', () => ({
  MessageConverterFactory: {
    create: () => ({
      toUIMessages: () => [],
      toAiSdkTools: () => undefined,
      extractStreamOptions: mockExtractStreamOptions,
      extractProviderOptions: mockExtractProviderOptions
    })
  },
  StreamAdapterFactory: {
    createAdapter: () => ({
      getMessageId: () => 'test-response',
      transformChunk: () => [],
      transformChunkWithOpening: () => ({ opening: [], events: [] }),
      finalizeEvents: () => [],
      buildNonStreamingResponse: () => ({ ok: true })
    }),
    getFormatter: () => ({ formatEvent: () => '', formatDone: () => '' })
  }
}))

import { processMessage } from '../proxyStream'
import { grokBuildRoutes } from '../routes/grokBuild'

beforeEach(() => {
  BaseService.resetInstances()
  vi.clearAllMocks()
  captured.opts = undefined
  mockGetProvider.mockImplementation(() => {
    throw new Error('Provider not found')
  })
  mockListModels.mockReturnValue([])
  mockIsInternalRequest.mockReturnValue(false)
  mockGetAgentSessionId.mockReturnValue(undefined)
  mockExtractStreamOptions.mockReturnValue({})
  mockExtractProviderOptions.mockReturnValue(undefined)
  mockStreamText.mockImplementation(async (opts) => {
    captured.opts = opts
    return {
      kind: 'chunks' as const,
      stream: new ReadableStream({
        start(controller) {
          controller.close()
        }
      })
    }
  })
})

function mockAvailableModel(providerId: string, internalModelId: string, apiModelId = internalModelId, group?: string) {
  mockGetProvider.mockReturnValue({ id: providerId, name: providerId, isEnabled: true })
  const model = {
    id: createUniqueModelId(providerId, internalModelId),
    providerId,
    apiModelId,
    group,
    capabilities: []
  }
  mockListModels.mockReturnValue([model])
}

/** Resolve a valid (non-streaming) request after capturing the streamText args. */
async function resolveValid(model: string): Promise<string | undefined> {
  await processMessage({
    params: { model, messages: [] },
    inputFormat: 'openai',
    outputFormat: 'openai'
  })
  return captured.opts?.uniqueModelId
}

describe('processMessage model-id parsing', () => {
  it('rejects a missing model field', async () => {
    await expect(
      processMessage({ params: { messages: [] } as any, inputFormat: 'openai', outputFormat: 'openai' })
    ).rejects.toThrow(/missing a "model"/)
    expect(mockStreamText).not.toHaveBeenCalled()
  })

  it('rejects a non-string model field', async () => {
    await expect(
      processMessage({ params: { model: 123, messages: [] } as any, inputFormat: 'openai', outputFormat: 'openai' })
    ).rejects.toThrow(/missing a "model"/)
  })

  it('rejects a leading-colon model (empty providerId)', async () => {
    await expect(
      processMessage({
        params: { model: ':gpt-4', messages: [] } as any,
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
    ).rejects.toThrow(/Invalid model format/)
    expect(mockStreamText).not.toHaveBeenCalled()
  })

  it('rejects a trailing-colon model (empty modelId)', async () => {
    await expect(
      processMessage({
        params: { model: 'openai:', messages: [] } as any,
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
    ).rejects.toThrow(/Invalid model format/)
  })

  it('rejects a model with no separator', async () => {
    await expect(
      processMessage({ params: { model: 'gpt-4', messages: [] } as any, inputFormat: 'openai', outputFormat: 'openai' })
    ).rejects.toThrow(/Invalid model format/)
  })

  // Addressing mistakes are client errors. gemini-cli's internal utility calls
  // (chat compression / classification) hardcode bare `gemini-*-flash-lite` names
  // that can never carry the gateway prefix — they must surface as 400s, not 500s.
  it('marks an unprefixed model rejection as a 400', async () => {
    await expect(
      processMessage({
        modelString: 'gemini-3.1-flash-lite',
        params: { contents: [] } as any,
        inputFormat: 'gemini',
        outputFormat: 'gemini'
      })
    ).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Invalid model format/) })
    expect(mockStreamText).not.toHaveBeenCalled()
  })

  it('rejects the managed CherryAI default model', async () => {
    await expect(
      processMessage({
        params: { model: 'cherryai:qwen', messages: [] } as any,
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
    ).rejects.toThrow(/not available through the API gateway/)
    expect(mockStreamText).not.toHaveBeenCalled()
  })

  it('splits on the first colon for a simple provider:model', async () => {
    mockAvailableModel('openai', 'gpt-4')
    expect(await resolveValid('openai:gpt-4')).toBe(createUniqueModelId('openai', 'gpt-4'))
  })

  it('marks non-streaming requests as caller-owned', async () => {
    mockAvailableModel('openai', 'gpt-4')
    await resolveValid('openai:gpt-4')
    expect(captured.opts?.contextOwner).toBe('caller')
  })

  it.each([
    ['session_title', 'none'],
    ['lookup', undefined]
  ])('applies the Grok title default by requested tool (%s) on a non-DeepSeek provider', async (name, effort) => {
    mockAvailableModel('openai', 'gpt-4')
    const response = grokBuildRoutes.handle(
      new Request('http://localhost/agents/grok-build/session-summary/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'openai:gpt-4',
          messages: [{ role: 'user', content: 'Give this session a title' }],
          tool_choice: { type: 'function', function: { name } }
        })
      })
    )
    await vi.waitFor(() => expect(captured.opts).toBeDefined())
    expect(captured.opts?.reasoningEffort).toBe(effort)
    expect((await response).status).toBe(200)
  })

  it('keeps later colons in the model id (split on FIRST colon only)', async () => {
    mockAvailableModel('openrouter', 'anthropic/claude:beta')
    expect(await resolveValid('openrouter:anthropic/claude:beta')).toBe(
      createUniqueModelId('openrouter', 'anthropic/claude:beta')
    )
  })

  it('uses the explicit modelString override (Gemini path) when the body carries no model', async () => {
    mockAvailableModel('deepseek', 'agent/deepseek-v4-flash')
    await processMessage({
      // Gemini bodies have no `model`; the route passes it in from the URL path.
      params: { contents: [] },
      modelString: 'deepseek:agent/deepseek-v4-flash',
      inputFormat: 'gemini',
      outputFormat: 'gemini'
    })
    expect(captured.opts?.uniqueModelId).toBe(createUniqueModelId('deepseek', 'agent/deepseek-v4-flash'))
  })

  it('resolves an external apiModelId to the internal model id', async () => {
    mockAvailableModel('sophnet', 'deepseek-v3', 'DeepSeek-v3')

    expect(await resolveValid('sophnet:DeepSeek-v3')).toBe(createUniqueModelId('sophnet', 'deepseek-v3'))
  })

  it('routes Cherry Cloud messages for an internal request and attributes Agent session usage', async () => {
    mockAvailableModel(CHERRY_CLOUD_PROVIDER_ID, 'deepseek-free', 'deepseek-free', CHERRY_CLOUD_MODEL_GROUP)
    mockIsInternalRequest.mockReturnValue(true)
    mockGetAgentSessionId.mockReturnValue('session-1')
    const response = await processMessage({
      params: {
        model: `${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hello' }]
      },
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })

    expect(captured.opts?.uniqueModelId).toBe(createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, 'deepseek-free'))
    expect(captured.opts).toMatchObject({ tokenUsageSource: 'agent' })

    await expect(response.json()).resolves.toEqual({ ok: true })
  })

  it('rejects an address that does not match an enabled gateway model', async () => {
    await expect(
      processMessage({
        params: { model: 'corp:west:gpt-4', messages: [] } as any,
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
    ).rejects.toThrow(/not available through the API gateway/)
    expect(mockStreamText).not.toHaveBeenCalled()
  })
})

describe('internal requests without an Agent session', () => {
  it('serves a Cherry Cloud model without Agent usage attribution', async () => {
    mockAvailableModel(CHERRY_CLOUD_PROVIDER_ID, 'translation-model', 'translation-model', CHERRY_CLOUD_MODEL_GROUP)
    mockIsInternalRequest.mockReturnValue(true)
    const response = await processMessage({
      params: {
        model: `${CHERRY_CLOUD_PROVIDER_ID}:translation-model`,
        messages: [{ role: 'user', content: 'translate' }]
      },
      inputFormat: 'openai',
      outputFormat: 'openai',
      requestHeaders: new Headers()
    })
    expect(captured.opts?.uniqueModelId).toBe(createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, 'translation-model'))
    expect(captured.opts).not.toHaveProperty('tokenUsageSource', 'agent')
    await expect(response.json()).resolves.toEqual({ ok: true })
  })
})

describe('internal Agent request selections', () => {
  it.each([true, false])('accepts Cherry selections only with internal authentication: %s', async (trusted) => {
    mockAvailableModel('p', 'm')
    mockIsInternalRequest.mockReturnValue(trusted)
    const response = await processMessage({
      params: { model: 'p:m', messages: [] },
      inputFormat: 'openai',
      outputFormat: 'openai',
      requestHeaders: new Headers({
        'x-cherry-reasoning-effort': 'high',
        'x-cherry-service-tier': 'flex',
        'x-cherry-fast-mode': 'true'
      })
    })
    expect(captured.opts?.reasoningEffort).toBe(trusted ? 'high' : undefined)
    expect(captured.opts?.serviceTier).toBe(trusted ? 'flex' : undefined)
    expect(captured.opts?.fastMode).toBe(trusted)
    expect(response.status).toBe(200)
  })
})
