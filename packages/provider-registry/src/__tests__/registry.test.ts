import { describe, expect, it } from 'vitest'

import { bundledCatalog } from '../bundled-catalog'
import { createRegistry, parseModelSnapshot, type RegistryCatalog } from '../registry'

const catalog = (): RegistryCatalog => ({
  providers: { version: 'providers-v1', providers: [] },
  models: {
    version: 'models-v1',
    models: [
      { id: 'gpt-oss-120b', name: 'GPT OSS 120B' },
      { id: 'gpt-oss-20b', name: 'GPT OSS 20B' }
    ]
  },
  providerModels: {
    version: 'overrides-v1',
    overrides: [
      { providerId: 'gateway', modelId: 'gpt-oss-120b', apiModelId: 'large-deployment' },
      { providerId: 'gateway', modelId: 'gpt-oss-20b', apiModelId: 'small-deployment' }
    ]
  }
})

describe('portable registry', () => {
  it('ships AMD GPU Cloud (Global) (AMD Token Lab) next to AMD GPU Cloud as a separate OpenAI-compatible provider', () => {
    const registry = createRegistry(bundledCatalog)
    const provider = registry.findProvider('amd-tokenlab')

    expect(provider).toMatchObject({
      name: 'AMD GPU Cloud (Global)',
      availableInEditions: ['global'],
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': {
          adapterFamily: 'openai-compatible',
          baseUrl: 'https://api.tokenlab.amd.com/v1'
        }
      },
      metadata: {
        website: {
          apiKey: 'https://notebooks.amd.com/tokenlab',
          docs: 'https://notebooks.amd.com/tokenlab',
          models: 'https://notebooks.amd.com/tokenlab',
          official: 'https://notebooks.amd.com/tokenlab'
        }
      }
    })
    expect(provider?.endpointConfigs).not.toHaveProperty('openai-responses')

    const ids = registry.listProviders().map((p) => p.id)
    expect(ids.indexOf('amd-tokenlab')).toBe(ids.indexOf('radeon-cloud') + 1)

    expect(
      registry
        .getOverridesForProvider('amd-tokenlab')
        .map((o) => o.apiModelId)
        .sort()
    ).toEqual([
      'DeepSeek-V4-Flash',
      'DeepSeek-V4.1-Flash',
      'Gemma-4-31B-IT',
      'MiniCPM-V-4.7-1B',
      'MiniCPM-V-4.7-35B-A3B',
      'MiniCPM5-2B',
      'Qwen3.8-27B',
      'Qwen4-35B-A3B'
    ])
    expect(registry.findOverride('amd-tokenlab', 'deepseek-v4-1-flash')).toMatchObject({
      apiModelId: 'DeepSeek-V4.1-Flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 384000 }
    })
  })

  it('ships Command Code as a keyed aggregator with chat, responses and Anthropic endpoints', () => {
    const provider = createRegistry(bundledCatalog).findProvider('commandcode')

    expect(provider).toMatchObject({
      name: 'Command Code',
      availableInEditions: ['global'],
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': {
          adapterFamily: 'openai-compatible',
          baseUrl: 'https://api.commandcode.ai/provider/v1',
          modelsApiUrls: { default: 'https://api.commandcode.ai/provider/v1/models' }
        },
        'openai-responses': { adapterFamily: 'openai', baseUrl: 'https://api.commandcode.ai/provider/v1' },
        'anthropic-messages': { adapterFamily: 'anthropic', baseUrl: 'https://api.commandcode.ai/provider/v1' }
      },
      metadata: {
        website: {
          apiKey: 'https://commandcode.ai/settings/keys',
          docs: 'https://commandcode.ai/docs/provider',
          models: 'https://commandcode.ai/models',
          official: 'https://commandcode.ai'
        }
      }
    })
  })

  it('ships HIPS as an OpenAI-compatible provider with chat, embedding and image models', () => {
    const registry = createRegistry(bundledCatalog)

    expect(registry.findProvider('hips')).toMatchObject({
      name: 'HIPS',
      availableInEditions: ['global'],
      defaultChatEndpoint: 'openai-chat-completions',
      modelListSource: 'registry',
      endpointConfigs: {
        'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: 'https://ai.hips.com/v1' }
      },
      metadata: {
        website: {
          apiKey: 'https://console.hips.com/keys',
          docs: 'https://hips.com/docs',
          models: 'https://hips.com/inference/models',
          official: 'https://hips.com'
        }
      }
    })

    const overrides = registry.getOverridesForProvider('hips')
    expect(overrides).toHaveLength(65)
    expect(new Set(overrides.map((o) => o.apiModelId)).size).toBe(65)

    const images = overrides.filter((o) => o.capabilities?.force?.includes('image-generation'))
    const embeddings = overrides.filter((o) => o.capabilities?.force?.includes('embedding'))
    const chat = overrides.filter((o) => !images.includes(o) && !embeddings.includes(o))
    expect([chat.length, embeddings.length, images.length]).toEqual([36, 2, 27])

    for (const override of chat) {
      expect(override.pricing?.input?.perMillionTokens).toBeGreaterThan(0)
      // Its picture and text tokens have two prices, so no output rate is claimed.
      if (override.apiModelId === 'gemini-nano-banana-3') expect(override.pricing?.output?.perMillionTokens).toBeNull()
      else expect(override.pricing?.output?.perMillionTokens).toBeGreaterThan(0)
      expect(override.limits?.contextWindow).toBeGreaterThan(0)
      // HIPS takes no tool calls on Qwen4, so Cherry offers it none.
      if (override.apiModelId === 'qwen4-35b-a3b') expect(override.capabilities?.force).not.toContain('function-call')
      else expect(override.capabilities?.force).toContain('function-call')
    }
    for (const embedding of embeddings) expect(embedding.endpointTypes).toEqual(['openai-embeddings'])
    for (const override of images) {
      const modes = override.imageGeneration?.modes ?? {}
      expect(Object.keys(modes).length).toBeGreaterThan(0)
      // Editing is offered only where the model takes an image, and then with a limit on how many.
      expect(Boolean(modes.edit)).toBe(Boolean(override.inputModalities?.includes('image')))
      if (modes.edit) expect(modes.edit.maxInputImages).toBeGreaterThan(0)
    }

    expect(registry.findOverride('hips', 'deepseek-v4-1-flash')).toMatchObject({
      apiModelId: 'deepseek-v4.1-flash',
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 }
    })
    expect(registry.findOverride('hips', 'claude-opus-5-5')).toMatchObject({
      apiModelId: 'claude-opus-5-5',
      pricing: { input: { perMillionTokens: 5.6 }, cacheWrite: { perMillionTokens: 7 } }
    })
    // Priced by size, so no single per-image price is claimed.
    expect(registry.findOverride('hips', 'seedream-5-5')?.pricing).toBeUndefined()
  })

  it('offers the thinking controls HIPS publishes where the model preset differs', () => {
    const offers = createRegistry(bundledCatalog).getOverridesForProvider('hips')
    const offer = (apiModelId: string) => offers.find((o) => o.apiModelId === apiModelId)
    const effort = (...values: string[]) => [{ kind: 'effort', values }]
    const onOff = [{ kind: 'toggle' }]

    const expected = {
      'claude-sonnet-5-5': effort('low', 'medium', 'high', 'xhigh', 'max'),
      'deepseek-v4.1-flash-1214-uncensored': effort('none', 'low', 'high', 'max'),
      'gemini-carbon-latest': effort('low', 'medium', 'high'),
      'gemini-helium': effort('low', 'medium', 'high'),
      'gemini-neon-latest': effort('low', 'medium', 'high', 'xhigh'),
      'granite-4.2-8b': effort('none', 'low'),
      'huihui-qwen3.8-27b-abliterated': effort('none', 'low', 'medium', 'xhigh'),
      'north-mini-code-1.0-30b': onOff,
      'nvidia-nemotron-3-nano-30b-a3b': onOff,
      'qwen3.5-9b': onOff,
      'qwen3.6-35b-a3b': onOff,
      'qwen3.8-27b': effort('none', 'low', 'medium', 'xhigh')
    }

    for (const [apiModelId, controls] of Object.entries(expected)) {
      expect(offer(apiModelId)?.capabilities?.force, apiModelId).toContain('reasoning')
      expect(offer(apiModelId)?.reasoningContracts?.['openai-chat-completions']?.support?.controls, apiModelId).toEqual(
        controls
      )
    }
    expect(offer('deepseek-v4.1-flash-1214-uncensored')?.pricing?.cacheWrite?.perMillionTokens).toBe(0.315)
  })

  it('lets no HIPS offer take over a price from the model maker', () => {
    const registry = createRegistry(bundledCatalog)

    for (const override of registry.getOverridesForProvider('hips')) {
      const makerRates = Object.keys(registry.findModel(override.modelId)?.pricing ?? {})
      expect(Object.keys(override.pricing ?? {})).toEqual(expect.arrayContaining(makerRates))
    }
  })

  it('ships Rapid-MLX as a keyless local provider with all three chat protocols', () => {
    const provider = createRegistry(bundledCatalog).findProvider('rapid-mlx')

    expect(provider).toMatchObject({
      name: 'Rapid-MLX',
      availableInEditions: ['global', 'cn'],
      authOptional: true,
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': {
          adapterFamily: 'openai-compatible',
          baseUrl: 'http://localhost:8000',
          reasoningFormat: { type: 'openai-chat' }
        },
        'openai-responses': { adapterFamily: 'open-responses', baseUrl: 'http://localhost:8000' },
        'anthropic-messages': { adapterFamily: 'anthropic', baseUrl: 'http://localhost:8000' }
      },
      metadata: {
        website: { docs: 'https://github.com/raullenchai/Rapid-MLX', official: 'https://rapidmlx.com' }
      }
    })
  })

  it('preserves parameter size across namespaced and registry-tag IDs', () => {
    const registry = createRegistry(catalog())

    expect(registry.findModel('nvidia/gpt-oss-20b')?.id).toBe('gpt-oss-20b')
    expect(registry.findModel('gpt-oss:20b')?.id).toBe('gpt-oss-20b')
    expect(registry.findModel('gpt-oss:9b')).toBeNull()
    expect(registry.findOverride('gateway', 'nvidia/gpt-oss-9b')).toBeNull()
  })

  it('resolves provider API aliases without changing their request IDs', () => {
    const registry = createRegistry(catalog())

    expect(registry.findOverride('gateway', 'small-deployment')).toMatchObject({
      modelId: 'gpt-oss-20b',
      apiModelId: 'small-deployment'
    })
    expect(registry.findOverride('other', 'small-deployment')).toBeNull()
    expect(registry.getOverridesForProvider('gateway').map((row) => row.apiModelId)).toEqual([
      'large-deployment',
      'small-deployment'
    ])
  })

  it.each([false, true])(
    'keeps canonical and dated provider variants independently addressable (reverse=%s)',
    (reverse) => {
      const canonical = { providerId: 'gateway', modelId: 'gpt-4o', apiModelId: 'gpt-4o' }
      const dated = { providerId: 'gateway', modelId: 'gpt-4o', apiModelId: 'gpt-4o-20240513' }
      const registry = createRegistry({
        ...catalog(),
        providerModels: { version: 'v1', overrides: reverse ? [dated, canonical] : [canonical, dated] }
      })

      expect(registry.findOverride('gateway', 'gpt-4o')?.apiModelId).toBe('gpt-4o')
      expect(registry.findOverride('gateway', 'gpt-4o-20240513')?.apiModelId).toBe('gpt-4o-20240513')
    }
  )

  it.each([false, true])('prefers the untagged dated offer on canonical lookup (reverse=%s)', (reverse) => {
    const dated = { providerId: '302ai', modelId: 'claude-opus-4-1', apiModelId: 'claude-opus-4-1-20250805' }
    const thinking = { ...dated, apiModelId: 'claude-opus-4-1-20250805-thinking' }
    const registry = createRegistry({
      ...catalog(),
      providerModels: { version: 'v1', overrides: reverse ? [thinking, dated] : [dated, thinking] }
    })

    expect(registry.findOverride(dated.providerId, dated.modelId)?.apiModelId).toBe(dated.apiModelId)
    expect(registry.findOverride(thinking.providerId, thinking.apiModelId)?.apiModelId).toBe(thinking.apiModelId)
  })

  it('creates independent views when an application activates a new snapshot', () => {
    const original = createRegistry(catalog())
    const replacement = createRegistry({
      ...catalog(),
      models: { version: 'models-v2', models: [{ id: 'new-model', name: 'New model' }] }
    })

    expect(original.findModel('gpt-oss-20b')?.name).toBe('GPT OSS 20B')
    expect(original.findModel('new-model')).toBeNull()
    expect(replacement.findModel('gpt-oss-20b')).toBeNull()
    expect(replacement.findModel('new-model')?.name).toBe('New model')
  })

  it('provides usable bundled providers, models and overrides without a download', () => {
    const registry = createRegistry(bundledCatalog)

    expect(registry.findProvider('openai')?.name).toBe('OpenAI')
    expect(registry.listProviders().some((provider) => provider.id === 'openai')).toBe(true)
    expect(registry.listModels().some((model) => model.id === 'gpt-6-1-sol')).toBe(true)
    expect(registry.findModel('gpt-6.1-sol')?.reasoning?.controls).toContainEqual(
      expect.objectContaining({ kind: 'effort', values: expect.arrayContaining(['low', 'max']) })
    )
    expect(registry.findOverride('cherryin', 'qwen/qwen3.5-9b')?.modelId).toBe('qwen3-5-9b')
  })

  it('keeps CherryIN free prices on the exact free IDs', () => {
    const registry = createRegistry(bundledCatalog)
    const free = registry.findOverride('cherryin', 'deepseek/deepseek-v3.2(free)')

    expect(free).toMatchObject({
      apiModelId: 'deepseek/deepseek-v3.2(free)',
      pricing: {
        input: { perMillionTokens: 0 },
        output: { perMillionTokens: 0 },
        cacheRead: { perMillionTokens: 0 }
      }
    })
    expect(registry.findOverride('cherryin', 'deepseek/deepseek-v3.2')?.pricing).toMatchObject({
      input: { perMillionTokens: null },
      output: { perMillionTokens: null }
    })
    expect(registry.findOverride('cherryin', 'qwen/qwen3.5-4b')).toBeNull()
  })

  it('resolves CherryIN generation models with their advertised per-image prices', () => {
    const registry = createRegistry(bundledCatalog)
    expect(registry.findOverride('cherryin', 'qwen/z-image-turbo')).toMatchObject({
      endpointTypes: ['openai-image-generation'],
      imageGeneration: { modes: { generate: { supports: {} } } },
      pricing: { perImage: { price: 0.013698630137, currency: 'USD', unit: 'image' } }
    })
  })

  it('preserves the different 200K pricing thresholds for CherryIN Gemini and Grok', () => {
    const registry = createRegistry(bundledCatalog)
    expect(registry.findOverride('cherryin', 'google/gemini-3-pro-preview')?.pricing).toMatchObject({
      input: { perMillionTokens: 2 },
      inputTokenTiers: [{ minInputTokens: 200_001, input: { perMillionTokens: 4 } }]
    })
    expect(registry.findOverride('cherryin', 'x-ai/grok-4.2-agents')?.pricing).toMatchObject({
      input: { perMillionTokens: 1.25 },
      inputTokenTiers: [{ minInputTokens: 200_000, input: { perMillionTokens: 2.5 } }]
    })
  })

  it('retains standard CherryIN capabilities for bare IDs without inheriting their exact price', () => {
    const registry = createRegistry(bundledCatalog)

    expect(registry.findOverride('cherryin', 'qwen3.5-122b-a10b')).toMatchObject({
      capabilities: { remove: ['audio-recognition'] },
      apiModelId: undefined,
      pricing: undefined
    })
  })

  it('keeps CherryIN paid aliases from supplying prices to a different API ID', () => {
    const registry = createRegistry(bundledCatalog)
    const agent = registry.findOverride('cherryin', 'agent/glm-5')
    const standard = registry.findOverride('cherryin', 'z-ai/glm-5')

    expect(agent?.apiModelId).toBe('agent/glm-5')
    expect(standard?.apiModelId).toBe('z-ai/glm-5')
    expect(agent?.pricing?.input?.perMillionTokens).toBe(0.86)
    expect(standard?.pricing?.input?.perMillionTokens).toBeGreaterThan(0)
    expect(registry.findOverride('cherryin', 'unknown/glm-5')).toBeNull()
  })
})

describe('prototype-safe lookups and AI Studio alias resolution', () => {
  it('does not throw when a model or override id collides with Object.prototype keys', () => {
    const registry = createRegistry(bundledCatalog)

    expect(() => registry.findModel('constructor')).not.toThrow()
    expect(registry.findModel('constructor')).toBeNull()
    expect(registry.findModel('org/constructor')).toBeNull()
    expect(registry.findOverride('gateway', 'constructor')).toBeNull()
  })

  it('resolves the AI Studio gemini-4-helium alias to gemini-helium', () => {
    const registry = createRegistry(bundledCatalog)

    expect(registry.findModel('gemini-4-helium')?.id).toBe('gemini-helium')
    expect(registry.findOverride('gemini', 'gemini-4-helium')?.modelId).toBe('gemini-helium')
  })
})

describe('parseModelSnapshot', () => {
  it('keeps valid entries and known vocabulary when a newer catalog contains incompatible entries', () => {
    const parsed = parseModelSnapshot({
      models: {
        version: 'models-v2',
        models: [{ id: 'known', name: 'Known', capabilities: ['reasoning', 'telepathy'] }, { id: 'invalid' }]
      },
      providerModels: { version: 'overrides-v2', overrides: [{ providerId: 'missing-model' }] }
    })

    expect(parsed.models.models).toEqual([{ id: 'known', name: 'Known', capabilities: ['reasoning'] }])
    expect(parsed.providerModels.overrides).toEqual([])
    expect(parsed.models.version).toBe('models-v2')
  })

  it('rejects an incomplete snapshot instead of activating one valid half', () => {
    expect(() => parseModelSnapshot({ models: catalog().models, providerModels: null })).toThrow()
    expect(() => parseModelSnapshot({ models: {}, providerModels: catalog().providerModels })).toThrow()
  })

  it('does not introduce provider connection definitions from model metadata', () => {
    const parsed = parseModelSnapshot({
      models: { ...catalog().models, providers: [{ id: 'injected', baseUrl: 'https://untrusted.invalid' }] },
      providerModels: catalog().providerModels
    })
    const registry = createRegistry({ ...parsed, providers: catalog().providers })

    expect(registry.findProvider('injected')).toBeNull()
    expect(parsed.models).not.toHaveProperty('providers')
  })
})
