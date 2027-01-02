import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { BaseService } from '@main/core/lifecycle'

import { EN_ZH, installRuntime, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import type * as QwenLink from '../qwen/qwenLink'
import { openQwenLink } from '../qwen/qwenLink'
import { KEY, until } from './cloudEngineHarness'
import { QwenStandIn } from './qwenStandIn'

const ENGINE = 'qwen-live-translate'
const INTERNATIONAL = 'qwen-live-translate-intl'

vi.mock('../qwen/qwenLink', async (importOriginal) => {
  const original = await importOriginal<typeof QwenLink>()
  return { ...original, openQwenLink: vi.fn() }
})

describe('Qwen engines', () => {
  const dbh = setupTestDatabase()
  let stand: QwenStandIn
  let service: InterpretationSessionService
  /** Addresses that were connected to, each then led to the stand-in. */
  let urls: string[]

  const store = (providerId: string, values: Partial<typeof userProviderTable.$inferInsert> = {}) =>
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: providerId,
        name: providerId,
        orderKey: providerId,
        isEnabled: true,
        apiKeys: [{ id: 'key', key: KEY, isEnabled: true }],
        ...values
      })
      .run()
  const addressed = (baseUrl: string) => ({ endpointConfigs: { 'openai-chat-completions': { baseUrl } } })
  const info = async (id = ENGINE) => (await service.listEngines()).find((engine) => engine.id === id)!
  const state = () => service.getSnapshot().state

  beforeEach(async () => {
    BaseService.resetInstances()
    installRuntime({ VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }) })
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) =>
      key === 'feature.provider_registry.data' && filename
        ? resolve('packages/provider-registry/data', filename)
        : `/mock/${key}/${filename ?? ''}`
    )
    providerRegistryService.clearCache()
    stand = await QwenStandIn.open()
    urls = []
    const { openQwenLink: open } = await vi.importActual<typeof QwenLink>('../qwen/qwenLink')
    vi.mocked(openQwenLink).mockImplementation(({ url, key }, ...rest) => {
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
    ['nobody has set the provider up', undefined, 'needs-key'],
    ['there is no key', { apiKeys: [] }, 'needs-key'],
    ['the key is switched off', { apiKeys: [{ id: 'key', key: KEY, isEnabled: false }] }, 'needs-key'],
    ['the provider is switched off', { isEnabled: false }, 'needs-key'],
    ['the address is somebody else’s', addressed('https://relay.example.com/v1'), 'unsupported-provider'],
    ['the address only looks right', addressed('https://maas.qianwenaiapi.com.example.com/v1'), 'unsupported-provider'],
    ['the region has no such model', addressed('https://dashscope-us.aliyuncs.com/v1'), 'unsupported-provider'],
    ['the key is active', {}, 'ready']
  ] as const)('reports its status when %s, without connecting', async (_when, values, status) => {
    if (values) store('dashscope', values as Partial<typeof userProviderTable.$inferInsert>)
    expect(await info()).toMatchObject({ kind: 'cloud', providerId: 'dashscope', status })
    expect(urls).toEqual([])
  })

  it.each([
    ['dashscope', ENGINE, undefined, 'maas.qianwenaiapi.com', 'Beijing'],
    ['qwencloud', INTERNATIONAL, undefined, 'maas.qwencloudapi.com', 'Singapore'],
    ['dashscope', ENGINE, 'https://dashscope-intl.aliyuncs.com/v1', 'dashscope-intl.aliyuncs.com', 'Singapore'],
    ['dashscope', ENGINE, 'http://dashscope.aliyuncs.com/v1', 'dashscope.aliyuncs.com', 'Beijing'],
    [
      'dashscope',
      ENGINE,
      'https://ws-1.cn-beijing.maas.aliyuncs.com/v1',
      'ws-1.cn-beijing.maas.aliyuncs.com',
      'Beijing'
    ]
  ])(
    'sends the sound of %s to the address in its settings and names the region',
    async (provider, engineId, baseUrl, host, region) => {
      store(provider, baseUrl ? addressed(baseUrl) : {})
      expect((await info(engineId)).kind === 'cloud' && (await info(engineId))).toMatchObject({
        service: expect.stringContaining(region)
      })

      await service.start({ engineId, directions: [ZH_EN] })
      await until(() => state().phase === 'running')
      expect(new URL(urls[0])).toMatchObject({ protocol: 'wss:', host })
      expect(stand.connections[0].authorization).toBe(`Bearer ${KEY}`)
      expect(state()).toMatchObject({ engine: { kind: 'cloud', providerId: provider } })
    }
  )

  it('reports the fixed realtime models and their roles before a provider is set up', async () => {
    expect(await info()).toMatchObject({
      status: 'needs-key',
      realtimeModel: { id: 'qwen3.8-livetranslate-flash-realtime', role: 'combined' }
    })
    expect(await info('qwen-audio-asr')).toMatchObject({
      status: 'needs-key',
      realtimeModel: { id: 'qwen-audio-4-asr-streaming', role: 'recognition' }
    })
    expect(urls).toEqual([])
  })

  it('translates each language into every other one', async () => {
    const { languages } = await info()
    const spoken = new Set(languages.map(({ source }) => source))
    expect(languages).toHaveLength(spoken.size * (spoken.size - 1))
    expect(languages.every(({ source, target }) => source !== target && spoken.has(target))).toBe(true)
    expect(languages).toContainEqual(ZH_EN)
    expect(languages).toContainEqual(EN_ZH)
  })

  it('interprets from the microphone to the caption', async () => {
    store('dashscope')
    const { sessionId } = (await service.start({ engineId: ENGINE, directions: [ZH_EN, EN_ZH] })) as {
      sessionId: string
    }
    await until(() => state().phase === 'running')
    service.writeAudio(sessionId, { startFrame: 0, samples: new Float32Array(16_000) })
    await until(() => stand.connections.every(({ soundMs }) => soundMs === 1_000))
    stand.into('en').says('a', [0, 900], ['我们开始吧。', 'zh'], 'Let us start.')
    stand.into('zh').says('a', [0, 900], ['我们开始吧。', 'zh'], '我们开始吧。')
    await until(() => service.getSnapshot().segments.some(({ final }) => final))
    expect(service.getSnapshot().segments).toMatchObject([
      { source: { settled: '我们开始吧。' }, translation: { lang: 'en', settled: 'Let us start.' } }
    ])
  })

  it('fails with the reason and turns to no other service', async () => {
    store('dashscope')
    store('qwencloud')
    stand.refusal = { status: 400, body: { code: 'Arrearage', message: 'Access denied.' } }
    await service.start({ engineId: ENGINE, directions: [ZH_EN] })
    await until(() => state().phase === 'failed')
    expect(state()).toMatchObject({ reason: 'no_credit', engine: { id: ENGINE } })
    expect(urls).toHaveLength(1)
  })

  it('keeps its address and key for the whole session', async () => {
    store('dashscope')
    await service.start({ engineId: ENGINE, directions: [ZH_EN] })
    await until(() => state().phase === 'running')
    providerService.update('dashscope', { isEnabled: false, ...addressed('https://dashscope-intl.aliyuncs.com/v1') })
    stand.connections[0].drop()
    await until(() => urls.length === 2)
    expect(urls[1]).toBe(urls[0])
  })
})
