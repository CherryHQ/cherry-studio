import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createRegistry } from '@cherrystudio/provider-registry'
import { getModelDisplayTags } from '@renderer/utils/model/tags'
import { CreateModelSchema, CreateModelsSchema } from '@shared/data/api/schemas/models'
import { CURRENCY, ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY } from '@shared/data/types/model'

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

  it('omits contextWindow and maxOutputTokens when the model has none', () => {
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
    expect(dto).not.toHaveProperty('maxOutputTokens')
  })

  it('forwards discovered contextWindow and maxOutputTokens in the create payload', () => {
    const dto = toCreateModelDto('uncensoredlabs', {
      id: 'uncensoredlabs::deepseek-v4.1-flash-1214-abliterated',
      providerId: 'uncensoredlabs',
      apiModelId: 'deepseek-v4.1-flash-1214-abliterated',
      name: 'DeepSeek V4.1 Flash 1214 Abliterated',
      capabilities: [],
      contextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })

    expect(CreateModelSchema.parse(dto)).toMatchObject({
      providerId: 'uncensoredlabs',
      modelId: 'deepseek-v4.1-flash-1214-abliterated',
      contextWindow: 1_048_576,
      maxOutputTokens: 131_072
    })
  })

  it('omits unsafe integer token limits so mixed batches still validate against CreateModelsSchema', async () => {
    listModelsMock.mockResolvedValueOnce({
      models: [
        {
          id: 'uncensoredlabs::mistral-5-nano-abliterated',
          providerId: 'uncensoredlabs',
          apiModelId: 'mistral-5-nano-abliterated',
          name: 'Mistral 5 Nano Abliterated',
          contextWindow: 1_048_576,
          maxOutputTokens: 9_007_199_254_740_992
        },
        {
          id: 'uncensoredlabs::qwen4-35b-a3b-abliterated',
          providerId: 'uncensoredlabs',
          apiModelId: 'qwen4-35b-a3b-abliterated',
          name: 'Qwen4 35B A3B Abliterated',
          contextWindow: 1_048_576,
          maxOutputTokens: 131_072
        }
      ]
    })
    dataApiGetMock.mockResolvedValueOnce([])

    const { models } = await fetchResolvedProviderModels('uncensoredlabs')
    const dtos = models.map((model) => toCreateModelDto('uncensoredlabs', model))

    expect(CreateModelsSchema.parse(dtos)).toMatchObject([
      {
        providerId: 'uncensoredlabs',
        modelId: 'mistral-5-nano-abliterated',
        contextWindow: 1_048_576
      },
      {
        providerId: 'uncensoredlabs',
        modelId: 'qwen4-35b-a3b-abliterated',
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072
      }
    ])
    expect(dtos[0]).not.toHaveProperty('maxOutputTokens')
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

it('gives fetched token limits precedence over registry enrichment and preserves both through creation', async () => {
  listModelsMock.mockResolvedValueOnce({
    models: [
      {
        id: 'uncensoredlabs::minimax-m3.1-flash',
        providerId: 'uncensoredlabs',
        apiModelId: 'minimax-m3.1-flash',
        name: 'MiniMax M3.1 Flash',
        contextWindow: 1_048_576,
        maxOutputTokens: 512_000,
        endpointTypes: [
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          ENDPOINT_TYPE.OPENAI_RESPONSES,
          ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        ]
      },
      {
        id: 'uncensoredlabs::deepseek-v4.1-flash-1017-abliterated',
        providerId: 'uncensoredlabs',
        apiModelId: 'deepseek-v4.1-flash-1017-abliterated',
        name: 'DeepSeek V4.1 Flash 1017 Abliterated',
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        endpointTypes: [
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          ENDPOINT_TYPE.OPENAI_RESPONSES,
          ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        ]
      },
      {
        id: 'uncensoredlabs::registry-only-limits',
        providerId: 'uncensoredlabs',
        apiModelId: 'registry-only-limits',
        name: 'registry-only-limits'
      }
    ]
  })
  dataApiGetMock.mockResolvedValueOnce([
    {
      id: 'uncensoredlabs::minimax-m3.1-flash',
      providerId: 'uncensoredlabs',
      apiModelId: 'minimax-m3.1-flash',
      presetModelId: 'minimax-m3-1-flash',
      name: 'MiniMax-M3.1-Flash',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
      contextWindow: 1_000_000,
      maxOutputTokens: 524_288
    },
    {
      id: 'uncensoredlabs::registry-only-limits',
      providerId: 'uncensoredlabs',
      apiModelId: 'registry-only-limits',
      presetModelId: 'registry-only-limits',
      name: 'Registry Only Limits',
      contextWindow: 256_000,
      maxOutputTokens: 16_384
    }
  ])

  const { models } = await fetchResolvedProviderModels('uncensoredlabs')

  expect(models[0]).toMatchObject({
    apiModelId: 'minimax-m3.1-flash',
    presetModelId: 'minimax-m3-1-flash',
    capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
    contextWindow: 1_048_576,
    maxOutputTokens: 512_000
  })
  expect(CreateModelSchema.parse(toCreateModelDto('uncensoredlabs', models[0]))).toMatchObject({
    providerId: 'uncensoredlabs',
    modelId: 'minimax-m3.1-flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 512_000
  })

  expect(models[1]).toMatchObject({
    apiModelId: 'deepseek-v4.1-flash-1017-abliterated',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072
  })
  expect(CreateModelSchema.parse(toCreateModelDto('uncensoredlabs', models[1]))).toMatchObject({
    providerId: 'uncensoredlabs',
    modelId: 'deepseek-v4.1-flash-1017-abliterated',
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072
  })

  expect(models[2]).toMatchObject({
    apiModelId: 'registry-only-limits',
    contextWindow: 256_000,
    maxOutputTokens: 16_384
  })
})

it('preserves catalog partial completeness from ai.provider.model.list across registry enrichment', async () => {
  listModelsMock.mockResolvedValueOnce({
    models: [
      {
        id: 'uncensoredlabs::deepseek-v4.1-flash-1017-abliterated',
        providerId: 'uncensoredlabs',
        apiModelId: 'deepseek-v4.1-flash-1017-abliterated',
        name: 'DeepSeek V4.1 Flash 1017 Abliterated'
      }
    ],
    isPartial: true
  })
  dataApiGetMock.mockResolvedValueOnce([])

  const partialResult = await fetchResolvedProviderModels('uncensoredlabs')
  expect(partialResult.isPartial).toBe(true)
  expect(partialResult.models).toHaveLength(1)

  listModelsMock.mockResolvedValueOnce({
    models: [
      {
        id: 'uncensoredlabs::deepseek-v4.1-flash-1017-abliterated',
        providerId: 'uncensoredlabs',
        apiModelId: 'deepseek-v4.1-flash-1017-abliterated',
        name: 'DeepSeek V4.1 Flash 1017 Abliterated'
      }
    ]
  })
  dataApiGetMock.mockResolvedValueOnce([])

  const completeResult = await fetchResolvedProviderModels('uncensoredlabs')
  expect(completeResult.isPartial).toBeUndefined()
})

it('gives fetched pricing, modalities, and reasoning precedence over registry enrichment and forwards valid offer metadata in create DTOs', async () => {
  listModelsMock.mockResolvedValueOnce({
    models: [
      {
        id: 'uncensoredlabs::kimi-k3.1-pro',
        providerId: 'uncensoredlabs',
        apiModelId: 'kimi-k3.1-pro',
        name: 'Kimi K3.1 Pro',
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
        outputModalities: [MODALITY.TEXT],
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'high', 'max'] }],
          selectableEfforts: ['low', 'high', 'max']
        },
        pricing: {
          input: { perMillionTokens: 0.25, currency: CURRENCY.USD },
          output: { perMillionTokens: 2.5, currency: CURRENCY.USD },
          cacheRead: { perMillionTokens: 0.15, currency: CURRENCY.USD },
          cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
        }
      },
      {
        id: 'uncensoredlabs::future-vision-abliterated',
        providerId: 'uncensoredlabs',
        apiModelId: 'future-vision-abliterated',
        name: 'Future Vision Abliterated',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING],
        inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
        outputModalities: [MODALITY.TEXT],
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        pricing: {
          input: { perMillionTokens: 0.09, currency: CURRENCY.USD },
          output: { perMillionTokens: 0.36, currency: CURRENCY.USD },
          cacheRead: { perMillionTokens: 0.01, currency: CURRENCY.USD },
          cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
        }
      },
      {
        id: 'uncensoredlabs::malformed-pricing-sibling',
        providerId: 'uncensoredlabs',
        apiModelId: 'malformed-pricing-sibling',
        name: 'Malformed Pricing Sibling',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        pricing: {
          input: { perMillionTokens: -1, currency: CURRENCY.USD },
          output: { perMillionTokens: 1, currency: CURRENCY.USD }
        } as any
      }
    ]
  })
  dataApiGetMock.mockResolvedValueOnce([
    {
      id: 'uncensoredlabs::kimi-k3.1-pro',
      providerId: 'uncensoredlabs',
      apiModelId: 'kimi-k3.1-pro',
      presetModelId: 'kimi-k3-1-pro',
      name: 'Kimi K3.1 Pro',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING],
      inputModalities: [MODALITY.TEXT, MODALITY.IMAGE, MODALITY.VIDEO],
      outputModalities: [MODALITY.TEXT],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
        selectableEfforts: ['low', 'medium', 'high', 'xhigh', 'max']
      },
      pricing: {
        input: { perMillionTokens: 2, currency: CURRENCY.USD },
        output: { perMillionTokens: 10, currency: CURRENCY.USD },
        cacheRead: { perMillionTokens: 0.2, currency: CURRENCY.USD },
        cacheWrite: { perMillionTokens: 2, currency: CURRENCY.USD }
      }
    },
    {
      id: 'uncensoredlabs::future-vision-abliterated',
      providerId: 'uncensoredlabs',
      apiModelId: 'future-vision-abliterated',
      name: 'Future Vision Abliterated',
      capabilities: []
    }
  ])

  const { models } = await fetchResolvedProviderModels('uncensoredlabs')

  expect(models[0]).toMatchObject({
    apiModelId: 'kimi-k3.1-pro',
    presetModelId: 'kimi-k3-1-pro',
    inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
    reasoning: {
      controls: [{ kind: 'effort', values: ['low', 'high', 'max'] }],
      selectableEfforts: ['low', 'high', 'max']
    },
    pricing: {
      input: { perMillionTokens: 0.25, currency: CURRENCY.USD },
      output: { perMillionTokens: 2.5, currency: CURRENCY.USD },
      cacheRead: { perMillionTokens: 0.15, currency: CURRENCY.USD },
      cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
    }
  })

  expect(models[1]).toMatchObject({
    apiModelId: 'future-vision-abliterated',
    capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING],
    inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
    outputModalities: [MODALITY.TEXT],
    pricing: {
      input: { perMillionTokens: 0.09, currency: CURRENCY.USD },
      output: { perMillionTokens: 0.36, currency: CURRENCY.USD },
      cacheRead: { perMillionTokens: 0.01, currency: CURRENCY.USD },
      cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
    }
  })

  const dtos = models.map((model) => toCreateModelDto('uncensoredlabs', model))
  expect(CreateModelsSchema.parse(dtos)).toMatchObject([
    {
      providerId: 'uncensoredlabs',
      modelId: 'kimi-k3.1-pro',
      inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
      pricing: {
        input: { perMillionTokens: 0.25, currency: CURRENCY.USD },
        output: { perMillionTokens: 2.5, currency: CURRENCY.USD },
        cacheRead: { perMillionTokens: 0.15, currency: CURRENCY.USD },
        cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
      }
    },
    {
      providerId: 'uncensoredlabs',
      modelId: 'future-vision-abliterated',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING],
      inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
      outputModalities: [MODALITY.TEXT],
      pricing: {
        input: { perMillionTokens: 0.09, currency: CURRENCY.USD },
        output: { perMillionTokens: 0.36, currency: CURRENCY.USD },
        cacheRead: { perMillionTokens: 0.01, currency: CURRENCY.USD },
        cacheWrite: { perMillionTokens: null, currency: CURRENCY.USD }
      }
    },
    {
      providerId: 'uncensoredlabs',
      modelId: 'malformed-pricing-sibling',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }
  ])
  expect(dtos[2]).not.toHaveProperty('pricing')
})
