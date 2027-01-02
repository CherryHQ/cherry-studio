import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { modelRouterRegistry } from '@main/ai/routing'
import { createUniqueModelId } from '@shared/data/types/model'

import { installRuntime } from '../../__tests__/interpretationHarness'
import { findTranslator, TranslationFailedError } from '../translator'

const PROVIDER = 'deepseek'
const MODEL = 'deepseek-chat'

describe('the translator of recognised text', () => {
  const dbh = setupTestDatabase()
  const generateText = vi.fn()
  const { signal } = new AbortController()

  const store = (
    { providerId = PROVIDER, modelId = MODEL, name = 'DeepSeek Chat', baseUrl = 'https://api.deepseek.com/v1' } = {},
    { provider = {}, model = {} }: { provider?: object; model?: object } = {}
  ) => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: providerId,
        name: 'My provider',
        orderKey: 'a',
        isEnabled: true,
        endpointConfigs: { 'openai-chat-completions': { baseUrl } },
        ...provider
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: createUniqueModelId(providerId, modelId),
        providerId,
        modelId,
        name,
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a',
        ...model
      })
      .run()
    choose(providerId, modelId)
  }
  const choose = (providerId: string, modelId: string) =>
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'feature.translate.model_id',
      createUniqueModelId(providerId, modelId)
    )
  const failureOf = (attempt: Promise<string>) =>
    attempt.then(
      () => undefined,
      (error: unknown) => (error instanceof TranslationFailedError ? error.failure : error)
    )

  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
    generateText.mockReset().mockResolvedValue({ text: ' See you tomorrow. ', finishReason: 'stop' })
    installRuntime({ AiService: () => ({ generateText }) })
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) =>
      key === 'feature.provider_registry.data' && filename
        ? resolve('packages/provider-registry/data', filename)
        : `/mock/${key}/${filename ?? ''}`
    )
    providerRegistryService.clearCache()
    vi.mocked(mockMainLoggerService.warn).mockClear()
  })

  it('translates with the model and prompt that are set for translation, in a single attempt', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'feature.translate.model_prompt',
      'Into {{target_language}}: {{text}}'
    )
    store()
    const translator = findTranslator()!
    expect(translator.info).toEqual({
      model: 'DeepSeek Chat',
      provider: 'My provider',
      providerId: PROVIDER,
      local: false
    })
    expect(await translator.translate('明天见。{{target_language}}', 'en', signal)).toBe('See you tomorrow.')
    expect(generateText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        uniqueModelId: createUniqueModelId(PROVIDER, MODEL),
        prompt: 'Into English: 明天见。{{target_language}}',
        disableTools: true,
        requestOptions: { maxRetries: 0, signal: expect.any(AbortSignal) }
      })
    )
    await translator.translate('See you.', 'zh', signal)
    expect(generateText.mock.lastCall![0].prompt).toBe('Into Simplified Chinese: See you.')
  })

  it('keeps its model and prompt when the settings change', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_prompt', 'Old: {{text}}')
    store()
    const translator = findTranslator()!
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_prompt', 'New: {{text}}')
    choose('openai', 'gpt-4o')
    await translator.translate('好', 'en', signal)
    expect(generateText.mock.lastCall![0]).toMatchObject({
      uniqueModelId: createUniqueModelId(PROVIDER, MODEL),
      resolvedModel: { provider: { id: PROVIDER } },
      prompt: 'Old: 好'
    })
  })

  it.each([
    ['none is set', () => MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', null)],
    ['it was removed', () => choose(PROVIDER, 'gone')],
    ['its provider is switched off', () => store({}, { provider: { isEnabled: false } })],
    ['it is switched off', () => store({}, { model: { isEnabled: false } })],
    ['it is a Qwen-MT model', () => store({ modelId: 'qwen-mt-plus', name: 'Qwen-MT' })]
  ])('does not exist when %s', (_when, prepare) => {
    prepare()
    expect(findTranslator()).toBeUndefined()
  })

  it('does not exist when the model only passes requests on', () => {
    store()
    const modelId = createUniqueModelId(PROVIDER, MODEL)
    modelRouterRegistry.register({ modelId, route: vi.fn() } as never)
    expect(findTranslator()).toBeUndefined()
    modelRouterRegistry.clearForTest()
  })

  it.each([
    ['Ollama on this computer', { providerId: 'ollama', baseUrl: 'http://localhost:11434/api' }, true],
    ['LM Studio on this computer', { providerId: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1' }, true],
    ['Ollama on another computer', { providerId: 'ollama', baseUrl: 'http://192.168.1.20:11434/api' }, false],
    [
      'a model that Ollama runs on its servers',
      { providerId: 'ollama', baseUrl: 'http://localhost:11434/api', modelId: 'gpt-oss:120b-cloud' },
      false
    ],
    ['another program on this computer', { providerId: 'my-relay', baseUrl: 'http://localhost:4000/v1' }, false]
  ])('says whether the text stays here: %s', (_what, setup, local) => {
    store(setup)
    expect(findTranslator()!.info.local).toBe(local)
  })

  it.each([
    [401, 'Invalid key', 'refused'],
    [402, 'Insufficient balance', 'refused'],
    [404, 'The model does not exist', 'refused'],
    [429, 'Too many requests', 'passing'],
    [503, 'Overloaded', 'passing']
  ] as const)('tells what a failure means: %i', async (statusCode, message, failure) => {
    store()
    generateText.mockRejectedValue(
      new APICallError({ message: `${message}: 明天见`, statusCode, url: 'https://api', requestBodyValues: {} })
    )
    expect(await failureOf(findTranslator()!.translate('明天见', 'en', signal))).toBe(failure)
    expect(JSON.stringify(vi.mocked(mockMainLoggerService.warn).mock.calls)).not.toContain('明天见')
  })

  it('takes a broken connection for a passing failure', async () => {
    store()
    generateText.mockRejectedValue(new TypeError('fetch failed'))
    expect(await failureOf(findTranslator()!.translate('明天见', 'en', signal))).toBe('passing')
  })

  it.each([
    ['nothing', ' \n'],
    ['far more than a translation', 'word '.repeat(200)]
  ])('does not accept %s as an answer', async (_what, text) => {
    store()
    generateText.mockResolvedValue({ text, finishReason: 'stop' })
    expect(await failureOf(findTranslator()!.translate('好', 'en', signal))).toBe('unsuitable')
  })
})
