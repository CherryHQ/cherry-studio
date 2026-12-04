import * as fs from 'node:fs'
import * as path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError } from 'ai'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { makeProvider } from '@main/ai/__tests__/fixtures/provider'
import { ModelUnavailableError } from '@main/ai/provider/cherryCloud'
import { WindowType } from '@main/core/window/types'
import { OAuthAuthenticationRequiredError } from '@main/services/oauth/errors'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'
import { createUniqueModelId, ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { AuthConfig, Provider } from '@shared/data/types/provider'

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  broadcast: vi.fn(),
  broadcastToType: vi.fn(),
  getTopic: vi.fn(),
  updateTopic: vi.fn(),
  getMessageById: vi.fn(),
  getModelByKey: vi.fn(),
  listModels: vi.fn(),
  listProviders: vi.fn(),
  getAuthConfig: vi.fn(),
  resolveApiKey: vi.fn(),
  getAccountReceipt: vi.fn(),
  getCloudStatus: vi.fn(),
  syncEntitledModelsIfStale: vi.fn(),
  hasStoredToken: vi.fn(),
  getProviderByProviderId: vi.fn(),
  getAgent: vi.fn(),
  getSession: vi.fn(),
  updateSession: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiService: { generateText: mocks.generateText },
    CherryCloudService: {
      getAccountReceipt: mocks.getAccountReceipt,
      getStatus: mocks.getCloudStatus,
      syncEntitledModelsIfStale: mocks.syncEntitledModelsIfStale
    },
    IpcApiService: { broadcast: mocks.broadcast, broadcastToType: mocks.broadcastToType }
  } as never)
})

vi.mock('@data/services/TopicService', () => ({
  topicService: {
    getById: mocks.getTopic,
    update: mocks.updateTopic
  }
}))

vi.mock('@main/data/services/MessageService', () => ({
  messageService: {
    getById: mocks.getMessageById
  }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: {
    getByKey: mocks.getModelByKey,
    list: mocks.listModels
  }
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mocks.getProviderByProviderId,
    getAuthConfig: mocks.getAuthConfig,
    list: mocks.listProviders,
    resolveApiKey: mocks.resolveApiKey
  }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: {
    getAgent: mocks.getAgent
  }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    getById: mocks.getSession,
    update: mocks.updateSession
  }
}))

vi.mock('@main/services/CopilotService', () => ({
  copilotService: { hasStoredToken: mocks.hasStoredToken }
}))

const { TopicNamingService } = await import('../TopicNamingService')

// Read the renderer catalog from disk rather than importing it, so the main/preload
// boundary lint (no renderer imports) stays satisfied while still guarding that every
// localized `common.unnamed` default name is recognized by the auto-naming service.
const rendererI18nDir = path.join(process.cwd(), 'src/renderer/i18n')
const unnamedTranslations = [
  'locales/en-us',
  'locales/zh-cn',
  'locales/de-de',
  'locales/el-gr',
  'locales/es-es',
  'locales/fr-fr',
  'locales/it-it',
  'locales/ja-jp',
  'locales/pl-pl',
  'locales/pt-pt',
  'locales/ro-ro',
  'locales/ru-ru',
  'locales/th-th',
  'locales/tr-tr',
  'locales/vi-vn',
  'locales/zh-tw'
].map((rel) => JSON.parse(fs.readFileSync(path.join(rendererI18nDir, `${rel}.json`), 'utf-8'))['common.unnamed'])

function createService() {
  return new TopicNamingService()
}

function mockRenameInputs() {
  mocks.getTopic.mockReturnValue({
    id: 'topic-1',
    name: '',
    isNameManuallyEdited: false
  })
  mocks.getMessageById.mockReturnValue({
    id: 'message-1',
    role: 'user',
    data: { parts: [{ type: 'text', text: 'Hello there' }] }
  })
  mocks.generateText.mockResolvedValue({ text: 'Generated Title' })
}

const enabledKeys = [{ id: 'k1', isEnabled: true }]
const managedProvider = makeProvider({ id: 'cherryai', name: 'CherryAI' })
const managedModel = makeModel({
  id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
  providerId: managedProvider.id,
  name: 'Qwen',
  apiModelId: 'qwen'
})
const manualInput = { system: 'Title using {{model_name}}', prompt: 'Conversation' }

function makeChatModel(providerId: string, modelId = 'chat', overrides: Partial<Model> = {}) {
  return makeModel({ id: createUniqueModelId(providerId, modelId), providerId, apiModelId: modelId, ...overrides })
}

function useCatalog(providers: Provider[], models: Model[]) {
  mocks.getProviderByProviderId.mockImplementation((id: string) => {
    const provider = providers.find((provider) => provider.id === id)
    if (!provider) throw DataApiErrorFactory.notFound('Provider', id)
    return provider
  })
  mocks.getModelByKey.mockImplementation((providerId: string, modelId: string) => {
    const id = createUniqueModelId(providerId, modelId)
    const model = models.find((model) => model.id === id)
    if (!model) throw DataApiErrorFactory.notFound('Model', id)
    return model
  })
  mocks.listProviders.mockImplementation(() => providers.filter((provider) => provider.isEnabled))
  mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) =>
    models.filter((model) => model.providerId === providerId && model.isEnabled)
  )
}

async function autoName() {
  await createService().maybeRenameFromConversationSummary('topic-1', undefined, 'message-1', {
    role: 'assistant',
    parts: [{ type: 'text', text: 'Assistant response' }]
  } as never)
}

describe('TopicNamingService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    mockMainLoggerService.warn.mockClear()
    mockMainLoggerService.debug.mockClear()
    MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'openai::gpt-4o-mini')
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    vi.stubEnv('MAIN_VITE_CHERRYAI_CLIENT_SECRET', 'fixture-secret')
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET', '')
    mocks.getAuthConfig.mockReset()
    mocks.getAccountReceipt.mockReset()
    mocks.hasStoredToken.mockReset().mockResolvedValue(false)
    useCatalog(
      [
        makeProvider({ id: 'openai', apiKeys: enabledKeys }),
        makeProvider({ id: 'anthropic', apiKeys: enabledKeys }),
        managedProvider
      ],
      [makeChatModel('openai', 'gpt-4o-mini'), makeChatModel('anthropic', 'claude-3-haiku'), managedModel]
    )
    mockRenameInputs()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it.each([
    ['disabled with an enabled key', false, enabledKeys, 'DeepSeek is disabled'],
    ['enabled with no keys', true, [], 'DeepSeek has no valid credentials'],
    ['enabled with only disabled keys', true, [{ id: 'k1', isEnabled: false }], 'DeepSeek has no valid credentials']
  ])(
    'rejects a configured provider that is %s without sending or double-reporting',
    async (_, isEnabled, apiKeys, reason) => {
      const provider = makeProvider({ id: 'deepseek', name: 'DeepSeek', isEnabled, apiKeys })
      const model = makeChatModel(provider.id)
      useCatalog([provider], [model])
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', model.id)

      await autoName()
      expect(mocks.broadcastToType).toHaveBeenCalledExactlyOnceWith(WindowType.Main, 'ai.topic.naming_failed', {
        message: expect.stringContaining(reason + '. Open Settings → Model Services')
      })
      expect(mocks.updateTopic).not.toHaveBeenCalled()

      await expect(createService().generateManualTitle(manualInput)).rejects.toThrow(
        reason + '. Open Settings → Model Services'
      )
      expect(mocks.broadcastToType).toHaveBeenCalledOnce()
      expect(mocks.generateText).not.toHaveBeenCalled()
      expect(mocks.resolveApiKey).not.toHaveBeenCalled()
    }
  )

  it('names the missing provider in the error and propagates unexpected database failures', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'removed::chat')
    useCatalog([], [])
    await expect(createService().generateManualTitle(manualInput)).rejects.toThrow(
      'model service removed is unavailable'
    )
    const databaseError = new Error('database is busy')
    mocks.getProviderByProviderId.mockImplementationOnce(() => {
      throw databaseError
    })
    await expect(createService().generateManualTitle(manualInput)).rejects.toBe(databaseError)
    expect(mocks.generateText).not.toHaveBeenCalled()
  })

  it.each(['key-backed', 'keyless local'])(
    'scans for the only usable %s chat model when the managed secret is missing',
    async (kind) => {
      vi.stubEnv('MAIN_VITE_CHERRYAI_CLIENT_SECRET', '')
      const provider = makeProvider({
        id: 'fallback',
        apiKeys: kind === 'key-backed' ? enabledKeys : [],
        authOptional: kind === 'keyless local'
      })
      const disabled = makeChatModel(provider.id, 'disabled', { isEnabled: false })
      const embedding = makeChatModel(provider.id, 'embedding', { capabilities: [MODEL_CAPABILITY.EMBEDDING] })
      const image = makeChatModel(provider.id, 'image', { capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION] })
      const available = makeChatModel(provider.id, 'good', { name: 'Working chat' })
      useCatalog([managedProvider, provider], [managedModel, disabled, embedding, image, available])
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', disabled.id)

      await autoName()
      expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', {
        name: 'Generated Title',
        isNameManuallyEdited: false
      })
      MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', false)
      await expect(createService().generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
      expect(
        mocks.generateText.mock.calls.map(([request]) => [request.uniqueModelId, request.requestOptions.maxRetries])
      ).toEqual([
        [available.id, 0],
        [available.id, 0]
      ])
      expect(mocks.generateText.mock.lastCall?.[0].system).toBe('Title using Working chat')
    }
  )

  it('reselects and expands the original template when the provider is disabled while manual expansion yields', async () => {
    const primary = makeProvider({ id: 'first', apiKeys: enabledKeys })
    const firstModel = makeChatModel(primary.id, 'chat', { name: 'First model' })
    useCatalog([primary, managedProvider], [firstModel, managedModel])
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', firstModel.id)

    const title = createService().generateManualTitle(manualInput)
    primary.isEnabled = false

    await expect(title).resolves.toEqual({ text: 'Generated Title' })
    expect(mocks.generateText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        uniqueModelId: managedModel.id,
        system: 'Title using Qwen'
      })
    )
  })

  it.each(['openai-codex', 'grok-cli', 'custom-oauth'])('admits only usable OAuth sessions for %s', async (id) => {
    const provider = makeProvider({ id, authMethods: ['oauth'], apiKeys: enabledKeys })
    const model = makeChatModel(id)
    useCatalog([provider], [model])
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', model.id)
    const expired = Date.now() - 1000
    const invalid = [{}, { refreshToken: 'refresh' }, { accessToken: 'access', expiresAt: expired }]
    for (const tokens of invalid) {
      mocks.getAuthConfig.mockReturnValue({ type: 'oauth', clientId: 'fixture', ...tokens })
      await expect(createService().generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    }
    expect(mocks.generateText).not.toHaveBeenCalled()
    for (const tokens of [
      { accessToken: 'access' },
      { accessToken: 'access', expiresAt: Date.now() + 10_000, refreshToken: 'refresh' }
    ]) {
      mocks.getAuthConfig.mockReturnValue({ type: 'oauth', clientId: 'fixture', ...tokens })
      await expect(createService().generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    }
    expect(mocks.generateText.mock.calls.map(([request]) => request.uniqueModelId)).toEqual([model.id, model.id])
    expect(mocks.resolveApiKey).not.toHaveBeenCalled()
  })

  it('checks the Copilot token file source independently of stale key and login flags', async () => {
    const provider = makeProvider({ id: 'copilot', apiKeys: enabledKeys, settings: { isAuthed: true } })
    const model = makeChatModel(provider.id)
    useCatalog([provider], [model])
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', model.id)
    await expect(createService().generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    expect(mocks.generateText).not.toHaveBeenCalled()

    provider.apiKeys = []
    provider.settings.isAuthed = false
    mocks.hasStoredToken.mockResolvedValue(true)
    await expect(createService().generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    expect(mocks.generateText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ uniqueModelId: model.id }))
  })

  it.each([
    ['Gemini', 'google-vertex', 'gemini-2.5-pro', true],
    ['Anthropic endpoint', 'google-vertex-anthropic', 'chat', false],
    ['Claude model ID', 'google-vertex', 'claude-sonnet', false],
    ['MaaS', 'google-vertex', 'publisher/chat-maas', false]
  ] as const)('checks inherited Vertex credentials for %s', async (_, adapterFamily, apiModelId, allowsApiKey) => {
    for (const key of [
      'GOOGLE_VERTEX_API_KEY',
      'GOOGLE_VERTEX_PROJECT',
      'GOOGLE_VERTEX_LOCATION',
      'GOOGLE_CLIENT_EMAIL',
      'GOOGLE_PRIVATE_KEY'
    ]) {
      vi.stubEnv(key, '')
    }
    const endpoint = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    const provider = makeProvider({
      id: 'custom-vertex',
      presetProviderId: 'vertexai',
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { adapterFamily } }
    })
    const model = makeChatModel(provider.id, apiModelId)
    useCatalog([provider], [model])
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', model.id)
    const emptyAuth: AuthConfig = { type: 'iam-gcp', project: '', location: '' }
    const service = createService()
    mocks.getAuthConfig.mockReturnValue(emptyAuth)
    await expect(service.generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    expect(mocks.generateText).not.toHaveBeenCalled()

    vi.stubEnv('GOOGLE_VERTEX_API_KEY', 'fixture')
    if (allowsApiKey) {
      await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    } else {
      await expect(service.generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    }
    vi.stubEnv('GOOGLE_VERTEX_API_KEY', '')
    vi.stubEnv('GOOGLE_VERTEX_PROJECT', 'project')
    vi.stubEnv('GOOGLE_VERTEX_LOCATION', 'location')
    vi.stubEnv('GOOGLE_CLIENT_EMAIL', 'fixture@example.test')
    vi.stubEnv('GOOGLE_PRIVATE_KEY', 'fixture-key')
    await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })

    mocks.getAuthConfig.mockReturnValue({ ...emptyAuth, credentials: {} })
    await expect(service.generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    mocks.getAuthConfig.mockReturnValue({
      ...emptyAuth,
      credentials: { client_email: 123, private_key: 'fixture-key' }
    })
    await expect(service.generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    mocks.getAuthConfig.mockReturnValue({
      ...emptyAuth,
      project: 'direct-project',
      location: 'direct-location',
      credentials: { client_email: 'fixture@example.test', private_key: 'fixture-key' }
    })
    await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    expect(mocks.generateText.mock.calls.map(([request]) => request.uniqueModelId)).toEqual(
      Array.from({ length: allowsApiKey ? 3 : 2 }, () => model.id)
    )
  })

  describe('Vertex naming with a blank saved location', () => {
    beforeEach(() => {
      vi.stubEnv('MAIN_VITE_CHERRYAI_CLIENT_SECRET', undefined)
      vi.stubEnv('GOOGLE_VERTEX_API_KEY', undefined)
      vi.stubEnv('GOOGLE_VERTEX_PROJECT', undefined)
    })

    function useVertexCatalog(
      adapterFamily: 'google-vertex' | 'google-vertex-anthropic',
      apiModelId: string,
      baseUrl: string | undefined,
      project: string
    ) {
      const endpoint = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      const vertex = makeProvider({
        id: 'vertex',
        authType: 'iam-gcp',
        defaultChatEndpoint: endpoint,
        endpointConfigs: { [endpoint]: { adapterFamily, baseUrl } }
      })
      const fallback = makeProvider({ id: 'fallback', apiKeys: enabledKeys })
      const vertexModel = makeChatModel(vertex.id, apiModelId)
      const fallbackModel = makeChatModel(fallback.id)
      useCatalog([vertex, fallback], [vertexModel, fallbackModel])
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', vertexModel.id)
      const auth: AuthConfig = {
        type: 'iam-gcp',
        project,
        location: '',
        credentials: { client_email: 'fixture@example.test', private_key: 'fixture-key' }
      }
      mocks.getAuthConfig.mockReturnValue(auth)
      return { vertexModel, fallbackModel }
    }

    it('selects Vertex MaaS on a bare official host only when GOOGLE_VERTEX_LOCATION is unset (not empty)', async () => {
      const { vertexModel: maasModel, fallbackModel } = useVertexCatalog(
        'google-vertex',
        'meta/llama-4-maas',
        'https://aiplatform.googleapis.com',
        'direct-project'
      )
      const service = createService()

      vi.stubEnv('GOOGLE_VERTEX_LOCATION', undefined)
      await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
      vi.stubEnv('GOOGLE_VERTEX_LOCATION', '')
      await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })

      expect(mocks.generateText.mock.calls.map(([request]) => request.uniqueModelId)).toEqual([
        maasModel.id,
        fallbackModel.id
      ])
    })

    it.each([
      [
        'selects Vertex MaaS on the default endpoint when GOOGLE_VERTEX_LOCATION is unset',
        'google-vertex',
        'meta/llama-4-maas',
        undefined,
        'direct-project',
        undefined,
        true
      ],
      [
        'skips Vertex MaaS when GOOGLE_VERTEX_LOCATION is whitespace-only',
        'google-vertex',
        'meta/llama-4-maas',
        undefined,
        'direct-project',
        '   ',
        false
      ],
      [
        'skips Vertex MaaS on an explicit custom baseUrl when location is blank',
        'google-vertex',
        'meta/llama-4-maas',
        'https://proxy.example.com/v1',
        'direct-project',
        undefined,
        false
      ],
      [
        'skips plain Vertex Gemini when location is blank and env is unset',
        'google-vertex',
        'gemini-2.5-pro',
        undefined,
        'direct-project',
        undefined,
        false
      ],
      [
        'skips google-vertex-anthropic even for a MaaS-shaped model id without location',
        'google-vertex-anthropic',
        'meta/llama-4-maas',
        undefined,
        'direct-project',
        undefined,
        false
      ],
      [
        'skips claude-prefixed MaaS-shaped model id without location',
        'google-vertex',
        'claude/test-maas',
        undefined,
        'direct-project',
        undefined,
        false
      ],
      [
        'skips Vertex MaaS when project is missing even if location defaults to global',
        'google-vertex',
        'meta/llama-4-maas',
        undefined,
        '',
        undefined,
        false
      ]
    ] as const)('%s', async (_, adapterFamily, apiModelId, baseUrl, project, envLocation, selectsVertex) => {
      vi.stubEnv('GOOGLE_VERTEX_LOCATION', envLocation)
      const { vertexModel, fallbackModel } = useVertexCatalog(adapterFamily, apiModelId, baseUrl, project)

      await expect(createService().generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
      expect(mocks.generateText).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ uniqueModelId: selectsVertex ? vertexModel.id : fallbackModel.id })
      )
    })
  })

  it('separates inherited Bedrock IAM and API-key credentials', async () => {
    for (const key of ['AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_BEARER_TOKEN_BEDROCK']) {
      vi.stubEnv(key, '')
    }
    const endpoint = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    const provider = makeProvider({
      id: 'custom-bedrock',
      presetProviderId: 'aws-bedrock',
      apiKeys: enabledKeys,
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { adapterFamily: 'bedrock' } }
    })
    const model = makeChatModel(provider.id)
    useCatalog([provider], [model])
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', model.id)
    const service = createService()
    const regionOnly: AuthConfig = { type: 'iam-aws', region: 'us-east-1' }
    mocks.getAuthConfig.mockReturnValue(regionOnly)
    await expect(service.generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    expect(mocks.generateText).not.toHaveBeenCalled()

    mocks.getAuthConfig.mockReturnValue({ ...regionOnly, accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret' })
    await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    mocks.getAuthConfig.mockReturnValue(regionOnly)
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'fixture-bearer')
    await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', '')

    provider.apiKeys = []
    mocks.getAuthConfig.mockReturnValue({ type: 'api-key-aws', region: 'us-east-1' })
    await expect(service.generateManualTitle(manualInput)).rejects.toThrow('no valid credentials')
    provider.apiKeys = enabledKeys
    await expect(service.generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    expect(mocks.generateText.mock.calls.map(([request]) => request.uniqueModelId)).toEqual([
      model.id,
      model.id,
      model.id
    ])
  })

  it.each([
    ['B1-gate skips custom SigV4 with AWS_REGION unset', 'iam-aws', true, undefined, false],
    ['B1-gate selects custom SigV4 with AWS_REGION explicitly empty', 'iam-aws', true, '', true],
    ['B1-gate skips custom SigV4 with AWS_REGION whitespace only', 'iam-aws', true, '   ', false],
    ['B5 skips API-key auth on the default endpoint without a region', 'api-key-aws', false, undefined, false],
    ['B7 selects API-key auth on a custom endpoint without a region', 'api-key-aws', true, undefined, true]
  ] as const)('%s', async (_, type, customEndpoint, envRegion, selectsBedrock) => {
    vi.stubEnv('AWS_REGION', envRegion)
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', undefined)
    vi.stubEnv('AWS_ACCESS_KEY_ID', undefined)
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', undefined)
    vi.stubEnv('MAIN_VITE_CHERRYAI_CLIENT_SECRET', undefined)
    const auth: AuthConfig =
      type === 'iam-aws'
        ? { type, region: '', accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret' }
        : { type, region: '' }
    mocks.getAuthConfig.mockReturnValue(auth)

    const endpoint = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    const bedrock = makeProvider({
      id: 'custom-bedrock',
      presetProviderId: 'aws-bedrock',
      apiKeys: type === 'api-key-aws' ? enabledKeys : [],
      defaultChatEndpoint: endpoint,
      endpointConfigs: {
        [endpoint]: {
          adapterFamily: 'bedrock',
          baseUrl: customEndpoint ? 'https://bedrock-proxy.example.com' : undefined
        }
      }
    })
    const fallback = makeProvider({ id: 'fallback', apiKeys: enabledKeys })
    const bedrockModel = makeChatModel(bedrock.id)
    const fallbackModel = makeChatModel(fallback.id)
    useCatalog([bedrock, fallback], [bedrockModel, fallbackModel])
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', bedrockModel.id)

    await expect(createService().generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    expect(mocks.generateText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ uniqueModelId: selectsBedrock ? bedrockModel.id : fallbackModel.id })
    )
  })

  it.each(['agent-only model', 'exhausted quota', 'selectable model'])(
    'uses the signed-in Cherry Cloud model receipt for a %s',
    async (availability) => {
      const provider = makeProvider({ id: 'cherryai-subscription' })
      const model = makeChatModel(provider.id)
      useCatalog([provider], [model])
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', model.id)
      mocks.getAccountReceipt.mockReturnValue({
        status: { phase: 'signed-in' },
        models: {
          freshness: 'fresh',
          value: {
            availableModelIds: { agent: [model.id], general: availability === 'agent-only model' ? [] : [model.id] },
            quotaExhaustedModelIds: availability === 'exhausted quota' ? [model.id] : []
          }
        }
      })
      if (availability === 'selectable model') {
        await expect(createService().generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
        expect(mocks.generateText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ uniqueModelId: model.id }))
      } else {
        await expect(createService().generateManualTitle(manualInput)).rejects.toThrow('No model is available')
        expect(mocks.generateText).not.toHaveBeenCalled()
      }
      expect(mocks.getCloudStatus).not.toHaveBeenCalled()
      expect(mocks.syncEntitledModelsIfStale).not.toHaveBeenCalled()
    }
  )

  it.each([
    new ModelUnavailableError('Guest entitlement unavailable'),
    new OAuthAuthenticationRequiredError('cherryai-subscription')
  ])('continues after a runtime %s once per candidate and keeps the last real error', async (failure) => {
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET', 'guest-secret')
    const provider = makeProvider({ id: 'cherryai-subscription' })
    const model = makeChatModel(provider.id)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', model.id)
    mocks.getAccountReceipt.mockReturnValue({ status: { phase: 'signed-out' }, models: { freshness: 'unknown' } })
    useCatalog([provider, managedProvider], [model, managedModel])
    mocks.generateText.mockRejectedValueOnce(failure)
    await expect(createService().generateManualTitle(manualInput)).resolves.toEqual({ text: 'Generated Title' })
    expect(mocks.generateText.mock.calls.map(([request]) => request.uniqueModelId)).toEqual([model.id, managedModel.id])

    useCatalog([provider], [model])
    mocks.generateText.mockClear().mockRejectedValueOnce(failure)
    await expect(createService().generateManualTitle(manualInput)).rejects.toBe(failure)
    expect(mocks.generateText.mock.calls.map(([request]) => request.uniqueModelId)).toEqual([model.id])
  })

  it('stops on an upstream error even with a usable fallback', async () => {
    const failure = new Error('Invalid signature')
    mocks.generateText.mockRejectedValueOnce(failure)
    await expect(createService().generateManualTitle(manualInput)).rejects.toBe(failure)
    expect(mocks.generateText).toHaveBeenCalledOnce()
    expect(mocks.broadcastToType).not.toHaveBeenCalled()
  })

  it('uses the quick assistant model for normal chat summary naming', async () => {
    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation: { id: 'topic-1', topicId: 'topic-1' },
        uniqueModelId: 'openai::gpt-4o-mini',
        // Naming must keep working for a signed-out user on the built-in free model.
        utilityTask: true
      })
    )
    // A naming request must never carry the assistant id — buildAgentParams would
    // otherwise attach the assistant's tool configuration (MCP / web search /
    // knowledge bases) onto the throwaway title request.
    expect(mocks.generateText.mock.calls[0][0]).not.toHaveProperty('assistantId')
    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.topic.auto_renamed', { topicId: 'topic-1' })
  })

  it('requests a title in the language selected in system settings', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining('Chinese (Simplified)')
      })
    )
  })

  it('follows the system locale when app.language is null', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', null)
    vi.mocked(app.getLocale).mockReturnValueOnce('zh-CN')

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining('Chinese (Simplified)')
      })
    )
  })

  it('sends a naming-failed toast event to the main window when summary generation throws', async () => {
    mocks.generateText.mockRejectedValue(new Error('Invalid signature'))

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcastToType).toHaveBeenCalledWith(WindowType.Main, 'ai.topic.naming_failed', {
      message: 'Invalid signature'
    })
  })

  it('includes the provider response reason in the automatic naming failure toast', async () => {
    const reason = 'The selected model is overloaded'
    mocks.generateText.mockRejectedValueOnce(
      new APICallError({
        message: '{"error":"Service unavailable"}',
        url: 'https://example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 503,
        responseBody: JSON.stringify({ error: { message: reason } })
      })
    )

    await autoName()

    expect(mocks.broadcastToType).toHaveBeenCalledExactlyOnceWith(WindowType.Main, 'ai.topic.naming_failed', {
      message: expect.stringContaining(reason)
    })
  })

  it('uses the chat default model when the quick model preference is empty', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', null)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'anthropic::claude-3-haiku')

    await createService().maybeRenameFromConversationSummary('topic-1', undefined, 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: 'anthropic::claude-3-haiku'
      })
    )
    expect(mocks.generateText.mock.calls[0][0]).not.toHaveProperty('assistantId')
  })

  it('falls back to the managed CherryAI default when the quick model preference is invalid', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'bad-value')
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'anthropic::claude-3-haiku')

    await createService().maybeRenameFromConversationSummary('topic-1', undefined, 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
      })
    )
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Quick assistant model is not usable for topic naming; falling back to managed CherryAI default',
      { configured: 'bad-value' }
    )
    expect(mocks.listProviders).not.toHaveBeenCalled()
  })

  it('falls back to the managed CherryAI default when the quick model no longer exists', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'ghost::missing')
    useCatalog([makeProvider({ id: 'ghost', apiKeys: enabledKeys }), managedProvider], [managedModel])

    await createService().maybeRenameFromConversationSummary('topic-1', undefined, 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.getModelByKey).toHaveBeenCalledWith('ghost', 'missing')
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
      })
    )
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Quick assistant model is not usable for topic naming; falling back to managed CherryAI default',
      { configured: 'ghost::missing' }
    )
  })

  it('uses the quick assistant model for agent session summary naming', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation: { id: 'session-1', topicId: 'session-1' },
        uniqueModelId: 'openai::gpt-4o-mini'
      })
    )
    expect(mocks.generateText.mock.calls[0][0]).not.toHaveProperty('assistantId')
    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it.each(['agent:main:acp-bridge:uuid', 'acp-bridge:uuid', '[Working directory: ~/project…'])(
    'replaces technical titles without overriding manual names: %s',
    (name) => {
      mocks.getAgent.mockReturnValue({ localRuntime: { presetId: 'openclaw' } })
      for (const manual of [false, true]) {
        mocks.updateSession.mockClear()
        mocks.getSession.mockReturnValue({ id: 'session-1', agentId: 'agent-1', name, isNameManuallyEdited: manual })
        createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'Explain this project')
        if (manual) expect(mocks.updateSession).not.toHaveBeenCalled()
        else
          expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
            name: 'Explain this project',
            isNameManuallyEdited: false
          })
      }
    }
  )

  it('preserves an ACP title from a custom agent even when it looks like an OpenClaw bridge title', () => {
    mocks.getAgent.mockReturnValue({ localRuntime: { executableOverride: '/custom/acp' } })
    mocks.getSession.mockReturnValue({ id: 'session-1', agentId: 'agent-1', name: 'acp-bridge:my-task' })
    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'Inspect the workspace')
    expect(mocks.updateSession).not.toHaveBeenCalled()
  })

  it('renames default unnamed agent sessions from the first user message without generating a summary', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: '未命名',
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockReturnValue({ id: 'session-1' })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'Inspect the renderer startup')

    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Inspect the renderer startup',
      isNameManuallyEdited: false
    })
    expect(mocks.broadcast).toHaveBeenCalledWith('ai.agent.session.auto_renamed', { sessionId: 'session-1' })
  })

  it('names a topic from the first user message when conversation auto naming is disabled', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', false)

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', {
      name: 'Hello there',
      isNameManuallyEdited: false
    })
    expect(mocks.generateText).not.toHaveBeenCalled()
  })

  it('names an agent session from the first user message when conversation auto naming is disabled', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', false)
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'First user text',
      isNameManuallyEdited: false
    })
    expect(mocks.generateText).not.toHaveBeenCalled()
  })

  it.each(unnamedTranslations)('recognizes localized default agent session name "%s"', async (name) => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name,
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockReturnValue({ id: 'session-1' })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'First user text',
      isNameManuallyEdited: false
    })
  })

  it('does not first-message rename a topic after a manual rename race', async () => {
    mocks.getTopic
      .mockReturnValueOnce({
        id: 'topic-1',
        name: '',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'topic-1',
        name: 'Manual Topic',
        isNameManuallyEdited: true
      })
    mocks.getMessageById.mockReturnValue({
      id: 'message-1',
      role: 'user',
      data: { parts: [{ type: 'text', text: 'First user text' }] }
    })

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not summary-rename a topic after a manual rename race', async () => {
    mocks.getTopic
      .mockReturnValueOnce({
        id: 'topic-1',
        name: 'Hello there',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'topic-1',
        name: 'Manual Topic',
        isNameManuallyEdited: true
      })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not first-message rename a topic that already has a real title', async () => {
    mocks.getTopic.mockReturnValue({
      id: 'topic-1',
      name: 'Existing Title',
      isNameManuallyEdited: false
    })

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('allows summary rename while the topic still has the first-message temporary title', async () => {
    mocks.getTopic.mockReturnValue({
      id: 'topic-1',
      name: 'Hello there',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it('does not summary-rename a topic that already has a generated title', async () => {
    mocks.getTopic.mockReturnValue({
      id: 'topic-1',
      name: 'Generated Title',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateTopic).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('extracts first-message agent session names from message data', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: '未命名',
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockReturnValue({ id: 'session-1' })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', {
      parts: [
        { type: 'text', text: '  Inspect renderer startup  ' },
        { type: 'file', url: 'file://trace.log', mediaType: 'text/plain' },
        { type: 'text', text: 'suggest fixes' }
      ]
    } as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Inspect renderer startup suggest fixes',
      isNameManuallyEdited: false
    })
  })

  it('does not first-message rename an agent session after a manual rename race', async () => {
    mocks.getSession
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: '未命名',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'Manual Session',
        isNameManuallyEdited: true
      })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('isolates first-message agent session rename failures', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: '未命名',
      isNameManuallyEdited: false
    })
    mocks.updateSession.mockImplementation(() => {
      throw new Error('write failed')
    })

    expect(createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')).toBeUndefined()

    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Failed to auto-rename agent session from first user message',
      expect.objectContaining({
        sessionId: 'session-1',
        error: expect.any(Error)
      })
    )
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('logs read failures before skipping first-message agent session rename', async () => {
    const error = new Error('read failed')
    mocks.getSession.mockImplementation(() => {
      throw error
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'First user text')

    expect(mockMainLoggerService.debug).toHaveBeenCalledWith('Failed to read agent session for auto-rename', {
      sessionId: 'session-1',
      phase: 'initial',
      error
    })
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not first-message rename an agent session that already has a real title', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'Release planning',
      isNameManuallyEdited: true
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', 'New user text')

    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('does not summary-rename agent sessions that already have a real title', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'Release planning',
      isNameManuallyEdited: true
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.generateText).not.toHaveBeenCalled()
    expect(mocks.updateSession).not.toHaveBeenCalled()
  })

  it('allows summary rename after the first-message temporary agent session title', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'User request',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it('allows summary rename after first-message extraction and summary extraction see the same message data', async () => {
    const userMessageData = {
      parts: [
        { type: 'text', text: '  first line  ' },
        { type: 'text', text: 'second line' }
      ]
    }
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    createService().maybeRenameAgentSessionFromFirstUserMessage('session-1', userMessageData as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'first line second line',
      isNameManuallyEdited: false
    })

    vi.clearAllMocks()
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'first line second line',
      isNameManuallyEdited: false
    })
    mocks.generateText.mockResolvedValue({ text: 'Generated Title' })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', '  first line  \nsecond line', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.updateSession).toHaveBeenCalledWith('session-1', {
      name: 'Generated Title',
      isNameManuallyEdited: false
    })
  })

  it('does not summary-rename an agent session after a manual rename race', async () => {
    mocks.getSession
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'User request',
        isNameManuallyEdited: false
      })
      .mockReturnValueOnce({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'Manual Session',
        isNameManuallyEdited: true
      })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.generateText).toHaveBeenCalledOnce()

    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })

  it('falls back when the quick model points to an external-CLI (agent-only) provider', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'claude-code::haiku')
    useCatalog(
      [makeProvider({ id: 'claude-code', authMethods: ['external-cli'] }), managedProvider],
      [makeChatModel('claude-code', 'haiku'), managedModel]
    )
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'common.unnamed',
      isNameManuallyEdited: false
    })

    await createService().maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Agent response' }]
    } as never)

    expect(mocks.getModelByKey).not.toHaveBeenCalledWith('claude-code', 'haiku')
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
      })
    )
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Quick assistant model is not usable for topic naming; falling back to managed CherryAI default',
      { configured: 'claude-code::haiku' }
    )
  })

  it('uses an oauth login-based quick model (e.g. Codex/Grok) for topic naming', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'openai-codex::gpt-5')
    useCatalog(
      [makeProvider({ id: 'openai-codex', authMethods: ['oauth'] }), managedProvider],
      [makeChatModel('openai-codex', 'gpt-5'), managedModel]
    )
    mocks.getAuthConfig.mockReturnValue({ type: 'oauth', accessToken: 'fixture-token' })

    await createService().maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Assistant response' }]
    } as never)

    expect(mocks.getModelByKey).toHaveBeenCalledWith('openai-codex', 'gpt-5')
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: 'openai-codex::gpt-5'
      })
    )
  })

  it('does not persist a lone surrogate when the first-message title cut lands inside an emoji', () => {
    // CJK text carries no spaces, so first-message naming falls back to a hard
    // length cut at 50 chars. Place an emoji straddling that boundary: the 49
    // CJK chars fill indices 0-48, and the emoji's high/low surrogate halves sit
    // at indices 49/50. A naive slice(0, 50) keeps the high half but drops its
    // low partner, leaving a lone surrogate (renders as the replacement glyph).
    const longText = '字'.repeat(49) + '😀' + '文'.repeat(20)
    mocks.getMessageById.mockReturnValue({
      id: 'message-1',
      role: 'user',
      data: { parts: [{ type: 'text', text: longText }] }
    })

    createService().maybeRenameFromFirstUserMessage('topic-1', 'message-1')

    expect(mocks.updateTopic).toHaveBeenCalledTimes(1)
    const renamedTo = mocks.updateTopic.mock.calls[0][1] as { name: string }
    // A lone surrogate is a high surrogate with no following low one (or a low
    // surrogate with no preceding high one) — exactly what a mid-pair cut leaves.
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    expect(LONE_SURROGATE.test(renamedTo.name)).toBe(false)
  })

  describe('inFlightWrites registry', () => {
    // Entries self-remove a couple of microtasks after their promise settles
    // (trackNamingWrite chains `.catch().finally()` off the returned promise).
    const flushSettles = () => new Promise((resolve) => setImmediate(resolve))

    beforeEach(async () => {
      // Let deletion chains from earlier tests land before asserting absolute sizes —
      // the registry is module-level, shared across service instances.
      await flushSettles()
    })

    it('maybeRenameAgentSession registers synchronously and self-removes on settle', async () => {
      mocks.getSession.mockReturnValue({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'common.unnamed',
        isNameManuallyEdited: false
      })
      const service = createService()

      const pending = service.maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Agent response' }]
      } as never)

      // Registered at method entry, before any await — a detached spawn is
      // captured before its caller's promise resolves.
      expect(service.inFlightWrites().size).toBe(1)

      await pending
      await flushSettles()
      expect(service.inFlightWrites().size).toBe(0)
    })

    it('maybeRenameFromConversationSummary tracks pending topic writes until they settle', async () => {
      const service = createService()

      const pending = service.maybeRenameFromConversationSummary('topic-1', 'assistant-1', 'message-1', {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Assistant response' }]
      } as never)

      expect(service.inFlightWrites().size).toBe(1)

      await pending
      await flushSettles()
      expect(service.inFlightWrites().size).toBe(0)
    })

    it('removes the entry and resolves even when the rename path no-ops', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('topic.naming.enabled', false)
      const service = createService()

      const pending = service.maybeRenameAgentSession('agent-1', 'session-1', 'User request', {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Agent response' }]
      } as never)

      // Even the disabled early return was registered first…
      expect(service.inFlightWrites().size).toBe(1)
      // …and the wrapper never rejects.
      await expect(pending).resolves.toBeUndefined()
      await flushSettles()
      expect(service.inFlightWrites().size).toBe(0)
      expect(mocks.generateText).not.toHaveBeenCalled()
    })
  })
})
