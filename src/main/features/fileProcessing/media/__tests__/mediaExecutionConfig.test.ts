import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  APPLE_ASR_MODEL_ID,
  FUNASR_MODEL_ID,
  QWEN3_ASR_MODEL_ID,
  VoiceModelSupport,
  WINDOWS_ASR_MODEL_ID
} from '@shared/ai/localVoice'

import { MEDIA_PIPELINE_VERSION } from '../types'

const state = vi.hoisted(() => ({
  preferences: new Map<string, unknown>(),
  resolveProcessor: vi.fn(),
  resolveSdkConfig: vi.fn(),
  resolveEffectiveEndpoint: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name !== 'PreferenceService') throw new Error(`Unexpected service: ${name}`)
      return { get: (key: string) => state.preferences.get(key) }
    }
  }
}))

vi.mock('@data/services/ModelService', () => ({ modelService: { getByKey: vi.fn() } }))
vi.mock('@data/services/ProviderService', () => ({ providerService: { getByProviderId: vi.fn() } }))
vi.mock('@main/features/fileProcessing/config/resolveProcessorConfig', () => ({
  resolveProcessorConfigByFeature: state.resolveProcessor
}))
vi.mock('@main/ai/provider/sdkConfig', () => ({ resolveSdkConfig: state.resolveSdkConfig }))
vi.mock('@main/ai/provider/endpoint', () => ({ resolveEffectiveEndpoint: state.resolveEffectiveEndpoint }))

import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { appleTranscriptionDefinition } from '@main/ai/voice/localAdapters/apple'
import { funAsrTranscriptionDefinition } from '@main/ai/voice/localAdapters/funasr'
import { qwen3AsrTranscriptionDefinition } from '@main/ai/voice/localAdapters/qwen3Asr'
import { windowsTranscriptionDefinition } from '@main/ai/voice/localAdapters/windows'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import {
  hashMediaExecutionConfig,
  resolveMediaExecutionConfig,
  type MediaExecutionConfig
} from '../mediaExecutionConfig'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')
const originalSystemVersion = Object.getOwnPropertyDescriptor(process, 'getSystemVersion')

beforeEach(() => {
  state.preferences.clear()
  state.preferences.set('feature.file_processing.default_video_vision_model', null)
  state.preferences.set('feature.voice.recognition.model_id', '')
  state.preferences.set('feature.voice.recognition.language', '')
  state.preferences.set('app.language', 'en-US')
  for (const definition of [
    appleTranscriptionDefinition,
    windowsTranscriptionDefinition,
    funAsrTranscriptionDefinition,
    qwen3AsrTranscriptionDefinition
  ]) {
    vi.spyOn(definition, 'status').mockResolvedValue({ status: 'ready' })
  }
  state.resolveSdkConfig.mockReset()
  state.resolveProcessor.mockReset().mockImplementation(() => {
    throw new Error('no OCR configured')
  })
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
  Object.defineProperty(process, 'getSystemVersion', { configurable: true, value: () => '26.0.0' })
  if (originalArch) Object.defineProperty(process, 'arch', originalArch)
})

afterEach(() => vi.restoreAllMocks())

describe('resolveMediaExecutionConfig', () => {
  it('uses the platform default ASR without writing a temporary preference', async () => {
    const config = await resolveMediaExecutionConfig()
    expect(config.asr).toEqual({ modelId: APPLE_ASR_MODEL_ID, language: 'en-US' })
    expect(state.preferences.get('feature.voice.recognition.model_id')).toBe('')
  })

  it('transcribes in the interface language when no recognition language is set', async () => {
    state.preferences.set('app.language', 'ja-JP')

    expect((await resolveMediaExecutionConfig()).asr).toEqual({ modelId: APPLE_ASR_MODEL_ID, language: 'ja-JP' })
  })

  it('falls back to a ready local recognizer when the system one lacks its language resource', async () => {
    vi.spyOn(appleTranscriptionDefinition, 'status').mockResolvedValue({
      status: 'not_installed',
      reason: 'asset_required'
    })
    vi.spyOn(funAsrTranscriptionDefinition, 'support').mockReturnValue(VoiceModelSupport.Supported)

    expect((await resolveMediaExecutionConfig()).asr).toEqual({ modelId: FUNASR_MODEL_ID })
  })

  it('skips automatic ASR when no recognizer is ready', async () => {
    vi.spyOn(appleTranscriptionDefinition, 'status').mockResolvedValue({
      status: 'not_installed',
      reason: 'asset_required'
    })
    vi.spyOn(funAsrTranscriptionDefinition, 'status').mockResolvedValue({
      status: 'not_installed',
      reason: 'model_required'
    })

    expect((await resolveMediaExecutionConfig()).asr).toBeNull()
  })

  it('forwards language to Apple ASR and omits it for FunASR', async () => {
    state.preferences.set('feature.voice.recognition.model_id', APPLE_ASR_MODEL_ID)
    state.preferences.set('feature.voice.recognition.language', 'zh-CN')
    await expect(resolveMediaExecutionConfig()).resolves.toMatchObject({
      asr: { modelId: APPLE_ASR_MODEL_ID, language: 'zh-CN' }
    })

    state.preferences.set('feature.voice.recognition.model_id', FUNASR_MODEL_ID)
    await expect(resolveMediaExecutionConfig()).resolves.toMatchObject({ asr: { modelId: FUNASR_MODEL_ID } })
  })

  it('accepts explicit Qwen3 ASR and omits a language it cannot take', async () => {
    state.preferences.set('feature.voice.recognition.model_id', QWEN3_ASR_MODEL_ID)
    state.preferences.set('feature.voice.recognition.language', 'zh-CN')

    expect((await resolveMediaExecutionConfig()).asr).toEqual({ modelId: QWEN3_ASR_MODEL_ID })
  })

  it('forwards language to an explicit Windows ASR model', async () => {
    state.preferences.set('feature.voice.recognition.model_id', WINDOWS_ASR_MODEL_ID)
    state.preferences.set('feature.voice.recognition.language', 'zh-CN')
    expect((await resolveMediaExecutionConfig()).asr).toEqual({
      modelId: WINDOWS_ASR_MODEL_ID,
      language: 'zh-CN'
    })
  })

  it('uses the Windows x64 and Linux x64 platform defaults', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    Object.defineProperty(process, 'arch', { configurable: true, value: 'x64' })
    expect((await resolveMediaExecutionConfig()).asr).toEqual({ modelId: WINDOWS_ASR_MODEL_ID, language: 'en-US' })

    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    expect((await resolveMediaExecutionConfig()).asr).toEqual({ modelId: FUNASR_MODEL_ID })
  })

  it('returns no ASR for an unknown explicit id and still resolves OCR', async () => {
    state.preferences.set('feature.voice.recognition.model_id', 'provider::whisper')
    state.resolveProcessor.mockReturnValue({
      id: 'system-ocr',
      capabilities: [{ feature: 'image_to_text', modelId: 'ocr-model', apiHost: 'https://ocr.example' }],
      options: { lang: 'en' }
    })

    const config = await resolveMediaExecutionConfig()

    expect(config.asr).toBeNull()
    expect(config.ocr?.identity).toEqual({
      processorId: 'system-ocr',
      modelId: 'ocr-model',
      apiHost: 'https://ocr.example',
      optionsJson: '{"lang":"en"}'
    })
    expect(config.vision).toBeNull()
  })

  it('keeps ASR when a selected video vision model has been deleted', async () => {
    state.preferences.set('feature.file_processing.default_video_vision_model', 'openai::gpt-4o')
    vi.mocked(modelService.getByKey).mockImplementation(() => {
      throw new Error('Model not found')
    })

    const config = await resolveMediaExecutionConfig()

    expect(config.vision).toBeNull()
    expect(config.asr).toEqual({ modelId: APPLE_ASR_MODEL_ID, language: 'en-US' })
  })

  it('leaves vision unavailable when the saved Vision Model provider is disabled', async () => {
    state.preferences.set('feature.file_processing.default_video_vision_model', 'openai::gpt-4o')
    vi.mocked(modelService.getByKey).mockReturnValue({
      id: 'openai::gpt-4o',
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      name: 'GPT-4o',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } as never)
    vi.mocked(providerService.getByProviderId).mockReturnValue({ id: 'openai', isEnabled: false } as never)
    state.resolveEffectiveEndpoint.mockReturnValue({ endpointType: 'openai-chat-completions', baseUrl: 'https://x' })

    const config = await resolveMediaExecutionConfig()

    expect(config.vision).toBeNull()
  })

  it('resolves the vision credential only on first use and refreshes pricing per invocation', async () => {
    state.preferences.set('feature.file_processing.default_video_vision_model', 'openai::gpt-4o')
    vi.mocked(modelService.getByKey).mockReturnValue({
      id: 'openai::gpt-4o',
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      name: 'GPT-4o',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false,
      pricing: {
        input: { perMillionTokens: 2.5, currency: 'USD' },
        output: { perMillionTokens: 10, currency: 'USD' }
      }
    })
    const billing = {
      defaultMultiplier: 1,
      scheduleEnabled: true,
      timeZone: 'UTC',
      periods: [
        {
          id: 'day',
          name: 'Day',
          start: '00:00',
          end: '24:00',
          mode: 'prices',
          models: [
            {
              modelId: 'gpt-4o',
              pricing: {
                input: { perMillionTokens: 9, currency: 'USD' },
                output: { perMillionTokens: 9, currency: 'USD' }
              }
            }
          ]
        }
      ]
    }
    const provider = {
      id: 'openai',
      name: 'OpenAI',
      isEnabled: true,
      reportsActualCost: true,
      reportedCostCurrency: 'USD',
      settings: { billing }
    } as never
    vi.mocked(providerService.getByProviderId).mockReturnValue(provider)
    state.resolveEffectiveEndpoint.mockReturnValue({
      endpointType: 'openai-chat-completions',
      baseUrl: 'https://api.openai.com/v1'
    })
    state.resolveSdkConfig.mockResolvedValue({
      sdkConfig: { providerId: 'openai-chat', providerSettings: { apiKey: 'secret' }, modelId: 'gpt-4o-2024-08-06' },
      credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' }
    })

    const vision = (await resolveMediaExecutionConfig()).vision
    // Resolving a credential advances API-key rotation, so a cache hit must not do it.
    expect(state.resolveSdkConfig).not.toHaveBeenCalled()
    const serving = await vision!.resolveServing()
    await vision!.resolveServing()
    expect(state.resolveSdkConfig).toHaveBeenCalledOnce()
    expect(serving.sdkConfig).toEqual({
      providerId: 'openai-chat',
      providerSettings: { apiKey: 'secret' },
      modelId: 'gpt-4o-2024-08-06'
    })

    expect(serving.usage()).toEqual(
      expect.objectContaining({
        providerId: 'openai',
        providerName: 'OpenAI',
        modelId: 'gpt-4o-2024-08-06',
        modelName: 'GPT-4o',
        trustProviderReportedCost: true,
        reportedCostCurrency: 'USD',
        credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
        pricingSnapshot: expect.objectContaining({
          inputPerMillionTokens: 9,
          outputPerMillionTokens: 9,
          billing: expect.objectContaining({ mode: 'prices', reason: 'period' })
        })
      })
    )

    billing.defaultMultiplier = 3
    billing.scheduleEnabled = false
    billing.periods = []
    expect(serving.usage()).toEqual(
      expect.objectContaining({
        providerId: 'openai',
        modelId: 'gpt-4o-2024-08-06',
        credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
        pricingSnapshot: expect.objectContaining({
          inputPerMillionTokens: 7.5,
          outputPerMillionTokens: 30,
          billing: expect.objectContaining({ mode: 'multiplier', multiplier: 3 })
        })
      })
    )
  })
})

describe('resolveMediaExecutionConfig vision fallback', () => {
  const models: Record<string, { capabilities: string[] }> = {
    'openai::gpt-4o': { capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] },
    'openai::gpt-4.1-mini': { capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] },
    'openai::gpt-text-only': { capabilities: [] },
    'deepseek::deepseek-chat': { capabilities: [] },
    'off::vision': { capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
  }

  beforeEach(() => {
    vi.mocked(modelService.getByKey).mockImplementation((providerId: string, modelId: string) => {
      const id = `${providerId}::${modelId}`
      if (!models[id]) throw new Error('Model not found')
      return { id, providerId, apiModelId: modelId, name: modelId, ...models[id] } as never
    })
    vi.mocked(providerService.getByProviderId).mockImplementation(
      (id: string) => ({ id, name: id, isEnabled: id !== 'off', settings: {} }) as never
    )
    state.resolveEffectiveEndpoint.mockReturnValue({ endpointType: 'openai-chat-completions', baseUrl: 'https://x/v1' })
    state.resolveSdkConfig.mockImplementation(async (_provider, model: { apiModelId: string }) => ({
      sdkConfig: { providerId: 'openai-chat', providerSettings: {}, modelId: model.apiModelId },
      credentialReceipt: undefined
    }))
  })

  it('analyzes frames with the chat model when no Video Vision model is selected', async () => {
    const config = await resolveMediaExecutionConfig({ fallbackVisionModelId: 'openai::gpt-4.1-mini' })
    expect(config.vision?.uniqueModelId).toBe('openai::gpt-4.1-mini')
  })

  it('keeps the selected Video Vision model over the chat model', async () => {
    state.preferences.set('feature.file_processing.default_video_vision_model', 'openai::gpt-4o')
    const config = await resolveMediaExecutionConfig({ fallbackVisionModelId: 'openai::gpt-4.1-mini' })
    expect(config.vision?.uniqueModelId).toBe('openai::gpt-4o')
  })

  it('falls back to the chat model when the saved Vision Model was deleted', async () => {
    state.preferences.set('feature.file_processing.default_video_vision_model', 'openai::gpt-deleted')
    const config = await resolveMediaExecutionConfig({ fallbackVisionModelId: 'openai::gpt-4.1-mini' })
    expect(config.vision?.uniqueModelId).toBe('openai::gpt-4.1-mini')
  })

  it('falls back to the chat model when the saved Vision Model lost image input', async () => {
    state.preferences.set('feature.file_processing.default_video_vision_model', 'openai::gpt-text-only')
    const config = await resolveMediaExecutionConfig({ fallbackVisionModelId: 'openai::gpt-4.1-mini' })
    expect(config.vision?.uniqueModelId).toBe('openai::gpt-4.1-mini')
  })

  it('falls back to the chat model when the saved Vision Model provider is disabled', async () => {
    state.preferences.set('feature.file_processing.default_video_vision_model', 'off::vision')
    const config = await resolveMediaExecutionConfig({ fallbackVisionModelId: 'openai::gpt-4.1-mini' })
    expect(config.vision?.uniqueModelId).toBe('openai::gpt-4.1-mini')
  })

  it('does not use a chat model whose provider is disabled', async () => {
    const config = await resolveMediaExecutionConfig({ fallbackVisionModelId: 'off::vision' })
    expect(config.vision).toBeNull()
  })

  it('does not use a chat model that cannot see images', async () => {
    const config = await resolveMediaExecutionConfig({ fallbackVisionModelId: 'deepseek::deepseek-chat' })
    expect(config.vision).toBeNull()
  })
})

describe('hashMediaExecutionConfig', () => {
  it('changes for execution identities but excludes SDK credentials', () => {
    const servingWith = (apiKey: string, keyId: string) => async () => ({
      sdkConfig: { providerId: 'openai-chat' as const, providerSettings: { apiKey }, modelId: 'gpt-4o' },
      usage: () =>
        createAiUsageCaptureContext({
          providerId: 'openai',
          modelId: 'gpt-4o',
          credentialReceipt: { attribution: 'explicit', id: keyId, masked: `sk-${keyId}` }
        })
    })
    const config: MediaExecutionConfig = {
      asr: { modelId: APPLE_ASR_MODEL_ID, language: 'en-US' },
      ocr: null,
      vision: {
        uniqueModelId: 'openai::gpt-4o',
        providerId: 'openai',
        modelId: 'gpt-4o',
        endpointType: 'openai-chat-completions',
        baseUrl: 'https://api.openai.com/v1',
        resolveServing: servingWith('secret-a', 'key-a')
      },
      budget: { maxFrames: 24, targetIntervalMs: 4_000, maxEdgePx: 1280, jpegQuality: 75 },
      pipelineVersion: MEDIA_PIPELINE_VERSION
    }
    const withAnotherCredential: MediaExecutionConfig = {
      ...config,
      vision: { ...config.vision!, resolveServing: servingWith('secret-b', 'key-b') }
    }
    expect(hashMediaExecutionConfig(config)).toBe(hashMediaExecutionConfig(withAnotherCredential))
    expect(hashMediaExecutionConfig(config)).not.toBe(
      hashMediaExecutionConfig({ ...config, asr: { ...config.asr!, language: 'ja-JP' } })
    )
    expect(MEDIA_PIPELINE_VERSION).toBe(2)
    expect(hashMediaExecutionConfig(config)).not.toBe(
      hashMediaExecutionConfig({ ...config, pipelineVersion: 1 as MediaExecutionConfig['pipelineVersion'] })
    )
  })
})

afterAll(() => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
  if (originalArch) Object.defineProperty(process, 'arch', originalArch)
  if (originalSystemVersion) Object.defineProperty(process, 'getSystemVersion', originalSystemVersion)
  else delete (process as { getSystemVersion?: () => string }).getSystemVersion
})
