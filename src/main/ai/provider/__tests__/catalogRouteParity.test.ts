import { describe, expect, it, vi } from 'vitest'

import { resolveRoute } from '@cherrystudio/model-runtime/route'
import { assemblePortableSdkConfig } from '@cherrystudio/model-runtime/runtime'
import { readProviderRegistry, RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel } from '@data/services/ProviderRegistryService'
import { resolveModelTokenDialect } from '@main/ai/tokens/dialect'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { AuthConfig } from '@shared/data/types/provider'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { dmxapiUsesCustomTransport } from '../custom/dmxapi/dmxapiImageRouting'
import { resolveEffectiveEndpoint, resolveWireModelId } from '../endpoint'

const { resolveApiKeyMock, getAuthConfigMock } = vi.hoisted(() => ({
  resolveApiKeyMock: vi.fn(() => ({
    value: 'sk-parity-test',
    apiKeySelection: { attribution: 'unknown' as const }
  })),
  getAuthConfigMock: vi.fn<(providerId: string) => AuthConfig | null>(() => null)
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: resolveApiKeyMock,
    getAuthConfigForRuntime: getAuthConfigMock,
    getByProviderId: vi.fn()
  }
}))

vi.mock('@main/services/CopilotService', () => ({
  copilotService: {
    getToken: vi.fn(async () => ({ token: 'copilot-parity-token' }))
  }
}))

await import('../factory')
const { providerToAiSdkConfig } = await import('../config')

describe('Catalog routing differential parity (legacy main config.ts vs model-runtime/route resolveRoute)', () => {
  const registry = readProviderRegistry('packages/provider-registry/data/providers.json')
  const loader = new RegistryLoader({
    models: 'packages/provider-registry/data/models.json',
    providers: 'packages/provider-registry/data/providers.json',
    providerModels: 'packages/provider-registry/data/provider-models.json'
  })

  it('matches legacy providerToAiSdkConfig (routeOnly) across every registry preset provider and model', async () => {
    expect(registry.providers.length).toBeGreaterThan(20)
    let checkedPairs = 0

    for (const preset of registry.providers) {
      if (
        preset.authType === 'iam-gcp' ||
        preset.id.includes('vertex') ||
        Object.values(preset.endpointConfigs ?? {}).some(
          (cfg) => cfg?.adapterFamily === 'google-vertex' || cfg?.adapterFamily === 'google-vertex-anthropic'
        )
      ) {
        getAuthConfigMock.mockReturnValue({
          type: 'iam-gcp',
          project: 'test-proj',
          location: 'us-central1'
        })
      } else {
        getAuthConfigMock.mockReturnValue(null)
      }

      const provider = makeProvider({
        id: preset.id,
        presetProviderId: preset.presetProviderId ?? preset.id,
        authType: preset.authType,
        defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined,
        endpointConfigs: preset.endpointConfigs
      })

      // Skip Desktop-only local/managed providers without registry HTTP routes
      if (provider.id === 'cherry-cloud' || provider.id === 'comfyui') continue

      const presetOverrides = loader.getOverridesForProvider(preset.id)
      const models =
        presetOverrides.length > 0
          ? presetOverrides.flatMap((override) => {
              const base = loader.findModel(override.modelId)
              return base ? [mergePresetModel(base, override, preset.id)] : []
            })
          : [
              makeModel({
                id: `${provider.id}::probe-chat-model`,
                providerId: provider.id,
                apiModelId: 'probe-chat-model',
                endpointTypes: preset.defaultChatEndpoint ? [preset.defaultChatEndpoint] : undefined
              })
            ]

      for (const model of models) {
        const legacyEndpoint = resolveEffectiveEndpoint(provider, model)
        const legacyConfig = await providerToAiSdkConfig(provider, model, {
          resolvedEndpoint: legacyEndpoint,
          routeOnly: true
        })
        const legacyWireModelId = resolveWireModelId(model, legacyEndpoint.endpointType)
        const legacyTokenDialect = resolveModelTokenDialect(provider, model)
        const legacyBaseURL =
          (legacyConfig.providerSettings as { baseURL?: string; url?: string }).baseURL ??
          (legacyConfig.providerSettings as { url?: string }).url ??
          ''

        const unified = resolveRoute(provider, model, {
          dmxapiUsesCustomImageTransport: dmxapiUsesCustomTransport
        })
        checkedPairs += 1

        const label = `${provider.id}::${model.apiModelId ?? model.id}`
        expect(unified.endpointType, `${label} endpointType`).toBe(legacyEndpoint.endpointType)
        expect(unified.adapterId, `${label} adapterId`).toBe(legacyConfig.providerId)
        expect(unified.wireModelId, `${label} wireModelId`).toBe(legacyWireModelId)
        expect(unified.baseURL, `${label} baseURL`).toBe(legacyBaseURL)
        expect(unified.endpointPath, `${label} endpointPath`).toBe(legacyConfig.endpoint ?? '')
        expect(unified.tokenDialect, `${label} tokenDialect`).toBe(legacyTokenDialect)
        expect(unified.conversationHeader, `${label} conversationHeader`).toBe(legacyConfig.conversationHeader)

        const legacySdkConfig = assemblePortableSdkConfig({
          provider,
          model,
          resolvedEndpoint: legacyEndpoint,
          config: legacyConfig
        })
        expect(unified.providerOptionsKey, `${label} providerOptionsKey`).toBe(legacySdkConfig.providerOptionsKey)
      }
    }

    expect(checkedPairs).toBeGreaterThan(200)
  })

  it('matches legacy providerToAiSdkConfig across explicit preferredEndpoint overrides for every multi-endpoint provider', async () => {
    const multiEndpointProviders = registry.providers.filter(
      (p) => Object.keys(p.endpointConfigs ?? {}).length >= 2 && p.id !== 'cherry-cloud'
    )
    expect(multiEndpointProviders.length).toBeGreaterThan(5)

    for (const preset of multiEndpointProviders) {
      if (
        preset.authType === 'iam-gcp' ||
        preset.id.includes('vertex') ||
        Object.values(preset.endpointConfigs ?? {}).some(
          (cfg) => cfg?.adapterFamily === 'google-vertex' || cfg?.adapterFamily === 'google-vertex-anthropic'
        )
      ) {
        getAuthConfigMock.mockReturnValue({
          type: 'iam-gcp',
          project: 'test-proj',
          location: 'us-central1'
        })
      } else {
        getAuthConfigMock.mockReturnValue(null)
      }

      const provider = makeProvider({
        id: preset.id,
        presetProviderId: preset.presetProviderId ?? preset.id,
        authType: preset.authType,
        defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined,
        endpointConfigs: preset.endpointConfigs
      })

      for (const ep of [
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        ENDPOINT_TYPE.OPENAI_RESPONSES,
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      ] as EndpointType[]) {
        if (!provider.endpointConfigs?.[ep]) continue
        const model = makeModel({
          id: `${provider.id}::test-multi`,
          providerId: provider.id,
          apiModelId: 'test-multi',
          endpointTypes: [ep]
        })

        const legacyEndpoint = resolveEffectiveEndpoint(provider, model, ep)
        const legacyConfig = await providerToAiSdkConfig(provider, model, {
          resolvedEndpoint: legacyEndpoint,
          routeOnly: true
        })
        const legacyBaseURL =
          (legacyConfig.providerSettings as { baseURL?: string; url?: string }).baseURL ??
          (legacyConfig.providerSettings as { url?: string }).url ??
          ''
        const unified = resolveRoute(provider, model, {
          preferredEndpoint: ep,
          dmxapiUsesCustomImageTransport: dmxapiUsesCustomTransport
        })

        expect(unified.endpointType, `${provider.id}@${ep} endpointType`).toBe(legacyEndpoint.endpointType)
        expect(unified.adapterId, `${provider.id}@${ep} adapterId`).toBe(legacyConfig.providerId)
        expect(unified.baseURL, `${provider.id}@${ep} baseURL`).toBe(legacyBaseURL)
        expect(unified.endpointPath, `${provider.id}@${ep} endpointPath`).toBe(legacyConfig.endpoint ?? '')
      }
    }
  })
})
