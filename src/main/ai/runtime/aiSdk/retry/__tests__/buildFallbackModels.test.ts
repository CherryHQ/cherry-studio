import type { LanguageModelV3, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel, makeProvider } from '../../../../__tests__/fixtures'
import type { RetryPolicy } from '../retryPolicy'

function keyProvider(overrides: Parameters<typeof makeProvider>[0]) {
  return makeProvider({ apiKeys: [{ id: 'fallback-key', isEnabled: true }], ...overrides })
}

const getByProviderId = vi.fn()
const getApiKeys = vi.fn()
const getByKey = vi.fn()
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: (...a: unknown[]) => getByProviderId(...a),
    getApiKeys: (...a: unknown[]) => getApiKeys(...a)
  }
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
    getApiKeys.mockReturnValue([{ id: 'fallback-key', key: 'fixture-original', isEnabled: true }])
    getByProviderId.mockReturnValue(keyProvider({ id: 'anthropic' }))
    resolveLanguageModel.mockImplementation(async (_pid, _settings, modelId) => ({ modelId, _resolved: true }))
  })

  it('skips an Astra video fallback because retry retains the primary tools', async () => {
    getByProviderId.mockReturnValue(keyProvider({ id: 'openai' }))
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

  it.each(['disabled', 'replaced', 'removed'])(
    'invalidates a %s configured key even if the ID or masked value is reused',
    async (change) => {
      getByKey.mockReturnValue(makeModel({ id: 'anthropic::claude', providerId: 'anthropic' }))
      stubBuildAgentParams('claude')
      const entry = { id: 'fallback-key', key: 'demo-original-tail', isEnabled: true }
      getApiKeys.mockImplementation(() => [{ ...entry }])
      const [resolve] = buildFallbackModels({
        ...baseArgs,
        primaryUniqueModelId: 'openai::gpt-4',
        retryPolicy: policy(['anthropic::claude'])
      })
      const fallback = await resolve()
      expect(fallback?.isCredentialCurrent?.()).toBe(true)
      if (change === 'disabled') entry.isEnabled = false
      if (change === 'replaced') entry.key = 'demo-replaced-tail'
      if (change === 'removed') getApiKeys.mockReturnValue([])
      expect(fallback?.isCredentialCurrent?.()).toBe(false)
      expect(JSON.stringify(fallback)).not.toContain('demo-original-tail')
    }
  )

  it('rejects a configured key replaced during asynchronous parameter resolution', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::claude', providerId: 'anthropic' }))
    stubBuildAgentParams('claude')
    const built = await buildAgentParams()
    buildAgentParams.mockImplementationOnce(async () => {
      getApiKeys.mockReturnValue([{ id: 'fallback-key', key: 'fixture-replaced', isEnabled: true }])
      return built
    })
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::claude'])
    })
    await expect(resolve()).resolves.toBeNull()
    expect(resolveLanguageModel).not.toHaveBeenCalled()
    expect(createUsagePlugin).not.toHaveBeenCalled()
  })

  it('does not require a stored API key for a provider-authenticated fallback', async () => {
    getByProviderId.mockReturnValue(makeProvider({ id: 'anthropic', apiKeys: [] }))
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::claude', providerId: 'anthropic' }))
    stubBuildAgentParams('claude')
    buildAgentParams.mockResolvedValueOnce({
      ...(await buildAgentParams()),
      credentialReceipt: { attribution: 'auth', method: 'oauth' }
    })
    const [resolve] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::claude'])
    })
    expect((await resolve())?.model).toMatchObject({ modelId: 'claude' })
    expect(getApiKeys).not.toHaveBeenCalled()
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
    getByProviderId.mockReturnValue(keyProvider({ id: 'openai' }))
    getByKey.mockReturnValue(makeModel({ id: 'openai::gpt-6-2-sol', providerId: 'openai', apiModelId: 'gpt-6.2-sol' }))
    buildAgentParams.mockResolvedValueOnce({
      credentialReceipt: { attribution: 'unknown' },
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
      getByProviderId.mockReturnValue(keyProvider({ id: providerId }))
      getByKey.mockReturnValue(makeModel({ id, providerId, apiModelId: modelId }))
      buildAgentParams.mockResolvedValueOnce({
        credentialReceipt: { attribution: 'unknown' },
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
    getByProviderId.mockReturnValue(keyProvider({ id: 'openrouter' }))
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
    getByProviderId.mockReturnValue(keyProvider({ id: 'anthropic', isEnabled: false }))

    const [resolveDisabled] = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['anthropic::claude'])
    })

    expect(await resolveDisabled()).toBeNull()
    expect(buildAgentParams).not.toHaveBeenCalled()

    getByProviderId.mockReturnValue(keyProvider({ id: 'anthropic', isEnabled: true }))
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

  it('gates native PDF support after resolving fallback provider parameters', async () => {
    getByKey.mockReturnValue(makeModel({ id: 'anthropic::pdf', providerId: 'anthropic' }))
    stubBuildAgentParams('pdf-model')
    buildAgentParams.mockResolvedValueOnce({
      credentialReceipt: { attribution: 'unknown' },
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

  it('drops invalid, active, and duplicate fallback ids deterministically', () => {
    const resolvers = buildFallbackModels({
      ...baseArgs,
      primaryUniqueModelId: 'openai::gpt-4',
      retryPolicy: policy(['invalid', 'openai::gpt-4', 'anthropic::claude', 'anthropic::claude'])
    })

    expect(resolvers).toHaveLength(1)
  })
})
