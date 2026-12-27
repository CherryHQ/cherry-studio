import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createRegistry } from '@cherrystudio/provider-registry'
import { getModelDisplayTags } from '@renderer/utils/model/tags'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { bundledCatalog } from '../../../../../../../packages/provider-registry/src/bundled-catalog'
import { calculateModelListDerivedState } from '../../ModelList/modelListDerivedState'
import {
  fetchResolvedProviderModels,
  PROVIDER_REASONING_LOOKUP_TIMEOUT_MS,
  resolveCreateModelEndpointTypes,
  resolveProviderReasoningForManualAdd,
  toCreateModelDto
} from '../modelSync'

const { dataApiGetMock } = vi.hoisted(() => ({ dataApiGetMock: vi.fn() }))

vi.mock('@data/DataApiService', () => ({
  dataApiService: {
    get: dataApiGetMock,
    post: vi.fn()
  }
}))

// listModels goes through ipcApi.request('ai.provider.model.list', …) now (Main IPC).
const { listModelsMock } = vi.hoisted(() => ({ listModelsMock: vi.fn() }))
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (_route: string, input: unknown) => listModelsMock(input) }
}))

beforeEach(() => {
  vi.clearAllMocks()
  dataApiGetMock.mockResolvedValue([])
  listModelsMock.mockResolvedValue({ models: [] })
})

describe('fetchResolvedProviderModels', () => {
  // A guessed registry row must not replace the advertised metadata of a newly listed model.
  it('carries unregistered Vercel limits and capabilities through model creation', async () => {
    const apiModelId = 'subquadratic/subq-savant-1.5'
    const controls = [{ kind: 'effort', values: ['low', 'high', 'max'] }]
    const metadata = {
      contextWindow: 4194304,
      maxOutputTokens: 8192,
      capabilities: ['function-call', 'reasoning'],
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      pricing: { input: { perMillionTokens: 0.05 }, output: { perMillionTokens: 0.25 } }
    }
    listModelsMock.mockResolvedValueOnce({
      models: [
        {
          ...metadata,
          id: 'gateway::' + apiModelId,
          apiModelId,
          providerId: 'gateway',
          name: 'Savant',
          reasoning: { controls, selectableEfforts: ['low', 'high', 'max'] }
        }
      ]
    })
    dataApiGetMock.mockResolvedValueOnce([
      { apiModelId, capabilities: ['function-call'], contextWindow: 4096, inputModalities: ['text'] }
    ])
    const {
      models: [model]
    } = await fetchResolvedProviderModels('gateway')
    expect(toCreateModelDto('gateway', model)).toMatchObject({ ...metadata, providerReasoning: { controls } })
    const preset = toCreateModelDto('gateway', { ...model, presetModelId: 'preset' })
    expect(preset.pricing).toBeUndefined()
    expect(preset.providerReasoning).toBeUndefined()
    expect(toCreateModelDto('another', model).pricing).toBeUndefined()
  })

  it('prefers provider reasoning over an id-heuristic guess for an unregistered model', async () => {
    const providerReasoning = {
      controls: [{ kind: 'effort' as const, values: ['max', 'high'] as const }],
      selectableEfforts: ['max', 'high'] as const
    }
    listModelsMock.mockResolvedValueOnce({
      models: [
        {
          id: 'openrouter::stealth/crouton-alpha',
          providerId: 'openrouter',
          apiModelId: 'stealth/crouton-alpha',
          name: 'stealth/crouton-alpha',
          reasoning: providerReasoning
        }
      ]
    })
    dataApiGetMock.mockResolvedValueOnce([
      {
        id: 'openrouter::stealth/crouton-alpha',
        providerId: 'openrouter',
        apiModelId: 'stealth/crouton-alpha',
        name: 'stealth/crouton-alpha',
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
          selectableEfforts: ['low', 'medium', 'high']
        }
      }
    ])

    const {
      models: [model]
    } = await fetchResolvedProviderModels('openrouter')

    expect(model.reasoning).toEqual(providerReasoning)
  })

  it('separates NVIDIA embeddings from text in the sync drawer after catalog enrichment', async () => {
    const nemotronIds = ['nvidia/nemotron-3.5-embed-1b', 'nvidia/nemotron-3.5-embed-8b']
    const embeddingIds = [
      'nvidia/embed-qa-4',
      'nvidia/nv-embedqa-mistral-7b-v2',
      'snowflake/arctic-embed-l',
      'nvidia/llama-3.2-nv-embedqa-1b-v1',
      ...nemotronIds,
      'nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1',
      'nvidia/nvclip'
    ]
    const chatId = 'nvidia/nemotron-3-super-120b-a12b'
    const ids = [...embeddingIds, chatId]
    const registry = createRegistry(bundledCatalog)
    listModelsMock.mockResolvedValueOnce({
      models: ids.map((apiModelId) => ({
        providerId: 'nvidia',
        apiModelId,
        name: apiModelId,
        capabilities: []
      }))
    })
    dataApiGetMock.mockResolvedValueOnce(ids.map((apiModelId) => ({ ...registry.findModel(apiModelId), apiModelId })))

    const { models } = await fetchResolvedProviderModels('nvidia')
    const tab = (selectedFilter: 'embedding' | 'text') =>
      calculateModelListDerivedState({
        models,
        searchText: '',
        selectedFilter,
        failedModelIds: new Set()
      })
    const embeddings = tab('embedding')
    expect(embeddings.capabilityModelCounts).toMatchObject({ embedding: 8, text: 1, image: 0 })
    expect(embeddings.filteredModels.map((model) => model.apiModelId)).toEqual(embeddingIds)
    for (const model of embeddings.filteredModels) {
      if (model.apiModelId && nemotronIds.includes(model.apiModelId)) {
        expect.soft(model.inputModalities).toEqual(['text', 'image'])
        expect.soft(getModelDisplayTags(model)).toEqual(expect.arrayContaining(['image-recognition', 'embedding']))
      }
    }
    expect(tab('text').filteredModels.map((model) => model.apiModelId)).toEqual([chatId])
  })

  it('throws when upstream model listing fails instead of returning an empty list', async () => {
    const apiKey = 'sk-should-not-reach-logs'
    const loggerErrorSpy = vi.spyOn(mockRendererLoggerService, 'error').mockImplementation(() => {})
    listModelsMock.mockRejectedValueOnce(new Error(`upstream failed for ${apiKey}`))

    try {
      await expect(fetchResolvedProviderModels('openai')).rejects.toThrow(`upstream failed for ${apiKey}`)

      expect(listModelsMock).toHaveBeenCalledWith({
        providerId: 'openai',
        throwOnError: true
      })
      expect(loggerErrorSpy).toHaveBeenCalledWith('Failed to fetch and resolve provider models', {
        providerId: 'openai',
        errorType: 'Error'
      })
      expect(JSON.stringify(loggerErrorSpy.mock.calls)).not.toContain(apiKey)
    } finally {
      loggerErrorSpy.mockRestore()
    }
  })

  it('keeps endpoint types returned by the provider when registry metadata also has endpoint types', async () => {
    listModelsMock.mockResolvedValueOnce({
      models: [
        {
          id: 'new-api::agent/deepseek-v3.2',
          providerId: 'new-api',
          apiModelId: 'agent/deepseek-v3.2',
          name: 'agent/deepseek-v3.2',
          endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
        }
      ]
    })
    dataApiGetMock.mockResolvedValueOnce([
      {
        id: 'new-api::agent/deepseek-v3.2',
        providerId: 'new-api',
        apiModelId: 'agent/deepseek-v3.2',
        name: 'DeepSeek V3.2',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      }
    ])

    const { models } = await fetchResolvedProviderModels('new-api')

    expect(models[0]).toMatchObject({
      name: 'DeepSeek V3.2',
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
  })

  it('uses registry reasoning controls while preserving discovered thinking support', async () => {
    listModelsMock.mockResolvedValueOnce({
      models: [
        {
          id: 'ollama::qwen3:32b',
          providerId: 'ollama',
          apiModelId: 'qwen3:32b',
          name: 'qwen3:32b',
          capabilities: [MODEL_CAPABILITY.REASONING]
        }
      ]
    })
    dataApiGetMock.mockResolvedValueOnce([
      {
        id: 'ollama::qwen3:32b',
        providerId: 'ollama',
        apiModelId: 'qwen3:32b',
        presetModelId: 'qwen3-32b',
        name: 'Qwen3 32B',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'budget', min: 1024, max: 38_912 }, { kind: 'toggle' }],
          selectableEfforts: ['none', 'low', 'medium', 'high']
        }
      }
    ])

    const {
      models: [model]
    } = await fetchResolvedProviderModels('ollama')

    expect(model).toMatchObject({
      name: 'Qwen3 32B',
      presetModelId: 'qwen3-32b',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'budget', min: 1024, max: 38_912 }, { kind: 'toggle' }],
        selectableEfforts: ['none', 'low', 'medium', 'high']
      }
    })
  })

  it('uses the resolved friendly name when the provider only echoes the raw id', async () => {
    listModelsMock.mockResolvedValueOnce({
      models: [
        {
          id: 'dashscope::qwen1.5-1.8b-chat',
          providerId: 'dashscope',
          apiModelId: 'qwen1.5-1.8b-chat',
          name: 'qwen1.5-1.8b-chat'
        }
      ]
    })
    dataApiGetMock.mockResolvedValueOnce([
      {
        id: 'dashscope::qwen1.5-1.8b-chat',
        providerId: 'dashscope',
        apiModelId: 'qwen1.5-1.8b-chat',
        name: 'Qwen1.5 1.8b Chat'
      }
    ])

    const { models } = await fetchResolvedProviderModels('dashscope')

    expect(models[0].name).toBe('Qwen1.5 1.8b Chat')
  })

  it.each([
    { kind: 'custom', presetModelId: undefined },
    { kind: 'preset', presetModelId: 'custom-model' }
  ])('keeps a provider display name for a $kind model', async ({ presetModelId }) => {
    listModelsMock.mockResolvedValueOnce({
      models: [
        {
          id: 'custom::custom-model',
          providerId: 'custom',
          apiModelId: 'custom-model',
          name: 'Provider Display Name'
        }
      ]
    })
    dataApiGetMock.mockResolvedValueOnce([
      {
        id: 'custom::custom-model',
        providerId: 'custom',
        apiModelId: 'custom-model',
        presetModelId,
        name: 'Custom Model'
      }
    ])

    const { models } = await fetchResolvedProviderModels('custom')

    expect(models[0].name).toBe('Provider Display Name')
  })
})

describe('resolveCreateModelEndpointTypes', () => {
  it('keeps endpoint types from the resolved model metadata', () => {
    expect(
      resolveCreateModelEndpointTypes(
        {
          id: 'new-api',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        },
        {
          endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
        }
      )
    ).toEqual([ENDPOINT_TYPE.OPENAI_RESPONSES])
  })

  it('uses the provider default endpoint type for new-api compatible providers', () => {
    expect(
      resolveCreateModelEndpointTypes(
        {
          id: 'custom-new-api',
          presetProviderId: 'new-api',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        },
        {}
      )
    ).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])
  })

  it('does not invent an endpoint type when the provider has no default endpoint type', () => {
    expect(
      resolveCreateModelEndpointTypes(
        {
          id: 'custom-new-api',
          presetProviderId: 'new-api'
        },
        {}
      )
    ).toBeUndefined()
  })

  it('does not add endpoint types for regular providers', () => {
    expect(
      resolveCreateModelEndpointTypes(
        {
          id: 'openai',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        },
        {}
      )
    ).toBeUndefined()
  })
})

describe('toCreateModelDto', () => {
  it('writes resolved endpoint types into the create payload', () => {
    expect(
      toCreateModelDto(
        'new-api',
        {
          id: 'new-api::gpt-4o',
          providerId: 'new-api',
          apiModelId: 'gpt-4o',
          name: 'GPT-4o'
        } as any,
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      )
    ).toMatchObject({
      providerId: 'new-api',
      modelId: 'gpt-4o',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
  })

  it('does not forward capabilities for a preset-backed model', () => {
    const dto = toCreateModelDto('ppio', {
      id: 'ppio::bge-reranker-v2-m3',
      providerId: 'ppio',
      apiModelId: 'bge-reranker-v2-m3',
      presetModelId: 'bge-reranker-v2-m3',
      name: 'BGE Reranker',
      group: 'rerankers',
      capabilities: [MODEL_CAPABILITY.RERANK, MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_GENERATION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    expect(dto.capabilities).toBeUndefined()
    expect(dto).toMatchObject({
      providerId: 'ppio',
      modelId: 'bge-reranker-v2-m3',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
  })

  it('forwards all discovered capabilities for a custom model', () => {
    const dto = toCreateModelDto('ollama', {
      id: 'ollama::acme-thinker:latest',
      providerId: 'ollama',
      apiModelId: 'acme-thinker:latest',
      name: 'Acme Thinker',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    expect(dto.capabilities).toEqual([MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL])
  })

  it('carries only intrinsic controls in providerReasoning and omits it when a preset matches', () => {
    const controls = [
      {
        kind: 'effort' as const,
        values: ['max', 'xhigh', 'high'] as ('max' | 'xhigh' | 'high')[],
        default: 'max' as const
      }
    ]
    const customDto = toCreateModelDto('openrouter', {
      id: 'openrouter::stealth/crouton-alpha',
      providerId: 'openrouter',
      apiModelId: 'stealth/crouton-alpha',
      name: 'stealth/crouton-alpha',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [...controls],
        selectableEfforts: ['max', 'xhigh', 'high'],
        defaultEffort: 'max'
      },
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    expect(customDto.providerReasoning).toEqual({ controls })
    expect(customDto.providerReasoning).not.toHaveProperty('defaultEffort')
    expect(customDto.providerReasoning).not.toHaveProperty('selectableEfforts')

    const presetDto = toCreateModelDto('openrouter', {
      id: 'openrouter::anthropic/claude-sonnet-4.5',
      providerId: 'openrouter',
      apiModelId: 'anthropic/claude-sonnet-4.5',
      presetModelId: 'claude-sonnet-4.5',
      name: 'Claude Sonnet 4.5',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [...controls],
        selectableEfforts: ['max', 'xhigh', 'high'],
        defaultEffort: 'max'
      },
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })
    expect(presetDto).not.toHaveProperty('providerReasoning')
  })

  it('persists a discovered context window so the runtime can send num_ctx', () => {
    // Ollama's window is read from /api/show at listing time, not supplied by the registry;
    // dropping it here leaves the stored row without one and num_ctx is never sent (#18643).
    const dto = toCreateModelDto('ollama', {
      id: 'ollama::qwen3:32b',
      providerId: 'ollama',
      apiModelId: 'qwen3:32b',
      name: 'qwen3:32b',
      capabilities: [],
      contextWindow: 40960,
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    expect(dto.contextWindow).toBe(40960)
  })

  it('omits contextWindow when the model has none', () => {
    const dto = toCreateModelDto('ollama', {
      id: 'ollama::acme:latest',
      providerId: 'ollama',
      apiModelId: 'acme:latest',
      name: 'acme:latest',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    expect(dto).not.toHaveProperty('contextWindow')
  })

  it('keeps registry capabilities inherited for a preset-backed thinking model', () => {
    const dto = toCreateModelDto('ollama', {
      id: 'ollama::qwen3:32b',
      providerId: 'ollama',
      apiModelId: 'qwen3:32b',
      presetModelId: 'qwen3-32b',
      name: 'Qwen3 32B',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    expect(dto.capabilities).toBeUndefined()
  })
})

it('preserves fetched Poe routing through registry enrichment and the create DTO', async () => {
  const row = {
    id: 'poe::perplexity-adv-deep-research',
    providerId: 'poe',
    apiModelId: 'perplexity-adv-deep-research',
    name: 'perplexity-adv-deep-research'
  }
  listModelsMock.mockResolvedValueOnce({ models: [{ ...row, endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] }] })
  dataApiGetMock.mockResolvedValueOnce([
    { ...row, name: 'Perplexity research', endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] }
  ])
  const {
    models: [model]
  } = await fetchResolvedProviderModels('poe')
  expect(model.endpointTypes).toEqual([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS])
  expect(toCreateModelDto('poe', model)).toMatchObject({
    providerId: 'poe',
    modelId: row.apiModelId,
    endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
  })
})

describe('resolveProviderReasoningForManualAdd', () => {
  const providerControls = [
    { kind: 'effort' as const, values: ['max', 'xhigh', 'high'] as const, default: 'max' as const }
  ]
  const openRouter = { id: 'openrouter', presetProviderId: 'openrouter' }

  it('skips network and registry calls entirely for non-OpenRouter providers', async () => {
    const reasonings = await resolveProviderReasoningForManualAdd({ id: 'ollama', presetProviderId: 'ollama' }, [
      'custom-thinker'
    ])

    expect(reasonings.size).toBe(0)
    expect(dataApiGetMock).not.toHaveBeenCalled()
    expect(listModelsMock).not.toHaveBeenCalled()
  })

  it('extracts intrinsic controls for an unregistered OpenRouter model and skips preset hits', async () => {
    dataApiGetMock.mockResolvedValue([
      {
        id: 'openrouter::anthropic/claude-sonnet-4.5',
        apiModelId: 'anthropic/claude-sonnet-4.5',
        presetModelId: 'claude-sonnet-4.5'
      }
    ])
    listModelsMock.mockResolvedValue({
      models: [
        {
          id: 'openrouter::stealth/crouton-alpha',
          apiModelId: 'stealth/crouton-alpha',
          reasoning: { controls: providerControls, selectableEfforts: ['max', 'xhigh', 'high'], defaultEffort: 'max' }
        }
      ]
    })

    const reasonings = await resolveProviderReasoningForManualAdd(openRouter, [
      'stealth/crouton-alpha',
      'anthropic/claude-sonnet-4.5'
    ])

    expect(reasonings.get('stealth/crouton-alpha')).toEqual({ controls: providerControls })
    expect(reasonings.has('anthropic/claude-sonnet-4.5')).toBe(false)
  })

  it('releases a manual add when the OpenRouter catalog times out', async () => {
    const warnSpy = vi.spyOn(mockRendererLoggerService, 'warn').mockImplementation(() => {})
    dataApiGetMock.mockResolvedValue([])
    listModelsMock.mockReturnValue(new Promise(() => {}))

    vi.useFakeTimers()
    try {
      const pending = resolveProviderReasoningForManualAdd(openRouter, ['stealth/crouton-alpha'])
      await vi.advanceTimersByTimeAsync(PROVIDER_REASONING_LOOKUP_TIMEOUT_MS + 1)
      await expect(pending).resolves.toEqual(new Map())
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })
})
