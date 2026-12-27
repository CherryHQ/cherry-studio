import { describe, expect, it } from 'vitest'

import { providerModelEntries } from '../../scripts/canonicalize'
import { isServerToolModelEligible } from '../patterns/serverToolModelEligibility'
import { PROVIDERS } from '../providers'

/**
 * Per-model endpoint pins are a VENDOR CAPABILITY MATRIX, so they are asserted against the
 * vendor docs rather than against whatever the source happens to say.
 *
 * The invariant that matters: `resolveEffectiveEndpoint` takes `endpointTypes[0]`, and a model
 * absent from `endpointTypes` cannot be reached at all from the endpoint picker. So a one-element
 * pin REMOVES an endpoint, and must be justified by the vendor actually not serving it.
 */
const provider = (providerId: string) => {
  const result = PROVIDERS.find(({ id }) => id === providerId)
  if (!result) throw new Error(`Missing provider: ${providerId}`)
  return result
}

// Look up by the CANONICAL key the catalog ships: source authors the served `apiModelId`
// (`qwen3.7-max`), and generation derives the key (see deriveOverrideModelId).
const endpointsOf = (providerId: string, modelId: string): string[] | undefined => {
  const entry = providerModelEntries(provider(providerId)).find((o) => o.modelId === modelId)
  if (!entry) throw new Error(`Missing override: ${providerId}/${modelId}`)
  return entry.endpointTypes
}

describe('dashscope (Bailian) endpoint matrix', () => {
  /**
   * Bailian serves the whole qwen line on Chat Completions — the OpenAI-compatible Chat doc
   * (help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions) lists qwen3.7-max,
   * qwen3.6-plus, qwen3.6-flash and qwen3.8-max-preview among its supported models, and its only
   * "仅…支持" carve-outs are Qwen-Audio / qwen-long / qwen-doc-turbo. So NO qwen may be pinned
   * Responses-only: the newest SKUs prefer Responses but must keep Chat selectable.
   *
   * This previously regressed by reading "Responses API 仅支持 Qwen3.7 Max系列、Qwen3.6、Qwen3.5、
   * qwen3-max" (a statement about which models the Responses *web-search tool* covers) as if it
   * said those models support only Responses.
   */

  // Keep Chat as the default endpoint for these legacy aliases; see `chatWebSearchOnlyModels` in dashscope.ts.
  it('splits web-search and url-context declarations by endpoint', () => {
    const tools = provider('dashscope').serverTools ?? []
    expect(tools.filter((t) => t.id === 'web-search').map((t) => t.endpointTypes)).toEqual([
      ['openai-chat-completions'],
      ['openai-responses'],
      ['anthropic-messages']
    ])
    expect(tools.filter((t) => t.id === 'url-context').map((t) => t.endpointTypes)).toEqual([
      ['openai-chat-completions'],
      ['openai-responses'],
      ['anthropic-messages']
    ])
  })

  it.each(['qwen-plus', 'qwen-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4.1-flash'])(
    'declares %s web-search on both Chat and Responses',
    (modelId) => {
      expect(isServerToolModelEligible(modelId, 'dashscope', 'web-search', 'openai-chat-completions')).toBe(true)
      expect(isServerToolModelEligible(modelId, 'dashscope', 'web-search', 'openai-responses')).toBe(true)
    }
  )

  it.each(['qwen-turbo', 'qwq-plus', 'qwen-plus-character', 'qwen-flash-character', 'deepseek-v3'])(
    'keeps %s web-search Chat-only',
    (modelId) => {
      expect(isServerToolModelEligible(modelId, 'dashscope', 'web-search', 'openai-chat-completions')).toBe(true)
      expect(isServerToolModelEligible(modelId, 'dashscope', 'web-search', 'openai-responses')).toBe(false)
    }
  )

  it.each(['glm-5.2', 'kimi-k3'])('keeps %s web-search on Responses and Anthropic only', (modelId) => {
    expect(isServerToolModelEligible(modelId, 'dashscope', 'web-search', 'openai-chat-completions')).toBe(false)
    expect(isServerToolModelEligible(modelId, 'dashscope', 'web-search', 'openai-responses')).toBe(true)
    expect(isServerToolModelEligible(modelId, 'dashscope', 'web-search', 'anthropic-messages')).toBe(true)
  })

  it('excludes deepseek-v4-flash-vision-exp from all web-search endpoints', () => {
    for (const endpoint of ['openai-chat-completions', 'openai-responses', 'anthropic-messages'] as const) {
      expect(isServerToolModelEligible('deepseek-v4-flash-vision-exp', 'dashscope', 'web-search', endpoint)).toBe(false)
    }
  })

  it('keeps Responses url-context restricted to models that also serve Responses web-search', () => {
    for (const modelId of ['qwen-plus', 'qwen-flash', 'qwen-plus-character', 'qwen-flash-character', 'qwen-turbo']) {
      expect(isServerToolModelEligible(modelId, 'dashscope', 'url-context', 'openai-responses')).toBe(false)
    }
    expect(isServerToolModelEligible('qwen-plus', 'dashscope', 'url-context', 'openai-chat-completions')).toBe(true)
    expect(isServerToolModelEligible('qwen-flash', 'dashscope', 'url-context', 'openai-chat-completions')).toBe(true)
    expect(isServerToolModelEligible('qwen3-5-plus', 'dashscope', 'url-context', 'openai-responses')).toBe(true)
  })

  it.each(['glm-5.2', 'kimi-k3'])('declares %s url-context on Responses and not Chat', (modelId) => {
    expect(isServerToolModelEligible(modelId, 'dashscope', 'url-context', 'openai-responses')).toBe(true)
    expect(isServerToolModelEligible(modelId, 'dashscope', 'url-context', 'openai-chat-completions')).toBe(false)
  })

  it.each(['qwen3.8-max', 'qwen3.8-flash', 'qwen3.8-max-preview'])(
    'declares %s url-context on Responses and not Chat',
    (modelId) => {
      expect(isServerToolModelEligible(modelId, 'dashscope', 'url-context', 'openai-responses')).toBe(true)
      expect(isServerToolModelEligible(modelId, 'dashscope', 'url-context', 'openai-chat-completions')).toBe(false)
    }
  )

  it.each(['glm-5-2', 'kimi-k3'])('keeps inherited endpoint selection for %s', (modelId) => {
    expect(endpointsOf('dashscope', modelId)).toBeUndefined()
    expect(provider('dashscope').defaultChatEndpoint).toBe('openai-chat-completions')
  })
})

describe('deepseek endpoint matrix', () => {
  it.each(['deepseek-flash', 'deepseek-v4-pro'])(
    'prefers Responses for %s while keeping Chat Completions selectable',
    (modelId) => {
      expect(endpointsOf('deepseek', modelId)).toEqual([
        'openai-responses',
        'openai-chat-completions',
        'anthropic-messages'
      ])
    }
  )

  it.each(['deepseek-v4-flash'])('prefers Responses for %s while keeping Chat Completions selectable', (modelId) => {
    expect(endpointsOf('deepseek', modelId)).toEqual(['openai-responses', 'openai-chat-completions'])
  })

  it('limits endpoint overrides to the supported DeepSeek model IDs', () => {
    expect(
      providerModelEntries(provider('deepseek'))
        .filter(({ endpointTypes }) => endpointTypes !== undefined)
        .map(({ modelId }) => modelId)
    ).toEqual(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'])
  })

  it('keeps the retired vision alias on the inherited Chat Completions endpoint', () => {
    expect(endpointsOf('deepseek', 'deepseek-v4-flash-vision-exp')).toBeUndefined()
    expect(provider('deepseek').defaultChatEndpoint).toBe('openai-chat-completions')
  })
})

/**
 * OpenCode Go multiplexes three wire protocols over one base URL, and the protocol per model is
 * published as models.dev's per-model `provider.npm` (`@ai-sdk/openai` → Responses, `@ai-sdk/anthropic`
 * → Messages, inherited `@ai-sdk/openai-compatible` → Chat) — which is what the OpenCode client itself
 * consumes. The vendor's Go endpoint table is asserted against only where the two agree: it still
 * prints chat/completions for Grok 4.5, months after models.dev moved it to the OpenAI SDK (#17860).
 */
describe('opencode (Zen Go) endpoint matrix', () => {
  it('pins Muse Spark 1.3 Contributor to Responses and excludes Chat Completions', () => {
    expect(endpointsOf('opencode', 'muse-spark-1-3-contributor')).toEqual(['openai-responses'])
  })
})

/**
 * A self-hosted relay has ONE user-supplied host. `getBaseUrl` only falls back to the default
 * chat endpoint when the requested endpoint has no `baseUrl`, so a placeholder host on a
 * secondary endpoint silently sends that protocol's traffic to localhost:3000.
 */
describe('new-api single-host endpoints', () => {
  it.each(['openai-image-generation', 'openai-image-edit'] as const)(
    'routes %s through the New API adapter without overriding the user host',
    (endpointType) => {
      expect(provider('new-api').endpointConfigs?.[endpointType]).toEqual({ adapterFamily: 'newapi' })
    }
  )

  /**
   * An override is also a catalog row, so any entry here advertises a model to every New API user
   * regardless of what their relay serves. The wire such an entry would carry is unknowable too:
   * the thinking field depends on the channel behind the model, which is why New API solves this
   * with server-side 参数覆盖.
   */
})

// Hugging Face documents Chat Completions for general chat and Anthropic Messages for Claude Code.
// Declaring both lets Agents reach the router directly while keeping Responses selectable (#18676).
describe('huggingface (router) endpoint matrix', () => {
  it('preserves the Responses default inherited by existing unpinned models', () => {
    expect(provider('huggingface').defaultChatEndpoint).toBe('openai-responses')
  })

  it('configures a base URL for Anthropic Messages so Claude Code Agents can address the router', () => {
    expect(provider('huggingface').endpointConfigs?.['anthropic-messages']).toEqual({
      adapterFamily: 'anthropic',
      baseUrl: 'https://router.huggingface.co/v1/'
    })
  })

  it('keeps all three router surfaces on the same host', () => {
    expect(provider('huggingface').endpointConfigs).toEqual({
      'anthropic-messages': { adapterFamily: 'anthropic', baseUrl: 'https://router.huggingface.co/v1/' },
      'openai-chat-completions': {
        adapterFamily: 'openai-compatible',
        baseUrl: 'https://router.huggingface.co/v1'
      },
      'openai-responses': { adapterFamily: 'open-responses', baseUrl: 'https://router.huggingface.co/v1/' }
    })
  })
})

describe('aionly NewAPI relay endpoints (#21168)', () => {
  const AIONLY_ENDPOINT_TYPES = [
    'anthropic-messages',
    'google-generate-content',
    'openai-responses',
    'openai-chat-completions'
  ]

  it('declares all four New API relay protocols', () => {
    expect(Object.keys(provider('aionly').endpointConfigs ?? {})).toEqual(AIONLY_ENDPOINT_TYPES)
  })

  it('routes every protocol through the newapi adapter family', () => {
    const families = Object.values(provider('aionly').endpointConfigs ?? {}).map((config) => config?.adapterFamily)
    expect(families.every((family) => family === 'newapi')).toBe(true)
  })

  it('carries a placeholder baseUrl on the default chat endpoint only', () => {
    const withBaseUrl = Object.entries(provider('aionly').endpointConfigs ?? {})
      .filter(([, config]) => config?.baseUrl)
      .map(([endpointType]) => endpointType)
    expect(withBaseUrl).toEqual(['openai-chat-completions'])
  })
})

/**
 * Token Plan is a separate subscription on its own Beijing host with `sk-sp-` keys; every chat row keeps
 * Anthropic Messages so an Agent turn resolves the endpoint without a manual edit.
 */
describe('qwen-token-plan endpoint matrix', () => {
  it('declares the three subscription-host endpoints', () => {
    expect(provider('qwen-token-plan').presetProviderId).toBe('qwencloud')
    expect(provider('qwen-token-plan').endpointConfigs).toEqual({
      'anthropic-messages': {
        adapterFamily: 'anthropic',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
        reasoningFormat: { type: 'anthropic', wire: expect.any(Object) }
      },
      'openai-chat-completions': {
        adapterFamily: 'openai-compatible',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/',
        reasoningFormat: { type: 'openai-chat' }
      },
      'openai-responses': {
        adapterFamily: 'openai',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/',
        reasoningFormat: { type: 'openai-responses' }
      }
    })
  })

  it('defaults chat to Chat Completions', () => {
    expect(provider('qwen-token-plan').defaultChatEndpoint).toBe('openai-chat-completions')
  })

  it('keeps GLM-5.3 thinking enabled with only high and max effort', () => {
    const entry = providerModelEntries(provider('qwen-token-plan')).find((o) => o.modelId === 'glm-5-3')
    const contract = entry?.reasoningContracts?.['openai-chat-completions']

    expect(contract?.support).toEqual({
      controls: [{ kind: 'effort', values: ['high', 'max'], default: 'high' }],
      defaultEffort: 'high',
      supportedEfforts: ['high', 'max']
    })
    expect(contract?.wire).toEqual({
      effort: {
        operations: [
          { target: 'enable_thinking', value: { source: 'literal', value: true } },
          { target: 'reasoning_effort', value: { source: 'effort' } }
        ]
      }
    })
    expect(contract?.wire).not.toHaveProperty('off')
  })

  it('keeps the Anthropic Messages toggle enabled by default on the fifteen switchable rows', () => {
    const format = provider('qwen-token-plan').endpointConfigs?.['anthropic-messages']?.reasoningFormat

    expect(format).toEqual({
      type: 'anthropic',
      wire: {
        off: { operations: [{ target: 'thinking.type', value: { source: 'literal', value: 'disabled' } }] },
        auto: { operations: [{ target: 'thinking.type', value: { source: 'literal', value: 'enabled' } }] },
        effort: { operations: [{ target: 'thinking.type', value: { source: 'literal', value: 'enabled' } }] }
      }
    })
    const entries = providerModelEntries(provider('qwen-token-plan')).filter(
      (o) =>
        o.endpointTypes?.includes('anthropic-messages') &&
        !['kimi-k2.7-code', 'MiniMax-M2.5', 'glm-5.3'].includes(o.apiModelId ?? '')
    )
    expect(entries).toHaveLength(15)
    for (const entry of entries) {
      expect(entry.reasoningContracts?.['anthropic-messages'], entry.apiModelId).toEqual({
        support: { controls: [{ kind: 'toggle', default: true }] },
        wire: format?.wire
      })
    }
  })

  it.each(['kimi-k2.7-code', 'MiniMax-M2.5'])(
    'keeps Anthropic Messages thinking always on without user controls for %s',
    (apiModelId) => {
      const entry = providerModelEntries(provider('qwen-token-plan')).find((o) => o.apiModelId === apiModelId)
      const contract = entry?.reasoningContracts?.['anthropic-messages']

      expect(contract?.support).toEqual({ controls: [] })
      expect(contract?.wire).not.toHaveProperty('off')
      expect(Object.keys(contract?.wire ?? {}).sort()).toEqual(['auto', 'default', 'effort'])
      for (const mode of ['default', 'auto', 'effort'] as const) {
        expect(contract?.wire?.[mode]).toEqual({
          operations: [{ target: 'thinking.type', value: { source: 'literal', value: 'enabled' } }]
        })
      }
      expect(entry?.reasoningContracts).not.toHaveProperty('openai-chat-completions')
    }
  )

  it('keeps GLM-5.3 Messages thinking always on while preserving the Chat effort ladder', () => {
    const entry = providerModelEntries(provider('qwen-token-plan')).find((o) => o.apiModelId === 'glm-5.3')
    const contract = entry?.reasoningContracts?.['anthropic-messages']

    expect(contract?.support).toEqual({ controls: [] })
    expect(contract?.wire).not.toHaveProperty('off')
    expect(Object.keys(contract?.wire ?? {}).sort()).toEqual(['auto', 'default', 'effort'])
    for (const mode of ['default', 'auto', 'effort'] as const) {
      expect(contract?.wire?.[mode]).toEqual({
        operations: [{ target: 'thinking.type', value: { source: 'literal', value: 'enabled' } }]
      })
    }
    expect(entry?.reasoningContracts?.['openai-chat-completions']?.support).toEqual({
      controls: [{ kind: 'effort', values: ['high', 'max'], default: 'high' }],
      defaultEffort: 'high',
      supportedEfforts: ['high', 'max']
    })
  })

  it('gives every row declaring Anthropic Messages an explicit reasoning contract', () => {
    const offenders = providerModelEntries(provider('qwen-token-plan'))
      .filter((o) => o.endpointTypes?.includes('anthropic-messages') && !o.reasoningContracts?.['anthropic-messages'])
      .map((o) => o.apiModelId)
    expect(offenders).toEqual([])
  })

  it('offers Chat and Responses search on the six subscription models', () => {
    const modelIds = ['qwen3-8-max', 'qwen3-8-flash', 'qwen3-7-max', 'qwen3-7-plus', 'qwen3-6-plus', 'qwen3-6-flash']
    expect(provider('qwen-token-plan').serverTools).toEqual([
      {
        id: 'web-search',
        modelScope: 'model-dependent',
        modelIds,
        endpointTypes: ['openai-chat-completions', 'openai-responses']
      }
    ])
    const responsesModels = providerModelEntries(provider('qwen-token-plan'))
      .filter((o) => o.endpointTypes?.includes('openai-responses'))
      .map((o) => o.modelId)
    expect(responsesModels.sort()).toEqual(modelIds.sort())
  })

  it.each(['kimi-k2-6', 'kimi-k2-5'])('explicitly toggles thinking from off by default for %s', (modelId) => {
    const entry = providerModelEntries(provider('qwen-token-plan')).find((o) => o.modelId === modelId)

    expect(entry?.reasoningContracts?.['openai-chat-completions']).toEqual({
      support: { controls: [{ kind: 'toggle', default: false }] },
      wire: {
        off: { operations: [{ target: 'enable_thinking', value: { source: 'literal', value: false } }] },
        auto: { operations: [{ target: 'enable_thinking', value: { source: 'literal', value: true } }] }
      }
    })
  })

  it.each(['qwen3-8-max', 'qwen3-8-flash', 'qwen3-7-max', 'qwen3-7-plus', 'qwen3-6-plus', 'qwen3-6-flash'])(
    'serves %s on all three endpoints',
    (modelId) => {
      expect(endpointsOf('qwen-token-plan', modelId)).toEqual([
        'openai-chat-completions',
        'openai-responses',
        'anthropic-messages'
      ])
    }
  )

  it.each([
    'deepseek-v4-1-flash',
    'deepseek-v4-pro',
    'deepseek-v4-flash',
    'kimi-k2-7-code',
    'kimi-k2-6',
    'kimi-k2-5',
    'glm-5-3',
    'glm-5-2',
    'glm-5-1',
    'glm-5',
    'minimax-m2-5'
  ])('keeps Chat Completions and Anthropic Messages selectable for %s', (modelId) => {
    expect(endpointsOf('qwen-token-plan', modelId)).toEqual(['openai-chat-completions', 'anthropic-messages'])
  })

  it('declares Anthropic Messages on every chat row and never pins a single endpoint', () => {
    const offenders = providerModelEntries(provider('qwen-token-plan'))
      .filter((o) => !o.imageGeneration)
      .filter((o) => o.endpointTypes?.length === 1 || !o.endpointTypes?.includes('anthropic-messages'))
      .map((o) => `${o.modelId}:${o.endpointTypes?.join()}`)
    expect(offenders).toEqual([])
  })
})
