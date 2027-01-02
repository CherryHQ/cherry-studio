import { resolve } from 'node:path'

import { type AimockServerOptions, startAimockServer } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError } from 'ai'
import { eq } from 'drizzle-orm'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { AiService } from '@main/ai/AiService'
import { BaseService } from '@main/core/lifecycle'
import { createUniqueModelId, ENDPOINT_TYPE } from '@shared/data/types/model'

import { EN_ZH, installRuntime, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import type * as QwenAsrLink from '../qwen/qwenAsrLink'
import { openQwenAsrLink } from '../qwen/qwenAsrLink'
import { KEY, until } from './cloudEngineHarness'
import { QwenAsrStandIn } from './qwenAsrStandIn'

const ENGINE = 'qwen-audio-asr'
const DEEPSEEK = { model: 'DeepSeek Chat', provider: 'DeepSeek', providerId: 'deepseek', local: false }

vi.mock('../qwen/qwenAsrLink', async (importOriginal) => {
  const original = await importOriginal<typeof QwenAsrLink>()
  return { ...original, openQwenAsrLink: vi.fn() }
})

describe('Qwen engines that only recognise', () => {
  const dbh = setupTestDatabase()
  const generateText = vi.fn()
  let stand: QwenAsrStandIn
  let service: InterpretationSessionService
  let runtime: ReturnType<typeof installRuntime>
  let urls: string[]

  const storeProvider = (
    providerId: string,
    name: string,
    values: Partial<typeof userProviderTable.$inferInsert> = {}
  ) =>
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: providerId,
        name,
        orderKey: providerId,
        isEnabled: true,
        apiKeys: [{ id: 'key', key: KEY, isEnabled: true }],
        ...values
      })
      .run()
  const storeModel = (providerId: string, modelId: string, name: string) =>
    dbh.db
      .insert(userModelTable)
      .values({
        id: createUniqueModelId(providerId, modelId),
        providerId,
        modelId,
        name,
        capabilities: [],
        supportsStreaming: true,
        orderKey: modelId
      })
      .run()
  const choose = (providerId: string, modelId: string) =>
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'feature.translate.model_id',
      createUniqueModelId(providerId, modelId)
    )
  const storeTranslator = () => {
    storeProvider('deepseek', 'DeepSeek')
    storeModel('deepseek', 'deepseek-chat', 'DeepSeek Chat')
    choose('deepseek', 'deepseek-chat')
  }
  const info = async (id = ENGINE) => (await service.listEngines()).find((engine) => engine.id === id)!
  const state = () => service.getSnapshot().state
  const begin = async () => {
    const { sessionId } = (await service.start({ engineId: ENGINE, directions: [ZH_EN, EN_ZH] })) as {
      sessionId: string
    }
    await until(() => state().phase === 'running')
    return sessionId
  }

  const captureTranslationRequests = async (options?: AimockServerOptions) => {
    const http = await startAimockServer({ ...options, wireTap: true })
    onTestFinished(() => http.close())
    const authorization: (string | null)[] = []
    vi.mocked(net.fetch).mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : input.toString()
      expect(new URL(url).origin).toBe(http.url)
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      authorization.push(headers.get('authorization'))
      return globalThis.fetch(input, init)
    })
    onTestFinished(() => {
      vi.mocked(net.fetch).mockReset()
    })
    const ai = new AiService()
    generateText.mockImplementation((request) => ai.generateText(request))
    return { http, authorization }
  }

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    generateText.mockReset().mockResolvedValue({ text: 'Let us start.', finishReason: 'stop' })
    runtime = installRuntime({
      VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }),
      AiService: () => ({ generateText })
    })
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) =>
      key === 'feature.provider_registry.data' && filename
        ? resolve('packages/provider-registry/data', filename)
        : `/mock/${key}/${filename ?? ''}`
    )
    providerRegistryService.clearCache()
    stand = await QwenAsrStandIn.open()
    urls = []
    const { openQwenAsrLink: open } = await vi.importActual<typeof QwenAsrLink>('../qwen/qwenAsrLink')
    vi.mocked(openQwenAsrLink).mockImplementation(({ url, key }, ...rest) => {
      urls.push(url)
      return open({ url: `${stand.url}${new URL(url).pathname}`, key }, ...rest)
    })
    service = new InterpretationSessionService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    await stand.close()
    vi.clearAllMocks()
  })

  it.each([
    ['both are missing', [], 'needs-key', 'key_required'],
    ['only the key is missing', ['translator'], 'needs-key', 'key_required'],
    ['only the translation model is missing', ['key'], 'needs-translation-model', 'translation_model_required']
  ] as const)('does not start when %s, and sends nothing', async (_when, present, status, reason) => {
    for (const part of present) part === 'key' ? storeProvider('dashscope', 'Bailian') : storeTranslator()
    expect(await info()).toMatchObject({ status })
    await expect(service.start({ engineId: ENGINE, directions: [ZH_EN] })).rejects.toThrow(
      expect.objectContaining({ reason })
    )
    expect(urls).toEqual([])
    expect(generateText).not.toHaveBeenCalled()
  })

  it.each([
    ['dashscope', ENGINE, 'maas.qianwenaiapi.com', 'Alibaba Cloud (Beijing)'],
    ['qwencloud', `${ENGINE}-intl`, 'maas.qwencloudapi.com', 'Alibaba Cloud (Singapore)']
  ])('names who receives sound and text, and connects to %s', async (providerId, engineId, host, region) => {
    storeProvider(providerId, providerId)
    storeTranslator()
    expect(await info(engineId)).toMatchObject({
      name: 'Qwen Audio ASR + DeepSeek Chat',
      service: region,
      providerId,
      translator: DEEPSEEK,
      status: 'ready',
      speakers: false
    })
    await service.start({ engineId, directions: [ZH_EN] })
    await until(() => state().phase === 'running')
    expect(urls).toEqual([`wss://${host}/api-ws/v1/inference`])
    expect(stand.latest.task!.parameters.language_hints).toEqual(['zh', 'en'])
  })

  it('offers the languages that can be named in advance, each into each', async () => {
    const { languages } = await info()
    expect(new Set(languages.map(({ source }) => source)).size).toBe(30)
    expect(languages).toHaveLength(30 * 29)
    expect(languages.every(({ source, target }) => source !== target)).toBe(true)
  })

  it('uses the recipients in the starting state even when settings change while audio opens', async () => {
    storeProvider('dashscope', 'Bailian')
    storeTranslator()
    storeProvider('ollama', 'Ollama', {
      apiKeys: [],
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'http://localhost:11434/v1' } }
    })
    storeModel('ollama', 'local-writer', 'Local Writer')
    const mic = Promise.withResolvers<void>()
    service.registerAudioSource(() => mic.promise)

    const starting = await service.start({ engineId: ENGINE, directions: [ZH_EN] })
    expect(starting).toMatchObject({
      phase: 'starting',
      engine: { service: 'Alibaba Cloud (Beijing)', translator: DEEPSEEK }
    })
    if (starting.phase !== 'starting') throw new Error('Expected an admitted session')
    const firstId = starting.sessionId
    expect(urls).toHaveLength(0)

    choose('ollama', 'local-writer')
    dbh.db
      .update(userProviderTable)
      .set({
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' }
        }
      })
      .where(eq(userProviderTable.providerId, 'dashscope'))
      .run()
    expect(await info()).toMatchObject({
      service: 'Alibaba Cloud (Singapore)',
      translator: { providerId: 'ollama', local: true }
    })
    mic.resolve()
    await until(() => state().phase === 'running')
    expect(state()).toMatchObject({ engine: { service: 'Alibaba Cloud (Beijing)', translator: DEEPSEEK } })
    expect(urls).toEqual(['wss://maas.qianwenaiapi.com/api-ws/v1/inference'])

    const hear = async (id: string) => {
      expect(service.writeAudio(id, { startFrame: 0, samples: new Float32Array(16_000) })).toBe(true)
      await until(() => stand.latest.soundMs === 1_000)
      stand.latest.hears(1, '我们开始吧。', [['我们开始吧。', 0, 900]], { language: 'zh' })
      await until(() => service.getSnapshot().segments.some(({ final }) => final))
    }
    await hear(firstId)
    expect(generateText.mock.lastCall![0]).toMatchObject({
      uniqueModelId: createUniqueModelId('deepseek', 'deepseek-chat')
    })
    await service.stop(firstId)

    const nextId = await begin()
    expect(state()).toMatchObject({
      engine: { service: 'Alibaba Cloud (Singapore)', translator: { providerId: 'ollama', local: true } }
    })
    expect(urls.at(-1)).toBe('wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference')
    await hear(nextId)
    expect(generateText.mock.lastCall![0]).toMatchObject({
      uniqueModelId: createUniqueModelId('ollama', 'local-writer')
    })
  })

  it('keeps its translator to the end, names it in every state, and logs neither text nor key', async () => {
    storeProvider('dashscope', 'Bailian')
    storeTranslator()
    const sessionId = await begin()
    storeProvider('openai', 'OpenAI')
    storeModel('openai', 'gpt-4o', 'GPT-4o')
    choose('openai', 'gpt-4o')
    expect(await info()).toMatchObject({ translator: { providerId: 'openai' } })

    service.pause(sessionId)
    service.resume(sessionId)
    await until(() => stand.connections.length === 2 && !!stand.latest.task)
    service.writeAudio(sessionId, { startFrame: 0, samples: new Float32Array(16_000) })
    await until(() => stand.latest.soundMs === 1_000)
    stand.latest.hears(1, '我们开始吧。', [['我们开始吧。', 0, 900]], { language: 'zh' })
    await until(() => service.getSnapshot().segments.some(({ final }) => final))
    expect(service.getSnapshot().segments).toMatchObject([
      { source: { settled: '我们开始吧。' }, translation: { lang: 'en', settled: 'Let us start.' } }
    ])
    expect(generateText).toHaveBeenCalledOnce()
    expect(generateText.mock.lastCall![0]).toMatchObject({
      uniqueModelId: createUniqueModelId('deepseek', 'deepseek-chat')
    })

    generateText.mockRejectedValue(
      new APICallError({
        message: `Invalid key ${KEY}: 秘密`,
        statusCode: 401,
        url: 'https://api',
        requestBodyValues: {}
      })
    )
    stand.latest.hears(2, '这是秘密。', [['这是秘密。', 950, 990]], { language: 'zh' })
    await until(() => state().phase === 'failed')
    expect(state()).toMatchObject({ reason: 'translation_refused' })
    expect(generateText).toHaveBeenCalledTimes(2)

    const states = runtime.events.flatMap((event) => (event.type === 'state' ? [event.state] : []))
    expect(states.length).toBeGreaterThan(3)
    for (const { engine } of states as { engine: object }[]) {
      expect(engine).toMatchObject({
        name: 'Qwen Audio ASR + DeepSeek Chat',
        service: 'Alibaba Cloud (Beijing)',
        providerId: 'dashscope',
        translator: DEEPSEEK
      })
    }
    const { error, warn, info: logged, debug } = vi.mocked(mockMainLoggerService)
    const written = JSON.stringify([error, warn, logged, debug].map(({ mock }) => mock.calls))
    expect(warn).toHaveBeenCalled()
    for (const word of [KEY, '秘密', '我们开始吧', 'Let us start']) expect(written).not.toContain(word)
  })

  it('uses the same HTTP authorization for the first translation and its retry', async () => {
    MockMainCacheServiceUtils.resetMocks()
    const keys = ['first-fixture', 'second-fixture', 'third-fixture']
    const { http, authorization } = await captureTranslationRequests({ auth: { apiKeys: keys } })
    storeProvider('dashscope', 'Bailian')
    storeProvider('deepseek', 'DeepSeek', {
      apiKeys: keys.map((key, index) => ({ id: `fixture-${index}`, key, isEnabled: true })),
      endpointConfigs: { 'openai-chat-completions': { baseUrl: http.baseUrl } }
    })
    storeModel('deepseek', 'deepseek-chat', 'DeepSeek Chat')
    choose('deepseek', 'deepseek-chat')
    http.nextRequestError(503, { message: 'Try again' })
    http.on({ model: 'deepseek-chat' }, { content: 'Let us start.' })

    expect(providerService.resolveApiKey('deepseek').value).toBe(keys[0])
    const sessionId = await begin()
    providerService.resolveApiKey('deepseek')
    service.writeAudio(sessionId, { startFrame: 0, samples: new Float32Array(16_000) })
    await until(() => stand.latest.soundMs === 1_000)
    stand.latest.hears(1, '我们开始吧。', [['我们开始吧。', 0, 900]], { language: 'zh' })
    await until(() => service.getSnapshot().segments.some(({ final }) => final))

    expect(http.wireRequests.map(({ status }) => status)).toEqual([503, 200])
    expect(generateText).toHaveBeenCalledTimes(2)
    expect(authorization).toEqual([`Bearer ${keys[1]}`, `Bearer ${keys[1]}`])
    expect(service.getSnapshot().segments).toMatchObject([{ final: true, translation: { settled: 'Let us start.' } }])
  })

  it('keeps anonymous translation anonymous when a key is added during the session', async () => {
    const { http, authorization } = await captureTranslationRequests()
    const endpoint = ENDPOINT_TYPE.OLLAMA_CHAT
    const model = 'fixture:latest'
    storeProvider('dashscope', 'Bailian')
    storeProvider('ollama', 'Ollama', {
      apiKeys: [],
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { baseUrl: http.url, adapterFamily: 'ollama' } }
    })
    storeModel('ollama', model, 'Ollama Fixture')
    choose('ollama', model)
    http.on({ model }, { content: 'Hello.' })

    const sessionId = await begin()
    service.writeAudio(sessionId, { startFrame: 0, samples: new Float32Array(32_000) })
    await until(() => stand.latest.soundMs === 2_000)
    stand.latest.hears(1, '你好。', [['你好。', 0, 900]], { language: 'zh' })
    await until(() => service.getSnapshot().segments.some(({ final }) => final))
    expect(authorization).toEqual([null])

    providerService.addApiKey('ollama', 'added-during-interpretation')
    http.nextRequestError(503, { message: 'Try again' })
    stand.latest.hears(2, '你好。', [['你好。', 1_000, 1_800]], { language: 'zh' })
    await until(() => service.getSnapshot().segments.filter(({ final }) => final).length === 2)

    expect(http.wireRequests.map(({ status }) => status)).toEqual([200, 503, 200])
    expect(authorization).toEqual([null, null, null])
    expect(service.getSnapshot().segments.map(({ translation }) => translation.settled)).toEqual(['Hello.', 'Hello.'])
  })
})
