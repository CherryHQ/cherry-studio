// Load the sibling so it self-registers in the data-service registry (prod loads it via its DataApi handler).
import '@data/services/ProviderRegistryService'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { ProviderModelOverrideSchema } from '@cherrystudio/provider-registry'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { resolveSdkConfig } from '@main/ai/provider/sdkConfig'
import { ErrorCode } from '@shared/data/api/errors'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { ProviderSchema } from '@shared/data/types/provider'

import providerModels from '../../../../../packages/provider-registry/data/provider-models.json'

vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))

// Stub the registry loader with CherryIN plus a future `my-relay` preset.
// `google-generate-content` is deliberately present for CherryIN but ABSENT
// from the persisted rows below — modelling an install seeded before the
// registry gained that endpoint (#17096). `my-relay` models a later registry
// id collision with an already-persisted fully custom provider.
vi.mock('@cherrystudio/provider-registry/node', async () => {
  const { default: registry } = await import('../../../../../packages/provider-registry/data/providers.json')
  class RegistryLoader {
    loadProviders() {
      return [
        ...registry.providers.filter(({ id }) => ['grok', 'huggingface', 'ollama', 'openai'].includes(id)),
        {
          id: 'cherryin',
          endpointConfigs: {
            'openai-chat-completions': {
              adapterFamily: 'cherryin',
              baseUrl: 'https://open.cherryin.net',
              modelsApiUrls: { default: 'https://open.cherryin.net/v1/models' }
            },
            'openai-responses': { adapterFamily: 'cherryin', baseUrl: 'https://open.cherryin.net' },
            'google-generate-content': { adapterFamily: 'cherryin', baseUrl: 'https://open.cherryin.net' }
          },
          defaultChatEndpoint: 'openai-chat-completions',
          reportsActualCost: false,
          reportedCostCurrency: 'USD',
          availableInEditions: ['global', 'cn']
        },
        {
          id: 'my-relay',
          description: 'Future registry provider',
          supplementModelsFromRegistry: true,
          endpointConfigs: {
            'openai-chat-completions': {
              adapterFamily: 'future-registry',
              baseUrl: 'https://registry.example/v1',
              modelsApiUrls: { default: 'https://registry.example/v1/models' }
            }
          },
          defaultChatEndpoint: 'openai-chat-completions'
        }
      ]
    }
    loadModels() {
      return []
    }
    loadProviderModels() {
      return []
    }
    findModel() {
      return null
    }
    findOverride() {
      return null
    }
  }
  return { RegistryLoader }
})

describe('ProviderService read-time registry merge (#17096)', () => {
  const dbh = setupTestDatabase({ vault: true })
  const grokImageOverride = ProviderModelOverrideSchema.parse(
    providerModels.overrides.find(
      ({ providerId, modelId }) => providerId === 'grok' && modelId === 'grok-imagine-image-2-0'
    )
  )

  it.each([null, ENDPOINT_TYPE.ANTHROPIC_MESSAGES])('resolves a saved Ollama provider with endpoint %s', (endpoint) => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'ollama',
        presetProviderId: 'ollama',
        name: 'Ollama',
        orderKey: 'a0',
        defaultChatEndpoint: endpoint
      })
      .run()

    const provider = providerService.getByProviderId('ollama')
    const model = makeModel({
      id: 'ollama::qwen3.5:4b',
      providerId: 'ollama',
      apiModelId: 'qwen3.5:4b',
      endpointTypes: []
    })
    expect(resolveEffectiveEndpoint(provider, model).endpointType).toBe(endpoint ?? ENDPOINT_TYPE.OLLAMA_CHAT)
  })

  it.each(['grok', 'grok-copy'])(
    'preserves the saved Grok connection without an image URL override on %s',
    (providerId) => {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId,
          presetProviderId: 'grok',
          name: 'Grok',
          orderKey: 'a0',
          defaultChatEndpoint: null,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://xai-proxy.example/v1' },
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://xai-proxy.example/v1' }
          }
        })
        .run()

      const provider = providerService.getByProviderId(providerId)
      const model = makeModel({
        id: `${providerId}::${grokImageOverride.modelId}`,
        providerId,
        apiModelId: grokImageOverride.apiModelId,
        endpointTypes: grokImageOverride.endpointTypes
      })

      expect(resolveEffectiveEndpoint(provider, model)).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
        baseUrl: 'https://xai-proxy.example/v1'
      })
      expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION)).toBe('xai')

      providerService.update(providerId, { endpointConfigs: provider.endpointConfigs })
      const row = dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
      expect(row?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]?.baseUrl).toBeUndefined()

      providerService.update(providerId, {
        endpointConfigs: {
          ...providerService.getByProviderId(providerId).endpointConfigs,
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://updated-proxy.example/v1' }
        }
      })
      expect(resolveEffectiveEndpoint(providerService.getByProviderId(providerId), model)).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
        baseUrl: 'https://updated-proxy.example/v1'
      })
    }
  )

  it.each([
    {
      scenario: 'the default connection',
      endpointConfigs: {},
      defaultChatEndpoint: null,
      expectedBaseUrl: 'https://api.x.ai/v1',
      expectedSdkBaseUrl: 'https://api.x.ai/v1'
    },
    {
      scenario: 'an explicit image destination',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://image-proxy.example/v1' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://chat-proxy.example/v1' }
      },
      defaultChatEndpoint: null,
      expectedBaseUrl: 'https://image-proxy.example/v1',
      expectedSdkBaseUrl: 'https://image-proxy.example/v1'
    },
    {
      scenario: 'the selected Chat proxy with a bare host',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat-proxy.example' }
      },
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      expectedBaseUrl: 'https://chat-proxy.example',
      expectedSdkBaseUrl: 'https://chat-proxy.example/v1'
    },
    {
      scenario: 'the default Responses connection when only Chat has a proxy',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat-proxy.example' }
      },
      defaultChatEndpoint: null,
      expectedBaseUrl: 'https://api.x.ai/v1',
      expectedSdkBaseUrl: 'https://api.x.ai/v1'
    }
  ])(
    'resolves Grok image requests using $scenario',
    async ({ endpointConfigs, defaultChatEndpoint, expectedBaseUrl, expectedSdkBaseUrl }) => {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'grok',
          presetProviderId: 'grok',
          name: 'Grok',
          orderKey: 'a0',
          endpointConfigs,
          defaultChatEndpoint
        })
        .run()

      const provider = providerService.getByProviderId('grok')
      const model = makeModel({
        id: `grok::${grokImageOverride.modelId}`,
        providerId: 'grok',
        apiModelId: grokImageOverride.apiModelId,
        endpointTypes: grokImageOverride.endpointTypes
      })
      const endpoint = resolveEffectiveEndpoint(provider, model)

      expect(endpoint).toMatchObject({ endpointType: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, baseUrl: expectedBaseUrl })
      const { sdkConfig } = await resolveSdkConfig(provider, model, endpoint, 'test-api-key')
      expect(sdkConfig.providerId).toBe('xai')
      expect(sdkConfig.providerSettings).toMatchObject({ baseURL: expectedSdkBaseUrl })
    }
  )

  it('restores OpenAI summary permission for a seed-shaped row with no stored dialect', () => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        orderKey: 'a0'
      })
      .run()

    const provider = providerService.getByProviderId('openai')

    expect(provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_RESPONSES]?.dialect?.reasoningSummary).toBe(true)
  })

  it.each(['huggingface', 'huggingface-copy'])(
    'preserves the saved Responses destination for an unpinned model on %s',
    (providerId) => {
      const baseUrl = 'https://hf-proxy.example/v1'
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId,
          presetProviderId: 'huggingface',
          name: 'Hugging Face',
          orderKey: 'a0',
          defaultChatEndpoint: null,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl } }
        })
        .run()

      const provider = ProviderSchema.parse(providerService.getByProviderId(providerId))
      const model = makeModel({ providerId, apiModelId: 'custom/model', endpointTypes: undefined })

      expect(resolveEffectiveEndpoint(provider, model)).toMatchObject({
        endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
        baseUrl
      })
    }
  )

  it.each([
    { providerId: 'my-relay', presetProviderId: 'my-relay', expected: true },
    { providerId: 'my-relay', presetProviderId: null, expected: undefined },
    { providerId: 'relay-copy', presetProviderId: 'my-relay', expected: true },
    { providerId: 'cherryin', presetProviderId: null, expected: undefined },
    { providerId: 'custom-provider', presetProviderId: null, expected: undefined }
  ])(
    'resolves model-list supplementation for $providerId with preset $presetProviderId',
    ({ providerId, presetProviderId, expected }) => {
      dbh.db.insert(userProviderTable).values({ providerId, presetProviderId, name: providerId, orderKey: 'a0' }).run()

      const provider = ProviderSchema.parse(providerService.getByProviderId(providerId))

      expect(provider.supplementModelsFromRegistry).toBe(expected)
    }
  )

  it.each(['github', 'yi', 'hunyuan', 'tencent-cloud-ti'])(
    'makes retired %s providers and copies unavailable without deleting data',
    async (retiredId) => {
      await dbh.db.insert(userProviderTable).values([
        {
          providerId: retiredId,
          presetProviderId: null,
          name: 'Retired Provider',
          apiKeys: [{ id: `${retiredId}-key`, key: 'secret', isEnabled: true }],
          orderKey: 'a0'
        },
        {
          providerId: `${retiredId}-copy`,
          presetProviderId: retiredId,
          name: 'Retired Provider Copy',
          apiKeys: [{ id: `${retiredId}-copy-key`, key: 'copy-secret', isEnabled: true }],
          orderKey: 'a1'
        },
        {
          providerId: 'custom-relay',
          presetProviderId: null,
          name: 'Custom Relay',
          orderKey: 'a2'
        }
      ])

      const originalRows = dbh.db.select().from(userProviderTable).all()

      expect(providerService.list({}).map((provider) => provider.id)).toEqual(['custom-relay'])
      expect(() => providerService.getByProviderId(retiredId)).toThrowError(
        expect.objectContaining({ code: ErrorCode.NOT_FOUND })
      )
      expect(() => providerService.getByProviderId(`${retiredId}-copy`)).toThrowError(
        expect.objectContaining({ code: ErrorCode.NOT_FOUND })
      )

      for (const { providerId, keyId } of [
        { providerId: retiredId, keyId: `${retiredId}-key` },
        { providerId: `${retiredId}-copy`, keyId: `${retiredId}-copy-key` }
      ]) {
        const operations = [
          () => providerService.assertAvailable(providerId),
          () => providerService.update(providerId, { name: 'Still retired' }),
          () => providerService.resolveApiKey(providerId),
          () => providerService.getApiKeysForRuntime(providerId),
          () => providerService.getAuthConfigForRuntime(providerId),
          () => providerService.addApiKey(providerId, 'new-secret'),
          () =>
            providerService.replaceApiKeys(providerId, [
              { id: 'replacement-key', key: 'replacement-secret', isEnabled: true }
            ]),
          () => providerService.updateApiKey(providerId, keyId, { label: 'updated' }),
          () => providerService.deleteApiKey(providerId, keyId),
          () => providerService.delete(providerId)
        ]

        for (const operation of operations) {
          expect(operation).toThrowError(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
        }
      }
      expect(dbh.db.select().from(userProviderTable).all()).toEqual(originalRows)
    }
  )

  it('surfaces a registry-added endpoint type absent from the persisted row', async () => {
    // Stale seed: only openai-chat persisted; google-generate-content added to
    // the registry after this row was seeded.
    await dbh.db.insert(userProviderTable).values({
      providerId: 'cherryin',
      presetProviderId: 'cherryin',
      name: 'CherryIN',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://open.cherryin.net',
          adapterFamily: 'cherryin'
        }
      },
      orderKey: 'a0'
    })

    const provider = providerService.getByProviderId('cherryin')

    expect(provider.endpointConfigs?.[ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]).toEqual({
      adapterFamily: 'cherryin',
      baseUrl: 'https://open.cherryin.net'
    })
    expect(provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_RESPONSES]).toEqual({
      adapterFamily: 'cherryin',
      baseUrl: 'https://open.cherryin.net'
    })
    // End to end: the resolver no longer falls through to openai-compatible.
    expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)).not.toBe('openai-compatible')
    expect(resolveAiSdkProviderId(provider, ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe('cherryin')
  })

  it('keeps the user-owned baseUrl while refreshing registry-owned fields', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'cherryin',
      presetProviderId: 'cherryin',
      name: 'CherryIN',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://proxy.corp.example/v1', // user override
          adapterFamily: 'stale-family' // stale registry snapshot
        }
      },
      orderKey: 'a0'
    })

    const config = providerService.getByProviderId('cherryin').endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]

    expect(config).toEqual({
      baseUrl: 'https://proxy.corp.example/v1', // row wins
      adapterFamily: 'cherryin', // registry wins
      modelsApiUrls: { default: 'https://open.cherryin.net/v1/models' } // registry wins
    })
  })

  it('keeps explicit custom provenance when a future registry entry reuses the provider id', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'my-relay',
      presetProviderId: null,
      name: 'My Relay',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://relay.example/v1',
          adapterFamily: 'newapi' // migrator-written hint must survive
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://relay.example' // no family → endpoint-type inference
        }
      },
      orderKey: 'a0'
    })

    const provider = providerService.getByProviderId('my-relay')
    const configs = provider.endpointConfigs

    expect(provider.description).toBeUndefined()
    expect(provider.defaultChatEndpoint).toBeUndefined()
    expect(configs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]).toEqual({
      baseUrl: 'https://relay.example/v1',
      adapterFamily: 'newapi'
    })
    expect(configs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]).toEqual({
      baseUrl: 'https://relay.example',
      adapterFamily: 'anthropic'
    })
  })

  it('resolves registry-owned request metadata when the row stores no delta', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'cherryin',
      presetProviderId: 'cherryin',
      name: 'CherryIN',
      orderKey: 'a0'
    })

    const provider = providerService.getByProviderId('cherryin')

    // Registry baseline over app defaults; nothing frozen in the row.
    expect(provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.dialect).toBeUndefined()
    expect(provider.defaultChatEndpoint).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    expect(provider.reportedCostCurrency).toBe('USD')
    expect(provider.availableInEditions).toEqual(['global', 'cn'])
  })

  it('resolves transaction reasoning contexts without decoding unrelated provider fields', () => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'cherryin',
        presetProviderId: 'cherryin',
        name: 'CherryIN',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        orderKey: 'a0'
      })
      .run()
    dbh.sqlite.prepare("UPDATE user_provider SET api_keys = 'invalid-json' WHERE provider_id = ?").run('cherryin')

    const context = dbh.db.transaction((tx) =>
      providerService.getReasoningContextsByProviderIdsTx(tx, ['cherryin']).get('cherryin')
    )

    expect(context).toMatchObject({
      id: 'cherryin',
      presetProviderId: 'cherryin',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    expect(context?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]).toEqual({
      adapterFamily: 'cherryin',
      baseUrl: 'https://open.cherryin.net',
      modelsApiUrls: { default: 'https://open.cherryin.net/v1/models' }
    })
  })

  it('keeps providers absent from the current registry edition-neutral', async () => {
    await dbh.db.insert(userProviderTable).values([
      {
        providerId: 'hyperbolic',
        presetProviderId: 'hyperbolic',
        name: 'Hyperbolic',
        orderKey: 'a0'
      },
      {
        providerId: 'custom-provider',
        presetProviderId: null,
        name: 'Custom Provider',
        orderKey: 'a1'
      }
    ])

    expect(providerService.getByProviderId('hyperbolic').availableInEditions).toBeUndefined()
    expect(providerService.getByProviderId('custom-provider').availableInEditions).toBeUndefined()
  })

  it('persists an endpoint dialect as a delta: deviations stick, registry echoes vanish', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'cherryin',
      presetProviderId: 'cherryin',
      name: 'CherryIN',
      orderKey: 'a0'
    })
    const chat = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS

    // A deviation from the registry (which declares no dialect, so developerRole defaults false).
    providerService.update('cherryin', { endpointConfigs: { [chat]: { dialect: { developerRole: true } } } })
    let [row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'cherryin'))
    expect(row.endpointConfigs?.[chat]?.dialect).toEqual({ developerRole: true })
    expect(providerService.getByProviderId('cherryin').endpointConfigs?.[chat]?.dialect).toEqual({
      developerRole: true
    })

    // Echoing the registry's own value is not an override — the row keeps no dialect.
    providerService.update('cherryin', { endpointConfigs: { [chat]: { dialect: { developerRole: false } } } })
    ;[row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'cherryin'))
    expect(row.endpointConfigs?.[chat]?.dialect).toBeUndefined()
  })

  it('drops a defaultChatEndpoint echo that matches the registry baseline', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'cherryin',
      presetProviderId: 'cherryin',
      name: 'CherryIN',
      orderKey: 'a0'
    })

    // The provider editor echoes the current runtime endpoint while renaming.
    // That baseline value must not become a stored override.
    providerService.update('cherryin', {
      name: 'Renamed CherryIN',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    let [row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'cherryin'))
    expect(row.defaultChatEndpoint).toBeNull()

    // A real user override persists, then disappears again when reset to the
    // registry baseline.
    providerService.update('cherryin', {
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    ;[row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'cherryin'))
    expect(row.defaultChatEndpoint).toBe(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)

    providerService.update('cherryin', {
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })
    ;[row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'cherryin'))
    expect(row.defaultChatEndpoint).toBeNull()
  })

  it('drops endpoint baseUrls that match the registry default on write', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'cherryin',
      presetProviderId: 'cherryin',
      name: 'CherryIN',
      orderKey: 'a0'
    })

    // Renderer echo of the merged snapshot: one registry-default baseUrl, one
    // genuine user override.
    providerService.update('cherryin', {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://open.cherryin.net' },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://proxy.corp.example' }
      }
    })

    const [row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'cherryin'))
    // The registry-default endpoint keeps no URL in the row; its durable revision lives in the
    // revision column, because a pristine registry endpoint is an authoritative configuration too.
    expect(row.endpointConfigs).toEqual({
      [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://proxy.corp.example' },
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {}
    })
    // Every endpoint the provider can reach owns a revision, including the Responses endpoint the
    // registry declares for cherryin and the user never touched.
    expect(row.endpointRevisions).toEqual({
      [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: expect.any(String),
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: expect.any(String),
      [ENDPOINT_TYPE.OPENAI_RESPONSES]: expect.any(String)
    })
    // The runtime still sees both endpoints — the dropped one from the registry.
    const runtime = providerService.getByProviderId('cherryin')
    expect(runtime.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl).toBe('https://open.cherryin.net')
    expect(runtime.endpointConfigs?.[ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]?.baseUrl).toBe('https://proxy.corp.example')
  })

  it('strips legacy registry-only fields before merging', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'cherryin',
      presetProviderId: 'cherryin',
      name: 'CherryIN',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://open.cherryin.net',
          adapterFamily: 'cherryin',
          reasoningFormatType: 'openai-responses'
        }
      } as never,
      orderKey: 'a0'
    })

    const config = providerService.getByProviderId('cherryin').endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    expect(config).not.toHaveProperty('reasoningFormatType')
  })

  it('starts a new endpoint revision when a customized URL is reset to the preset', () => {
    const providerId = 'endpoint-reset-probe'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: 'grok',
        name: 'Probe',
        orderKey: 'a3',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://custom.example/v1' }
        }
      })
      .run()

    const revision = () =>
      dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
        ?.endpointRevisions?.[ENDPOINT_TYPE.OPENAI_RESPONSES]

    providerService.update(providerId, { endpointConfigs: providerService.getByProviderId(providerId).endpointConfigs })
    const customized = revision()
    expect(customized).toEqual(expect.any(String))

    // Reset: echo the preset URL, which the delta reduction drops from the stored override.
    const presetUrl = 'https://api.x.ai/v1'
    providerService.update(providerId, {
      endpointConfigs: {
        ...providerService.getByProviderId(providerId).endpointConfigs,
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: presetUrl }
      }
    })

    const afterReset = revision()
    // Returning to an earlier URL must start a new revision, never revive the customized one.
    expect(afterReset).toEqual(expect.any(String))
    expect(afterReset).not.toBe(customized)
  })

  it('rotates endpoint revisions when the request configuration changes, not when a label does', () => {
    const providerId = 'endpoint-request-config-probe'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: 'Probe',
        orderKey: 'a4',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example/v1' }
        }
      })
      .run()

    const revision = () =>
      dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
        ?.endpointRevisions?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]

    providerService.update(providerId, { endpointConfigs: providerService.getByProviderId(providerId).endpointConfigs })
    const first = revision()
    expect(first).toEqual(expect.any(String))

    // A note is not part of what the probe sends, so evidence stays current.
    providerService.update(providerId, { providerSettings: { notes: 'checked by hand' } })
    expect(revision()).toBe(first)

    // Headers are: the same request now carries something different.
    providerService.update(providerId, { providerSettings: { extraHeaders: { 'X-Trace': 'probe' } } })
    const afterHeaders = revision()
    expect(afterHeaders).toEqual(expect.any(String))
    expect(afterHeaders).not.toBe(first)
  })

  it('rotates endpoint revisions when a vaulted sensitive header value is replaced', () => {
    const providerId = 'endpoint-sensitive-header-probe'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: 'Probe',
        orderKey: 'a6',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example/v1' }
        }
      })
      .run()

    const revision = () =>
      dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
        ?.endpointRevisions?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]

    providerService.update(providerId, { endpointConfigs: providerService.getByProviderId(providerId).endpointConfigs })
    providerService.update(providerId, { providerSettings: { extraHeaders: { Authorization: 'Bearer secret-a' } } })
    const first = revision()
    expect(first).toEqual(expect.any(String))

    // The stored value is a vault ref derived from the provider id and header name, so both secrets
    // store the identical string; only the resolved plaintext shows that the probe now sends another
    // credential.
    providerService.update(providerId, { providerSettings: { extraHeaders: { Authorization: 'Bearer secret-b' } } })
    const second = revision()
    expect(second).toEqual(expect.any(String))
    expect(second).not.toBe(first)

    // Re-saving the same plaintext changes nothing the probe sends, so evidence stays current.
    providerService.update(providerId, { providerSettings: { extraHeaders: { Authorization: 'Bearer secret-b' } } })
    expect(revision()).toBe(second)
  })

  it('rotates the endpoint revision when only the dialect changes', () => {
    const providerId = 'endpoint-dialect-probe'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: 'Probe',
        orderKey: 'a5',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example/v1' }
        }
      })
      .run()

    const revision = () =>
      dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
        ?.endpointRevisions?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]

    providerService.update(providerId, { endpointConfigs: providerService.getByProviderId(providerId).endpointConfigs })
    const first = revision()

    providerService.update(providerId, {
      endpointConfigs: {
        ...providerService.getByProviderId(providerId).endpointConfigs,
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example/v1', dialect: { developerRole: true } }
      }
    })

    const afterDialect = revision()
    expect(afterDialect).toEqual(expect.any(String))
    expect(afterDialect).not.toBe(first)
  })

  it('mints no revision for an endpoint that inherits its URL from another endpoint', () => {
    const providerId = 'endpoint-inherit-probe'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: 'grok',
        name: 'Probe',
        orderKey: 'a2',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example/v1?token=one' }
        }
      })
      .run()

    providerService.update(providerId, { endpointConfigs: providerService.getByProviderId(providerId).endpointConfigs })

    const stored = dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, providerId))
      .get()?.endpointRevisions

    expect(stored?.[ENDPOINT_TYPE.OPENAI_RESPONSES]).toEqual(expect.any(String))
    // The image endpoint owns no URL: it inherits the Responses host at read time, so it must not
    // claim an identity that would survive an edit to the endpoint the URL really comes from.
    expect(stored?.[ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]).toBeUndefined()
  })

  it('keeps an endpoint revision across unrelated edits and rotates it when the URL changes', () => {
    const providerId = 'endpoint-revision-probe'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: 'openai',
        name: 'Probe',
        orderKey: 'a0',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example/v1' }
        }
      })
      .run()

    const storedRevision = () =>
      dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).get()
        ?.endpointRevisions?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]

    // A row written before revisions existed gains one on its first write back.
    expect(storedRevision()).toBeUndefined()
    providerService.update(providerId, { endpointConfigs: providerService.getByProviderId(providerId).endpointConfigs })
    const first = storedRevision()
    expect(first).toEqual(expect.any(String))

    // Echoing the same configuration back - what a renderer PATCH does - keeps it.
    providerService.update(providerId, { endpointConfigs: providerService.getByProviderId(providerId).endpointConfigs })
    expect(storedRevision()).toBe(first)

    // A change to the URL rotates it, including one that only replaces a query credential.
    providerService.update(providerId, {
      endpointConfigs: {
        ...providerService.getByProviderId(providerId).endpointConfigs,
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example/v1?token=rotated' }
      }
    })
    const rotated = storedRevision()
    expect(rotated).toEqual(expect.any(String))
    expect(rotated).not.toBe(first)
  })
})
