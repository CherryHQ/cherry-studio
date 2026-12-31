import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY } from '@cherrystudio/provider-registry'

import {
  BUILTIN_ADAPTER_IDS,
  resolveAiSdkProviderId,
  resolveAihubmixChatFamily,
  resolveEndpointTokenDialect,
  resolveEndpointWireDialect,
  resolveGatewayChatRoute,
  resolveRoute,
  usesAnthropicMessagesSdk
} from '../route'
import type { RuntimeModel } from '../types/model'
import type { RuntimeProvider } from '../types/provider'
import { applyReasoningModelMaxTokensConversion } from '../wire/reasoningModelTransform'

function makeProvider(overrides: Partial<RuntimeProvider> = {}): RuntimeProvider {
  return {
    id: 'openai',
    presetProviderId: 'openai',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://api.openai.com/v1',
        adapterFamily: 'openai'
      }
    },
    ...overrides
  }
}

function makeModel(overrides: Partial<RuntimeModel> = {}): RuntimeModel {
  return {
    id: 'openai::gpt-4o',
    providerId: 'openai',
    apiModelId: 'gpt-4o',
    capabilities: [],
    ...overrides
  }
}

describe('@cherrystudio/model-runtime/route', () => {
  it('resolves core, custom, and cloud adapter IDs without Desktop appProviderIds', () => {
    for (const adapterFamily of [
      'openai',
      'anthropic',
      'aihubmix',
      'dmxapi',
      'newapi',
      'dashscope',
      'ollama',
      'perplexity',
      'mistral',
      'groq',
      'cerebras',
      'togetherai',
      'doubao',
      'voyage',
      'bedrock',
      'google-vertex',
      'open-responses'
    ]) {
      expect(BUILTIN_ADAPTER_IDS[adapterFamily]).toBeDefined()
      const resolved = resolveAiSdkProviderId(
        { endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily } } },
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
      expect(resolved).toBe(adapterFamily === 'openai' ? 'openai-chat' : adapterFamily)
    }
  })

  it('handles case-insensitive AiHubMix routing and prototype-safe gateway lookups', () => {
    expect(resolveAihubmixChatFamily('Claude-3-7-Sonnet')).toBe('anthropic')
    expect(resolveAihubmixChatFamily('Gemini-2.5-Pro')).toBe('gemini')
    expect(resolveAihubmixChatFamily('GPT-5.2')).toBe('openai-responses')

    const protoProvider = makeProvider({
      id: 'toString',
      presetProviderId: 'constructor',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://example.com/v1' }
      }
    })
    expect(resolveGatewayChatRoute(protoProvider, makeModel())).toBeUndefined()
  })

  it('recognizes Anthropic Messages across direct, cloud, and relay adapters including dmxapi and newapi', () => {
    expect(usesAnthropicMessagesSdk('anthropic')).toBe(true)
    expect(usesAnthropicMessagesSdk('azure-anthropic')).toBe(true)
    expect(usesAnthropicMessagesSdk('google-vertex-anthropic')).toBe(true)
    expect(
      usesAnthropicMessagesSdk('dmxapi', {
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        sdkConfig: { modelId: 'claude-sonnet-4-5' }
      })
    ).toBe(true)
    expect(
      usesAnthropicMessagesSdk('aihubmix', {
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        sdkConfig: { modelId: 'Claude-Sonnet-4-5' }
      })
    ).toBe(true)
    expect(
      usesAnthropicMessagesSdk('newapi', {
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        sdkConfig: { modelId: 'claude-sonnet-4-5' }
      })
    ).toBe(true)
    expect(
      usesAnthropicMessagesSdk('newapi', {
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        sdkConfig: { modelId: 'gpt-4o' }
      })
    ).toBe(false)
  })

  it('computes pure ResolvedModelRoute for Azure, Vertex MaaS, and image extensions', () => {
    const azureClaude = resolveRoute(
      makeProvider({
        id: 'azure-openai',
        presetProviderId: 'azure-openai',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://my-org.openai.azure.com',
            adapterFamily: 'azure'
          }
        }
      }),
      makeModel({ id: 'azure-openai::claude-sonnet-4', apiModelId: 'claude-sonnet-4' })
    )
    expect(azureClaude.adapterId).toBe('azure-anthropic')
    expect(azureClaude.usesAnthropicMessages).toBe(true)
    expect(azureClaude.providerOptionsKey).toBe('anthropic')
    expect(azureClaude.baseURL).toBe('https://my-org.openai.azure.com')

    const vertexMaas = resolveRoute(
      makeProvider({
        id: 'vertexai',
        presetProviderId: 'vertexai',
        defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
            baseUrl: 'https://us-central1-aiplatform.googleapis.com',
            adapterFamily: 'google-vertex'
          }
        }
      }),
      makeModel({
        id: 'vertexai::deepseek-ai/deepseek-r1-0528-maas',
        apiModelId: 'deepseek-ai/deepseek-r1-0528-maas'
      })
    )
    expect(vertexMaas.adapterId).toBe('google-vertex-maas')
    expect(vertexMaas.providerOptionsKey).toBe('vertex')

    const ppioImage = resolveRoute(
      makeProvider({
        id: 'ppio',
        presetProviderId: 'ppio',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://api.ppinfra.com/v3/openai',
            adapterFamily: 'openai-compatible'
          }
        }
      }),
      makeModel({
        id: 'ppio::flux-1',
        apiModelId: 'flux-1',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        outputModalities: [MODALITY.IMAGE]
      })
    )
    expect(ppioImage.adapterId).toBe('ppio')
    expect(ppioImage.modalities.output).toEqual([MODALITY.IMAGE])
  })

  it('derives wire and token dialects from registry EndpointType and converts reasoning max_tokens', () => {
    expect(resolveEndpointWireDialect(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('anthropic')
    expect(resolveEndpointWireDialect(ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe('openai-responses')
    expect(resolveEndpointWireDialect(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)).toBe('gemini')
    expect(resolveEndpointTokenDialect(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)).toBe('google')
    expect(resolveEndpointTokenDialect(ENDPOINT_TYPE.OLLAMA_CHAT)).toBe('ollama')

    expect(applyReasoningModelMaxTokensConversion({ model: 'openai/gpt-5.2', max_tokens: 4096 })).toEqual({
      model: 'openai/gpt-5.2',
      max_completion_tokens: 4096
    })
  })
})
