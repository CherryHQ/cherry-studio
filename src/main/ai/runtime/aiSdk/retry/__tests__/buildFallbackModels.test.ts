import type { LanguageModelV3, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel, makeProvider } from '../../../../__tests__/fixtures'
import {
  DASHSCOPE_NATIVE_IMAGE_MIME_TYPES,
  GEMINI_NATIVE_IMAGE_MIME_TYPES,
  resolveNativeFileSupport,
  STANDARD_NATIVE_IMAGE_MIME_TYPES
} from '../../params/nativeFileSupport'
import type { RetryPolicy } from '../retryPolicy'

const getByProviderId = vi.fn()
const getByKey = vi.fn()
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getByProviderId: (...a: unknown[]) => getByProviderId(...a) }
}))
vi.mock('@main/data/services/ModelService', () => ({
  modelService: { getByKey: (...a: unknown[]) => getByKey(...a) }
}))

const resolveLanguageModel = vi.fn()
vi.mock('@cherrystudio/ai-core', () => ({
  resolveLanguageModel: (...a: unknown[]) => resolveLanguageModel(...a)
}))

const buildAgentParams = vi.fn()
vi.mock('../../params/buildAgentParams', () => ({
  buildAgentParams: (...a: unknown[]) => buildAgentParams(...a)
}))

const { modelRouterRegistry } = await import('@main/ai/routing')
const { buildFallbackModels } = await import('../buildFallbackModels')

const usagePlugin = { name: 'usage' }
const createUsagePlugin = vi.fn().mockReturnValue(usagePlugin)

const VISION = MODEL_CAPABILITY.IMAGE_RECOGNITION
const AUDIO = MODEL_CAPABILITY.AUDIO_RECOGNITION
const VIDEO = MODEL_CAPABILITY.VIDEO_RECOGNITION
const NO_NATIVE_SUPPORT = { image: false, pdf: false, audio: false, video: false } as const
const ALL_NATIVE_SUPPORT = { image: true, pdf: true, audio: true, video: true } as const

function policy(fallbackModelIds: readonly string[], enabled = true): RetryPolicy {
  return {
    enabled,
    maxAttempts: 2,
    backoffEnabled: false,
    fallbackModelIds: fallbackModelIds as RetryPolicy['fallbackModelIds']
  }
}

/** buildAgentParams stub: returns the fallback model's own plugins + params. */
function stubBuildAgentParams(modelId: string, endpointType?: string) {
  const plugins = [{ name: `mw-${modelId}` }]
  const repairToolCall = vi.fn()
  const credentialReceipt = { attribution: 'matched' as const, id: 'fallback-key', masked: 'sk-f****back' }
  buildAgentParams.mockResolvedValue({
    endpointType,
    sdkConfig: { providerId: 'anthropic', providerSettings: {}, modelId },
    credentialReceipt,
    plugins,
    options: { temperature: 0.2, maxOutputTokens: 128, repairToolCall },
    nativeFileSupport: ALL_NATIVE_SUPPORT
  })
  return { plugins, repairToolCall, credentialReceipt }
}

const baseArgs = {
  request: { messages: [] } as never,
  assistant: undefined,
  signal: undefined,
  primaryHasTools: false,
  requiredNativeFileSupport: NO_NATIVE_SUPPORT,
  extraFeatures: [],
  retryPolicy: policy([]),
  createUsagePlugin
}

describe('buildFallbackModels', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    modelRouterRegistry.clearForTest()
    modelRouterRegistry.register({
      modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
      agentConversationId: (sessionId: string) => sessionId,
      route: async () => {
        throw new Error('unused')
      }
    })
    getByProviderId.mockReturnValue(makeProvider({ id: 'anthropic' }))
    resolveLanguageModel.mockImplementation(async (_pid, _settings, modelId) => ({ modelId, _resolved: true }))
  })

  it('skips an Astra video fallback because retry retains the primary tools', async () => {
    getByProviderId.mockReturnValue(makeProvider({ id: 'openai' }))
    getByKey.mockReturnValue(makeModel({ apiModelId: 'gpt-6.3-astra', capabilities: [VIDEO] }))
    stubBuildAgentParams('gpt-6.3-astra')
    const built = await buildAgentParams()
    buildAgentParams.mockResolvedValue({
      ...built,
      endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
      sdkConfig: { ...built.sdkConfig, providerId: 'openai' }
    })
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'google::gemini',
      requiredNativeFileSupport: { ...NO_NATIVE_SUPPORT, video: true },
      retryPolicy: policy(['openai::gpt-6.3-astra'])
    })
    expect(await resolve()).toBeNull()
    expect(resolveLanguageModel).not.toHaveBeenCalled()
  })

  it('returns [] when retry is disabled', () => {
    expect(
      buildFallbackModels({
        ...baseArgs,
        primaryUniqueModelId: 'openai::gpt-4',
        retryPolicy: policy(['anthropic::claude'], false)
      })
    ).toEqual([])
  })

  it.each([
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, undefined, true],
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'tool_choice', false],
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'tools', false],
    [ENDPOINT_TYPE.OPENAI_RESPONSES, undefined, false]
  ] as const)('checks auto tool choice repair for fallback %s with custom %s', async (endpointType, name, expected) => {
    getByKey.mockReturnValue(
      makeModel({
        apiModelId: 'local',
        customParameters: name ? [{ name, type: 'string', value: name === 'tools' ? '[]' : 'auto' }] : []
      })
    )
    stubBuildAgentParams('local', endpointType)
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::local'])
    })
    expect((await resolve())?.repairUnsupportedAutoToolChoice).toBe(expected)
  })

  it('resolves a fallback with its model, plugins and repair function', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::claude', providerId: 'anthropic', apiModelId: 'claude-x' }))
    const { repairToolCall, credentialReceipt } = stubBuildAgentParams('claude-x')

    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::claude'])
    })
    const fallback = await resolve()

    expect(createUsagePlugin).toHaveBeenCalledWith({
      provider: expect.objectContaining({ id: 'anthropic' }),
      model: expect.objectContaining({ id: 'anthropic::claude' }),
      sdkModelId: 'claude-x',
      credentialReceipt
    })

    const buildOptions = buildAgentParams.mock.calls[0][0]
    expect(buildOptions.getRepairUsagePlugins()).toEqual([usagePlugin])
    expect(fallback).toMatchObject({ providerId: 'anthropic', modelId: 'claude-x' })
    expect(fallback?.model).toMatchObject({ modelId: 'claude-x' })
    expect(fallback?.repairToolCall).toBe(repairToolCall)
  })

  const userPrompt = { role: 'user', content: [{ type: 'text', text: 'Hi' }] } satisfies LanguageModelV3Prompt[number]
  const primaryPrompt: LanguageModelV3Prompt = [{ role: 'system', content: 'Primary prompt' }, userPrompt]
  const fallbackPrompt: LanguageModelV3Prompt = [{ role: 'system', content: 'Fallback prompt' }, userPrompt]

  it.each([
    { name: 'replaces the leading system message', prompt: primaryPrompt, expected: fallbackPrompt },
    { name: 'prepends a missing system message', prompt: [userPrompt], expected: fallbackPrompt },
    {
      name: 'keeps the prompt with explicit instructions',
      prompt: primaryPrompt,
      instructions: 'Explicit',
      expected: primaryPrompt
    },
    {
      name: 'keeps the prompt with empty instructions',
      prompt: primaryPrompt,
      instructions: '',
      expected: primaryPrompt
    }
  ])('$name for a GPT-6.2 developer-message fallback', async ({ prompt, instructions, expected }) => {
    getByProviderId.mockReturnValue(makeProvider({ id: 'openai' }))
    getByKey.mockReturnValue(makeModel({ id: 'openai::gpt-6-2-sol', providerId: 'openai', apiModelId: 'gpt-6.2-sol' }))
    buildAgentParams.mockResolvedValueOnce({
      endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
      system: 'Fallback prompt',
      sdkConfig: { providerId: 'openai', providerOptionsKey: 'openai', providerSettings: {}, modelId: 'gpt-6.2-sol' },
      plugins: [],
      options: { providerOptions: { openai: { systemMessageMode: 'developer' } } },
      nativeFileSupport: NO_NATIVE_SUPPORT
    })
    const resolved = {
      specificationVersion: 'v3',
      provider: 'openai.responses',
      modelId: 'gpt-6.2-sol',
      supportedUrls: {},
      doGenerate: vi.fn<LanguageModelV3['doGenerate']>(),
      doStream: vi.fn<LanguageModelV3['doStream']>()
    } satisfies LanguageModelV3
    resolveLanguageModel.mockResolvedValueOnce(resolved)
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['openai::gpt-6-2-sol'])
    })
    const fallback = await resolve()

    await fallback?.model.doGenerate({
      prompt,
      providerOptions: { openai: instructions === undefined ? {} : { instructions } }
    })

    expect(resolved.doGenerate.mock.calls[0]?.[0].prompt).toEqual(expected)
    expect(fallback?.model).not.toBe(resolved)
  })

  it.each([
    {
      providerId: 'openai',
      modelId: 'gpt-6-astra',
      endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
      providerOptions: { openai: { instructions: 'Fallback prompt', systemMessageMode: 'remove' } }
    },
    {
      providerId: 'anthropic',
      modelId: 'claude',
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      providerOptions: {}
    }
  ])(
    'keeps the resolved $providerId fallback model instance',
    async ({ providerId, modelId, endpointType, providerOptions }) => {
      const id = `${providerId}::${modelId}` as const
      getByProviderId.mockReturnValue(makeProvider({ id: providerId }))
      getByKey.mockReturnValue(makeModel({ id, providerId, apiModelId: modelId }))
      buildAgentParams.mockResolvedValueOnce({
        endpointType,
        system: 'Fallback prompt',
        sdkConfig: { providerId, providerOptionsKey: providerId, providerSettings: {}, modelId },
        plugins: [],
        options: { providerOptions },
        nativeFileSupport: NO_NATIVE_SUPPORT
      })
      const resolved = { modelId }
      resolveLanguageModel.mockResolvedValueOnce(resolved)
      const [resolve] = buildFallbackModels({
        ...baseArgs,
        primaryUniqueModelId: 'openai::gpt-4',
        retryPolicy: policy([id])
      })

      expect((await resolve())?.model).toBe(resolved)
    }
  )

  it('skips the active model (by stored UniqueModelId) — no resolver created, even when apiModelId differs', () => {
    expect(
      buildFallbackModels({
        ...baseArgs,
        primaryUniqueModelId: 'openai::gpt-4',
        retryPolicy: policy(['openai::gpt-4'])
      })
    ).toEqual([])
  })

  it('resolves to null for a non-vision fallback when the request has image input', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::text-only', providerId: 'anthropic', capabilities: [] }))

    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      requiredNativeFileSupport: { ...NO_NATIVE_SUPPORT, image: true },
      retryPolicy: policy(['anthropic::text-only'])
    })

    expect(await resolve()).toBeNull()
    expect(buildAgentParams).not.toHaveBeenCalled()
  })

  it('keeps a vision fallback when the request has image input', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::vision', providerId: 'anthropic', capabilities: [VISION] }))
    stubBuildAgentParams('vision-x')

    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      requiredNativeFileSupport: { ...NO_NATIVE_SUPPORT, image: true },
      retryPolicy: policy(['anthropic::vision'])
    })

    expect(await resolve()).not.toBeNull()
  })

  it('resolves to null for a non-function-calling fallback when the request has active tools', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::no-fc', providerId: 'anthropic', capabilities: [] }))

    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      primaryHasTools: true,
      retryPolicy: policy(['anthropic::no-fc'])
    })

    expect(await resolve()).toBeNull()
    expect(buildAgentParams).not.toHaveBeenCalled()
  })

  it('resolves to null when the configured provider or model was deleted', async () => {
    getByProviderId.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Provider', 'gone')
    })

    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['gone::deleted'])
    })

    expect(await resolve()).toBeNull()
  })

  it('skips a saved Decisions fallback and resolves the next chat candidate', async () => {
    const legacy = 'openrouter::typesafe/jev-1.13'
    const router = 'openrouter::typesafe/jev-router'
    getByProviderId.mockReturnValue(makeProvider({ id: 'openrouter' }))
    getByKey
      .mockReturnValueOnce(
        makeModel({
          id: legacy,
          providerId: 'openrouter',
          apiModelId: 'typesafe/jev-1.13',
          supportsChat: false,
          isEnabled: false
        })
      )
      .mockReturnValueOnce(makeModel({ id: router, providerId: 'openrouter', apiModelId: 'typesafe/jev-router' }))
    stubBuildAgentParams('typesafe/jev-router')
    const [first, next] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy([legacy, router])
    })
    expect(await first()).toBeNull()
    expect(buildAgentParams).not.toHaveBeenCalled()
    expect(await next()).not.toBeNull()
  })

  it('gates a fallback on its provider being enabled', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::claude', providerId: 'anthropic', apiModelId: 'claude-x' }))
    getByProviderId.mockReturnValue(makeProvider({ id: 'anthropic', isEnabled: false }))

    const [resolveDisabled] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::claude'])
    })

    expect(await resolveDisabled()).toBeNull()
    expect(buildAgentParams).not.toHaveBeenCalled()

    getByProviderId.mockReturnValue(makeProvider({ id: 'anthropic', isEnabled: true }))
    stubBuildAgentParams('claude-x')
    const [resolveEnabled] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::claude'])
    })

    expect(await resolveEnabled()).not.toBeNull()
  })

  it.each([
    ['audio', AUDIO],
    ['video', VIDEO]
  ] as const)('gates %s fallbacks before building them', async (type, capability) => {
    getByKey.mockReturnValue(makeModel({ id: `anthropic::${type}`, providerId: 'anthropic', capabilities: [] }))
    const [resolveUnsupported] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      requiredNativeFileSupport: { ...NO_NATIVE_SUPPORT, [type]: true },
      retryPolicy: policy([`anthropic::${type}`])
    })
    expect(await resolveUnsupported()).toBeNull()

    getByKey.mockReturnValue(
      makeModel({ id: `anthropic::${type}`, providerId: 'anthropic', capabilities: [capability] })
    )
    stubBuildAgentParams(`${type}-model`)
    const [resolveSupported] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      requiredNativeFileSupport: { ...NO_NATIVE_SUPPORT, [type]: true },
      retryPolicy: policy([`anthropic::${type}`])
    })
    expect(await resolveSupported()).not.toBeNull()
  })

  it.each([
    ['openai-chat', 'audio/ogg', 512, false],
    ['openai-chat', 'audio/wav', 512, true],
    ['openai-responses', 'audio/ogg', 512, true],
    ['openai-responses', 'audio/x-flac', 512, false],
    ['openai-responses', 'audio/aac', 512, false],
    ['openai-responses', 'audio/wav', 50 * 1024 * 1024 + 1, false]
  ] as const)('checks %s support for replayed %s', async (audioInputPolicy, mediaType, encodedBytes, supported) => {
    getByKey.mockReturnValue(makeModel({ capabilities: [AUDIO] }))
    stubBuildAgentParams('gpt-audio')
    buildAgentParams.mockResolvedValue({
      ...(await buildAgentParams()),
      nativeFileSupport: { ...ALL_NATIVE_SUPPORT, audioInputPolicy }
    })
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'google::gemini',
      requiredNativeFileSupport: {
        ...NO_NATIVE_SUPPORT,
        audio: true,
        audioInputs: [{ mediaType, encodedBytes, role: 'user' }]
      },
      retryPolicy: policy(['openai::gpt-audio'])
    })
    expect((await resolve()) !== null).toBe(supported)
  })

  it.each(['openai-chat', 'openai-responses'] as const)(
    'skips %s fallback when assistant audio is replayed alongside user audio',
    async (audioInputPolicy) => {
      getByKey.mockReturnValue(makeModel({ capabilities: [AUDIO] }))
      stubBuildAgentParams('gpt-audio')
      buildAgentParams.mockResolvedValue({
        ...(await buildAgentParams()),
        nativeFileSupport: { ...ALL_NATIVE_SUPPORT, audioInputPolicy }
      })
      const [resolve] = buildFallbackModels({
        ...baseArgs,
        primaryUniqueModelId: 'google::gemini',
        requiredNativeFileSupport: {
          ...NO_NATIVE_SUPPORT,
          audio: true,
          audioInputs: [
            { mediaType: 'audio/wav', encodedBytes: 512, role: 'user' },
            { mediaType: 'audio/wav', encodedBytes: 512, role: 'assistant' }
          ]
        },
        retryPolicy: policy(['openai::gpt-audio'])
      })
      expect(await resolve()).toBeNull()
      expect(resolveLanguageModel).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['openrouter', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'assistant', 'audio/wav', false],
    ['openai-compatible', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'assistant', 'audio/wav', false],
    ['openai-compatible', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'user', 'audio/ogg', false],
    ['openai-compatible', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'user', 'audio/wav', true],
    ['openrouter', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'user', 'audio/wav', true],
    ['google', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'assistant', 'audio/wav', true],
    ['google-vertex', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'assistant', 'audio/wav', true]
  ] as const)('checks %s %s replay of %s %s', async (id, endpointType, role, mediaType, supported) => {
    const provider = makeProvider({ id })
    const model = makeModel({ capabilities: [AUDIO] })
    getByProviderId.mockReturnValue(provider)
    getByKey.mockReturnValue(model)
    const nativeFileSupport = resolveNativeFileSupport(provider, model, {
      aiSdkProviderId: id,
      runtimeProviderId: id,
      endpointType
    })
    stubBuildAgentParams('audio')
    buildAgentParams.mockResolvedValue({
      ...(await buildAgentParams()),
      nativeFileSupport
    })
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'google::primary',
      requiredNativeFileSupport: {
        ...NO_NATIVE_SUPPORT,
        audio: true,
        audioInputs: [
          { mediaType: 'audio/wav', encodedBytes: 512, role: 'user' },
          { mediaType, encodedBytes: 512, role }
        ]
      },
      retryPolicy: policy([id + '::audio'])
    })
    expect((await resolve()) !== null).toBe(supported)
  })

  it('gates native PDF support after resolving fallback provider parameters', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::pdf', providerId: 'anthropic' }))
    stubBuildAgentParams('pdf-model')
    buildAgentParams.mockResolvedValueOnce({
      sdkConfig: { providerId: 'anthropic', providerSettings: {}, modelId: 'pdf-model' },
      plugins: [],
      options: {},
      nativeFileSupport: NO_NATIVE_SUPPORT
    })
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      requiredNativeFileSupport: { ...NO_NATIVE_SUPPORT, pdf: true },
      retryPolicy: policy(['anthropic::pdf'])
    })

    expect(await resolve()).toBeNull()
    expect(resolveLanguageModel).not.toHaveBeenCalled()
  })

  it('rejects unexpected and abort errors instead of hiding them', async () => {
    const unexpected = new Error('database unavailable')
    getByProviderId.mockImplementationOnce(() => {
      throw unexpected
    })
    const [resolveUnexpected] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::fallback'])
    })
    await expect(resolveUnexpected()).rejects.toBe(unexpected)

    const abort = new DOMException('aborted', 'AbortError')
    getByProviderId.mockImplementationOnce(() => {
      throw abort
    })
    const [resolveAbort] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::fallback'])
    })
    await expect(resolveAbort()).rejects.toBe(abort)
  })

  it('skips Cherry Cloud Auto, which has no model of its own to call', () => {
    expect(
      buildFallbackModels({
        ...baseArgs,
        primaryUniqueModelId: 'openai::gpt-4',
        retryPolicy: policy([CHERRY_CLOUD_AUTO_MODEL_ID])
      })
    ).toEqual([])
  })

  it('drops invalid, active, and duplicate fallback ids deterministically', () => {
    const resolvers = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['invalid', 'openai::gpt-4', 'anthropic::claude', 'anthropic::claude'])
    })

    expect(resolvers).toHaveLength(1)
  })

  it('skips fallbacks whose native image MIME set excludes formats preserved for the primary', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::claude', providerId: 'anthropic', capabilities: [VISION] }))
    buildAgentParams.mockResolvedValueOnce({
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      sdkConfig: { providerId: 'anthropic', providerSettings: {}, modelId: 'claude-sonnet' },
      plugins: [],
      options: {},
      nativeFileSupport: {
        image: true,
        imageMimeTypes: STANDARD_NATIVE_IMAGE_MIME_TYPES,
        pdf: true,
        audio: false,
        video: false
      }
    })

    const [resolveClaudeForHeic] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'google::gemini-2.5-pro',
      requiredNativeFileSupport: {
        image: true,
        imageMimeTypes: new Set(['image/heic']),
        pdf: false,
        audio: false,
        video: false
      },
      retryPolicy: policy(['anthropic::claude'])
    })
    expect(await resolveClaudeForHeic()).toBeNull()
    expect(resolveLanguageModel).not.toHaveBeenCalled()

    buildAgentParams.mockResolvedValueOnce({
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      sdkConfig: { providerId: 'anthropic', providerSettings: {}, modelId: 'claude-sonnet' },
      plugins: [],
      options: {},
      nativeFileSupport: {
        image: true,
        imageMimeTypes: STANDARD_NATIVE_IMAGE_MIME_TYPES,
        pdf: true,
        audio: false,
        video: false
      }
    })
    const [resolveClaudeForBmp] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'dashscope::qwen3-vl-plus',
      requiredNativeFileSupport: {
        image: true,
        imageMimeTypes: new Set(['image/bmp']),
        pdf: false,
        audio: false,
        video: false
      },
      retryPolicy: policy(['anthropic::claude'])
    })
    expect(await resolveClaudeForBmp()).toBeNull()

    getByProviderId.mockReturnValue(makeProvider({ id: 'dashscope' }))
    getByKey.mockReturnValue(
      makeModel({ id: 'dashscope::qwen-vl-max', providerId: 'dashscope', capabilities: [VISION] })
    )
    buildAgentParams.mockResolvedValueOnce({
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      sdkConfig: { providerId: 'dashscope', providerSettings: {}, modelId: 'qwen-vl-max' },
      plugins: [],
      options: {},
      nativeFileSupport: {
        image: true,
        imageMimeTypes: DASHSCOPE_NATIVE_IMAGE_MIME_TYPES,
        pdf: false,
        audio: false,
        video: false
      }
    })
    const [resolveDashScopeForBmp] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'dashscope::qwen3-vl-plus',
      requiredNativeFileSupport: {
        image: true,
        imageMimeTypes: new Set(['image/bmp']),
        pdf: false,
        audio: false,
        video: false
      },
      retryPolicy: policy(['dashscope::qwen-vl-max'])
    })
    expect(await resolveDashScopeForBmp()).not.toBeNull()

    getByProviderId.mockReturnValue(makeProvider({ id: 'google' }))
    getByKey.mockReturnValue(
      makeModel({ id: 'google::gemini-2.5-flash', providerId: 'google', capabilities: [VISION] })
    )
    buildAgentParams.mockResolvedValueOnce({
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      sdkConfig: { providerId: 'google', providerSettings: {}, modelId: 'gemini-2.5-flash' },
      plugins: [],
      options: {},
      nativeFileSupport: {
        image: true,
        imageMimeTypes: GEMINI_NATIVE_IMAGE_MIME_TYPES,
        pdf: true,
        audio: true,
        video: true
      }
    })
    const [resolveGeminiForHeic] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'google::gemini-2.5-pro',
      requiredNativeFileSupport: {
        image: true,
        imageMimeTypes: new Set(['image/heic']),
        pdf: false,
        audio: false,
        video: false
      },
      retryPolicy: policy(['google::gemini-2.5-flash'])
    })
    expect(await resolveGeminiForHeic()).not.toBeNull()

    getByProviderId.mockReturnValue(makeProvider({ id: 'dashscope' }))
    getByKey.mockReturnValue(
      makeModel({ id: 'dashscope::qwen3-vl-plus', providerId: 'dashscope', capabilities: [VISION] })
    )
    buildAgentParams.mockResolvedValueOnce({
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      sdkConfig: { providerId: 'dashscope', providerSettings: {}, modelId: 'qwen3-vl-plus' },
      plugins: [],
      options: {},
      nativeFileSupport: {
        image: true,
        imageMimeTypes: DASHSCOPE_NATIVE_IMAGE_MIME_TYPES,
        pdf: false,
        audio: false,
        video: false
      }
    })
    const [resolveDashScopeForHeic] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'google::gemini-2.5-pro',
      requiredNativeFileSupport: {
        image: true,
        imageMimeTypes: new Set(['image/heic']),
        pdf: false,
        audio: false,
        video: false
      },
      retryPolicy: policy(['dashscope::qwen3-vl-plus'])
    })
    expect(await resolveDashScopeForHeic()).not.toBeNull()
  })
})
