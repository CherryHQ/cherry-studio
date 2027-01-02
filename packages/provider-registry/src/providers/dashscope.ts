import type { ImageGenerationSupport, ImageModeDef, ReasoningSupport } from '../schemas/model'
import type { ProviderModelOverride } from '../schemas/provider-models'
import type { ReasoningWireProfile } from '../schemas/reasoningWire'
import { fixedSamplingParameterSupport } from './parameterSupports'
import {
  effortChatWire,
  highMaxSupport,
  kimiK3Support,
  qwen38ChatWire,
  qwen38PreviewChatWire,
  qwen38PreviewSupport,
  qwen38Support,
  qwenChatWire
} from './qwenFamily'
import { defineProvider, type ProviderModelOffer } from './types'
import { EFFORT, modeWire } from './wires'

const qwen38WebSearchModelPrefixes = ['qwen3-8-flash', 'qwen3-8-max', 'qwen3-8-max-preview']

const qwen3ChatAgentMaxModelPrefixes = [
  'qwen3-7-max',
  'qwen3-6-max-preview',
  'qwen3-max',
  'qwen3-7-plus',
  'qwen3-6-plus',
  'qwen3-5-plus',
  'qwen3-6-flash',
  'qwen3-5-flash'
]

const qwen3WebSearchModelPrefixes = [...qwen38WebSearchModelPrefixes, ...qwen3ChatAgentMaxModelPrefixes]

const chatWebSearchModelPrefixes = [
  ...qwen3WebSearchModelPrefixes,
  'qwen-plus',
  'qwen-flash',
  'qwen-turbo',
  'qwq-plus',
  'qwen-plus-character',
  'deepseek-v3-2',
  'deepseek-v3-1',
  'deepseek-r1',
  'deepseek-v3'
]

// Exact ids avoid prefix-claiming off-table siblings such as `deepseek-v4-flash-vision-exp`.
const chatWebSearchModelIds = ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-1-flash', 'minimax-m2-1']

const hostedResponsesWebExtractorModelIds = ['glm-5-2', 'kimi-k3']

// Exact ids for qwen-plus / qwen-flash exclude `qwen-plus-character` / `qwen-flash-character`,
// which Bailian documents as Chat-only; `qwen-plus-2025-01-25` is excluded at raw-id level in provider.ts.
const responsesWebSearchModelIds = [
  'qwen-plus',
  'qwen-flash',
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-v4-1-flash',
  ...hostedResponsesWebExtractorModelIds
]

/** wanx2.x text-to-image SKUs share one parameter set on DashScope's async t2i transport. */
const wanxT2iSupports: ImageModeDef['supports'] = {
  addWatermark: { default: false, type: 'switch' },
  negativePrompt: { multiline: true, type: 'text' },
  numImages: { default: 1, max: 4, min: 1, type: 'range' },
  promptExtend: { default: true, type: 'switch' },
  seed: { type: 'text' },
  size: {
    default: '1024x1024',
    options: ['1024x1024', '1280x720', '720x1280', '1440x720', '720x1440'],
    render: 'chips',
    type: 'enum'
  }
}

const dashscopeMultimodalSyncTransport = {
  endpoint: '/api/v1/services/aigc/multimodal-generation/generation',
  isSync: true
} as const

/** qwen-image-3.0 / -pro serve both t2i and editing off one sync multimodal endpoint. */
const qwenImage3Mode: ImageModeDef = {
  supports: {
    addWatermark: { default: false, type: 'switch' },
    negativePrompt: { multiline: true, type: 'text' },
    numImages: { default: 1, max: 6, min: 1, type: 'range' },
    promptExtend: { default: true, type: 'switch' },
    seed: { type: 'text' },
    size: {
      default: 'auto',
      options: ['auto', '1328x1328', '1664x928', '928x1664', '1472x1140', '1140x1472'],
      render: 'chips',
      type: 'enum'
    }
  },
  vendorTransport: dashscopeMultimodalSyncTransport
}

const qwenImage3ImageGeneration = { modes: { edit: qwenImage3Mode, generate: qwenImage3Mode } }

// Frozen docs list only T2I, 1 output, and 1664x928 max (no size enum);
// keep size free-form text instead of copying qwen-image's sibling chips.
const qwenImage1SyncT2iMode: ImageModeDef = {
  supports: {
    addWatermark: { default: false, type: 'switch' },
    negativePrompt: { multiline: true, type: 'text' },
    numImages: { default: 1, max: 1, min: 1, type: 'range' },
    promptExtend: { default: true, type: 'switch' },
    seed: { type: 'text' },
    size: { type: 'text' }
  },
  vendorTransport: dashscopeMultimodalSyncTransport
}

const qwenImage20SizeOptions = ['2048x2048', '2688x1536', '1536x2688', '2368x1728', '1728x2368']

const qwenImage20Supports: ImageModeDef['supports'] = {
  addWatermark: { default: false, type: 'switch' },
  negativePrompt: { multiline: true, type: 'text' },
  numImages: { default: 1, max: 6, min: 1, type: 'range' },
  promptExtend: { default: true, type: 'switch' },
  seed: { type: 'text' },
  size: { default: '2048x2048', options: qwenImage20SizeOptions, render: 'chips', type: 'enum' }
}

const qwenImage20ImageGeneration: ImageGenerationSupport = {
  modes: {
    edit: {
      maxInputImages: 3,
      supports: {
        ...qwenImage20Supports,
        size: { options: qwenImage20SizeOptions, render: 'chips', type: 'enum' }
      },
      vendorTransport: dashscopeMultimodalSyncTransport
    },
    generate: {
      supports: qwenImage20Supports,
      vendorTransport: dashscopeMultimodalSyncTransport
    }
  }
}

const qwenImage21Supports: ImageModeDef['supports'] = {
  addWatermark: { default: false, type: 'switch' },
  numImages: { default: 1, max: 6, min: 1, type: 'range' },
  promptExtend: { default: true, type: 'switch' },
  seed: { type: 'text' },
  size: {
    default: 'auto',
    options: ['auto', '1024x1024', '2048x2048', '2688x1536', '1536x2688', '2368x1728', '1728x2368'],
    render: 'chips',
    type: 'enum'
  }
}

const qwenImage21ImageGeneration: ImageGenerationSupport = {
  modes: {
    edit: {
      maxInputImages: 10,
      supports: qwenImage21Supports,
      vendorTransport: dashscopeMultimodalSyncTransport
    },
    generate: {
      supports: qwenImage21Supports,
      vendorTransport: dashscopeMultimodalSyncTransport
    }
  }
}

const qwenImageEditMultiMode: ImageModeDef = {
  supports: {
    addWatermark: { default: false, type: 'switch' },
    negativePrompt: { multiline: true, type: 'text' },
    numImages: { default: 1, max: 6, min: 1, type: 'range' },
    promptExtend: { default: true, type: 'switch' },
    seed: { type: 'text' },
    size: {
      options: ['1024x1024', '2048x2048', '2688x1536', '1536x2688', '2368x1728', '1728x2368'],
      render: 'chips',
      type: 'enum'
    }
  },
  vendorTransport: dashscopeMultimodalSyncTransport
}

// Frozen CN docs omit both a size enum/default and a prompt_extend default for z-image-turbo;
// keep size free-form text and promptExtend without a default rather than copying qwencloud.
const zImageTurboMode: ImageModeDef = {
  supports: {
    numImages: { default: 1, max: 1, min: 1, type: 'range' },
    promptExtend: { type: 'switch' },
    seed: { type: 'text' },
    size: { type: 'text' }
  },
  vendorTransport: dashscopeMultimodalSyncTransport
}

const responsesEffortWire = modeWire(
  'reasoningEffort',
  { off: 'none', auto: EFFORT, effort: EFFORT },
  { autoEffort: 'xhigh' }
)

/**
 * Bailian's Responses API controls reasoning via `reasoning.effort` — seven tiers
 * (none/minimal/low/medium/high/xhigh/max) defaulting to `xhigh`; `thinking_budget` is NOT supported
 * there and `enable_thinking` is being retired
 * (help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses). Mirror the vendor default instead of
 * pinning a lower tier, so leaving reasoning unset doesn't silently weaken it. The chat contract keeps
 * qwen's native toggle + thinking_budget.
 *
 * `xhigh`/`max` are only served by 华北2（北京）and 新加坡; this provider's baseUrl is the mainland gateway.
 */
const qwenResponsesSupport: ReasoningSupport = {
  controls: [
    { kind: 'effort', values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'xhigh' }
  ],
  defaultEffort: 'xhigh',
  supportedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
}

/** `qwen3.8-max-preview` serves thinking mode only, so its Responses contract drops the `'none'` tier. */
const qwenResponsesThinkingOnlySupport: ReasoningSupport = {
  controls: [{ kind: 'effort', values: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'xhigh' }],
  defaultEffort: 'xhigh',
  supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
}

const qwen38PreviewResponsesWire: ReasoningWireProfile = modeWire(
  'reasoningEffort',
  { auto: EFFORT, effort: EFFORT },
  { autoEffort: 'xhigh' }
)

const minimaxM3Wire: ReasoningWireProfile = modeWire('thinking.type', {
  off: 'disabled',
  auto: 'adaptive',
  effort: 'adaptive'
})

const qwenChatModels = [
  'qwen-plus',
  'qwen-flash',
  'qwen-turbo',
  'qwen3-14b',
  'qwen3-32b',
  'qwen3-235b-a22b',
  'qwen3.5-9b',
  'qwen3.5-27b',
  'qwen3.5-35b-a3b',
  'qwen3.5-122b-a10b',
  'qwen3.5-397b-a17b',
  'qwen3.5-flash',
  'qwen3.5-plus',
  'qwen3.6-27b',
  'qwen3.6-35b-a3b',
  'qwen3.6-flash',
  'qwen3.6-plus',
  'qwen3.6-max-preview',
  'qwen3.7-plus',
  'qwen3.7-max',
  'qwen3-max',
  'qwen3-omni-flash',
  'qwen3-vl',
  'qwen3-vl-plus',
  'qwen3-vl-8b',
  'qwen3-vl-30b-a3b',
  'qwen3-vl-235b-a22b'
]

/**
 * SKUs Bailian serves over the Responses API (help.aliyun.com/zh/model-studio model support list).
 */
const responsesModels = new Set([
  'qwen-plus',
  'qwen-flash',
  'qwen-plus-character',
  'qwen3.5-27b',
  'qwen3.5-35b-a3b',
  'qwen3.5-122b-a10b',
  'qwen3.5-397b-a17b',
  'qwen3.5-flash',
  'qwen3.5-plus',
  'qwen3.6-35b-a3b',
  'qwen3.6-flash',
  'qwen3.6-plus',
  'qwen3.7-plus',
  'qwen3.7-max',
  'qwen3-max',
  'qwen3.8-flash',
  'qwen3.8-max',
  'qwen3.8-max-preview'
])

// Keep Chat as the default endpoint for these legacy aliases to avoid default-endpoint regressions:
// `qwen-plus-character` is Chat-only, while `qwen-plus` / `qwen-flash` also support Responses `web_search`.
const chatDefaultResponsesModels = new Set(['qwen-plus', 'qwen-flash', 'qwen-plus-character'])

/**
 * Per-model endpoint routing. The provider default stays Chat Completions, because endpoint selection
 * falls back to it for any model without `endpointTypes` — user-added custom models and models fetched
 * from `/models` that miss an override included. Only SKUs confirmed to serve Responses opt in here,
 * and every one of them keeps Chat Completions as a second, selectable endpoint: Bailian serves the
 * whole qwen line on Chat (help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions lists
 * qwen3.7-max / qwen3.6-plus / qwen3.6-flash / qwen3.8-max-preview among others), so NO model is
 * Responses-only. Per-endpoint web-search eligibility is declared in `serverTools` below. Everything
 * else inherits the safe chat default.
 */
const endpointPin = (modelId: string): Pick<ProviderModelOverride, 'endpointTypes'> =>
  chatDefaultResponsesModels.has(modelId)
    ? { endpointTypes: ['openai-chat-completions', 'openai-responses'] }
    : responsesModels.has(modelId)
      ? { endpointTypes: ['openai-responses', 'openai-chat-completions'] }
      : {}

const qwenReasoningOverrides: ProviderModelOffer[] = qwenChatModels.map((apiModelId) => ({
  apiModelId,
  ...endpointPin(apiModelId),
  reasoningContracts: {
    'openai-chat-completions': { wire: qwenChatWire },
    'openai-responses': { support: qwenResponsesSupport, wire: responsesEffortWire }
  }
}))

const endpointReasoningOverrides: ProviderModelOffer[] = [
  ...qwenReasoningOverrides,
  {
    apiModelId: 'qwen3.8-flash',
    modelId: 'qwen3-8-flash',
    name: 'Qwen3.8 Flash',
    ...endpointPin('qwen3.8-flash'),
    reasoningContracts: {
      'openai-chat-completions': { support: qwen38Support, wire: qwen38ChatWire },
      'openai-responses': { support: qwenResponsesSupport, wire: responsesEffortWire }
    }
  },
  {
    apiModelId: 'qwen3.8-max',
    modelId: 'qwen3-8-max',
    name: 'Qwen3.8 Max',
    ...endpointPin('qwen3.8-max'),
    reasoningContracts: {
      'openai-chat-completions': { support: qwen38Support, wire: qwen38ChatWire },
      'openai-responses': { support: qwenResponsesSupport, wire: responsesEffortWire }
    }
  },
  {
    apiModelId: 'qwen3.8-max-preview',
    modelId: 'qwen3-8-max-preview',
    name: 'Qwen3.8 Max Preview',
    ...endpointPin('qwen3.8-max-preview'),
    reasoningContracts: {
      'openai-chat-completions': { support: qwen38PreviewSupport, wire: qwen38PreviewChatWire },
      'openai-responses': { support: qwenResponsesThinkingOnlySupport, wire: qwen38PreviewResponsesWire }
    }
  },
  {
    apiModelId: 'minimax-m3',
    ...endpointPin('minimax-m3'),
    reasoningContracts: {
      'openai-chat-completions': {
        support: { controls: [{ kind: 'toggle', default: true }] },
        wire: minimaxM3Wire
      }
    }
  },
  ...['deepseek-v4-pro', 'deepseek-v4-flash', 'glm-5', 'glm-5.1', 'glm-5.2'].map((apiModelId) => ({
    apiModelId,
    ...endpointPin(apiModelId),
    reasoningContracts: {
      'openai-chat-completions': { support: highMaxSupport, wire: effortChatWire }
    }
  })),
  {
    apiModelId: 'kimi/kimi-k3',
    modelId: 'kimi-k3',
    ...endpointPin('kimi-k3'),
    // Bailian forwards to Moonshot's backend, whose fixed sampling lock applies unchanged.
    parameterSupport: fixedSamplingParameterSupport,
    reasoningContracts: {
      'openai-chat-completions': { support: kimiK3Support, wire: effortChatWire }
    }
  },
  // Web-search rows for SKUs with no reasoning contract above. Bailian's wire ids keep the vendor's dots
  // and casing, while catalog `modelId`s are normalized — so carry an explicit `apiModelId` wherever the
  // two differ, otherwise the request would send the normalized spelling and fail.
  // (`qwen-flash-character` / `qwen3.5-ocr` are not in the catalog yet — skipped.)
  ...(
    [
      { apiModelId: 'qwq-plus' },
      { apiModelId: 'qwen-plus-character' },
      { apiModelId: 'deepseek-r1' },
      { apiModelId: 'deepseek-v3' },
      { apiModelId: 'deepseek-v3.2', modelId: 'deepseek-v3-2' },
      { apiModelId: 'deepseek-v3.1', modelId: 'deepseek-v3-1' },
      { apiModelId: 'Moonshot-Kimi-K2-Instruct', modelId: 'kimi-k2' },
      { apiModelId: 'MiniMax-M2.1', modelId: 'minimax-m2-1' }
    ] satisfies ProviderModelOffer[]
  ).map((row) => ({ ...row, ...endpointPin(row.modelId ?? row.apiModelId) }))
]

export default defineProvider({
  id: 'dashscope',
  // Chat Completions stays the provider default: it is the fallback for every model that arrives without
  // `endpointTypes` (custom models, `/models` discoveries with no override), and Bailian serves it far
  // more widely than Responses. Responses is opted into per model via `endpointPin`.
  // Rebranded to Qwen AI Platform (mainland China); the 'dashscope' id stays
  // unchanged so existing users' keys and configs keep working (ref #18432).
  name: 'Qianwen AI platform - CN',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://maas.qianwenaiapi.com/apps/anthropic'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/',
      reasoningFormat: { type: 'openai-chat' }
    },
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1/',
      reasoningFormat: { type: 'openai-responses' }
    }
  },
  serverTools: [
    {
      id: 'web-search',
      modelScope: 'model-dependent',
      modelIdPrefixes: chatWebSearchModelPrefixes,
      modelIds: chatWebSearchModelIds,
      endpointTypes: ['openai-chat-completions']
    },
    {
      id: 'web-search',
      modelScope: 'model-dependent',
      modelIdPrefixes: qwen3WebSearchModelPrefixes,
      modelIds: responsesWebSearchModelIds,
      endpointTypes: ['openai-responses']
    },
    // Chat agent_max covers pre-3.8 Qwen3 plus exact qwen-plus/qwen-flash (Qwen3.8 Chat only supports turbo/max);
    // Responses web_extractor covers all Qwen3.x plus hosted glm-5-2/kimi-k3 (wire-id gated in provider.ts).
    {
      id: 'url-context',
      modelScope: 'model-dependent',
      modelIdPrefixes: qwen3ChatAgentMaxModelPrefixes,
      modelIds: ['qwen-plus', 'qwen-flash'],
      endpointTypes: ['openai-chat-completions']
    },
    {
      id: 'url-context',
      modelScope: 'model-dependent',
      modelIdPrefixes: qwen3WebSearchModelPrefixes,
      modelIds: hostedResponsesWebExtractorModelIds,
      endpointTypes: ['openai-responses']
    },
    // https://platform.qianwenai.com/docs/developer-guides/tool-calling/web-scraping
    ...(['web-search', 'url-context'] as const).map((id) => ({
      id,
      modelScope: 'model-dependent' as const,
      modelIdPrefixes: [
        'qwen3-7-max',
        'qwen3-7-plus',
        'qwen3-7-flash',
        'qwen3-6-plus',
        'qwen3-6-flash',
        'qwen3-5-plus',
        'qwen3-5-flash'
      ],
      modelIds: [
        'qwen3-8-max',
        'qwen3-8-flash',
        'qwen3-8-27b',
        'qwen3-8-2-4t-a95b',
        'deepseek-v4-pro',
        'deepseek-v4-flash',
        'deepseek-v4-1-flash',
        'glm-5-2',
        'kimi-k3'
      ],
      endpointTypes: ['anthropic-messages' as const]
    }))
  ],
  metadata: {
    website: {
      apiKey: 'https://platform.qianwenai.com/home/api-keys?utm_content=g_20000003252',
      docs: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/first-api-call',
      models:
        'https://platform.qianwenai.com/docs/developer-guides/getting-started/model-selection?utm_content=g_20000003253',
      official: 'https://www.qianwenai.com/'
    }
  },
  overrides: [
    ...endpointReasoningOverrides,
    {
      apiModelId: 'qwen-image',
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              negativePrompt: { multiline: true, type: 'text' },
              numImages: { default: 1, max: 4, min: 1, type: 'range' },
              promptExtend: { default: true, type: 'switch' },
              seed: { type: 'text' },
              size: {
                default: '1328x1328',
                options: ['1664x928', '1472x1140', '1328x1328', '1140x1472', '928x1664'],
                render: 'chips',
                type: 'enum'
              }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/text2image/image-synthesis' }
          }
        }
      },
      modelId: 'qwen-image'
    },
    {
      apiModelId: 'qwen-image-3.0',
      imageGeneration: qwenImage3ImageGeneration,
      modelId: 'qwen-image-3-0'
    },
    {
      apiModelId: 'qwen-image-3.0-pro',
      imageGeneration: qwenImage3ImageGeneration,
      modelId: 'qwen-image-3-0-pro'
    },
    {
      apiModelId: 'qwen-image-edit',
      imageGeneration: {
        modes: {
          edit: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              negativePrompt: { multiline: true, type: 'text' },
              seed: { type: 'text' }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/multimodal-generation/generation', isSync: true }
          }
        }
      },
      modelId: 'qwen-image-edit'
    },
    {
      apiModelId: 'qwen-image-max',
      imageGeneration: { modes: { generate: qwenImage1SyncT2iMode } },
      modelId: 'qwen-image-max'
    },
    {
      apiModelId: 'qwen-image-plus',
      imageGeneration: { modes: { generate: qwenImage1SyncT2iMode } },
      modelId: 'qwen-image-plus'
    },
    {
      apiModelId: 'qwen-image-2.0',
      imageGeneration: qwenImage20ImageGeneration,
      modelId: 'qwen-image-2-0'
    },
    {
      apiModelId: 'qwen-image-2.0-pro',
      imageGeneration: qwenImage20ImageGeneration,
      modelId: 'qwen-image-2-0-pro'
    },
    {
      apiModelId: 'qwen-image-2.1-pro',
      imageGeneration: qwenImage21ImageGeneration,
      modelId: 'qwen-image-2-1-pro'
    },
    {
      apiModelId: 'qwen-image-2.1-turbo',
      imageGeneration: qwenImage21ImageGeneration,
      modelId: 'qwen-image-2-1-turbo'
    },
    {
      apiModelId: 'qwen-image-edit-max',
      imageGeneration: { modes: { edit: qwenImageEditMultiMode } },
      modelId: 'qwen-image-edit-max'
    },
    {
      apiModelId: 'qwen-image-edit-plus',
      imageGeneration: { modes: { edit: qwenImageEditMultiMode } },
      modelId: 'qwen-image-edit-plus'
    },
    {
      apiModelId: 'z-image-turbo',
      imageGeneration: { modes: { generate: zImageTurboMode } },
      modelId: 'z-image-turbo'
    },
    {
      apiModelId: 'qwen-mt-image',
      capabilities: { force: ['image-generation'] },
      imageGeneration: {
        modes: {
          edit: {
            requirePrompt: false,
            supports: {
              sourceLang: {
                default: 'auto',
                options: ['auto', 'zh', 'en', 'ja', 'ko', 'fr', 'es', 'ru', 'de'],
                type: 'enum'
              },
              targetLang: { default: 'en', options: ['en', 'zh', 'ja', 'ko', 'fr', 'es', 'ru', 'de'], type: 'enum' }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/image2image/image-synthesis' }
          }
        }
      },
      inputModalities: ['image'],
      modelId: 'qwen-mt-image',
      name: 'Qwen MT Image',
      outputModalities: ['image'],
      ownedBy: 'alibaba'
    },
    {
      apiModelId: 'wan2.5-i2i-preview',
      capabilities: { force: ['image-generation'] },
      imageGeneration: {
        modes: {
          edit: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              negativePrompt: { multiline: true, type: 'text' },
              numImages: { default: 1, max: 4, min: 1, type: 'range' },
              promptExtend: { default: true, type: 'switch' },
              seed: { type: 'text' },
              size: {
                default: '1280x1280',
                options: ['1280x1280', '1024x1024', '1664x928', '928x1664'],
                render: 'chips',
                type: 'enum'
              }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/image2image/image-synthesis' }
          }
        }
      },
      inputModalities: ['text', 'image'],
      modelId: 'wan2-5-i2i-preview',
      name: 'Wan 2.5 i2i Preview',
      outputModalities: ['image'],
      ownedBy: 'alibaba'
    },
    {
      apiModelId: 'wan2.6-image',
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              enableInterleave: { default: true, type: 'switch' },
              imageResolution: { default: '1K', options: ['1K', '2K'], render: 'chips', type: 'enum' },
              negativePrompt: { multiline: true, type: 'text' },
              numImages: { default: 1, max: 4, min: 1, type: 'range' },
              promptExtend: { default: true, type: 'switch' },
              seed: { type: 'text' }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/image-generation/generation' }
          }
        }
      },
      modelId: 'wan2-6-image'
    },
    {
      apiModelId: 'wan2.7-image',
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              imageResolution: { default: '2K', options: ['1K', '2K'], render: 'chips', type: 'enum' },
              numImages: { default: 1, max: 4, min: 1, type: 'range' },
              seed: { type: 'text' },
              thinkingMode: { default: true, type: 'switch' }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/image-generation/generation' }
          }
        }
      },
      modelId: 'wan2-7-image'
    },
    {
      apiModelId: 'wan2.7-image-pro',
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              imageResolution: { default: '2K', options: ['1K', '2K', '4K'], render: 'chips', type: 'enum' },
              numImages: { default: 1, max: 4, min: 1, type: 'range' },
              seed: { type: 'text' },
              thinkingMode: { default: true, type: 'switch' }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/image-generation/generation' }
          }
        }
      },
      modelId: 'wan2-7-image-pro'
    },
    {
      apiModelId: 'wanx-v1',
      capabilities: { force: ['image-generation'] },
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              negativePrompt: { multiline: true, type: 'text' },
              numImages: { default: 1, max: 4, min: 1, type: 'range' },
              refMode: { default: 'repaint', options: ['repaint', 'refonly'], type: 'enum' },
              refStrength: { default: 0.5, max: 1, min: 0, step: 0.05, type: 'range' },
              seed: { type: 'text' },
              size: {
                default: '1024x1024',
                options: ['1024x1024', '720x1280', '1280x720', '768x1152'],
                render: 'chips',
                type: 'enum'
              },
              style: {
                default: '<auto>',
                options: [
                  '<auto>',
                  '<photography>',
                  '<portrait>',
                  '<3d cartoon>',
                  '<anime>',
                  '<oil painting>',
                  '<watercolor>',
                  '<sketch>',
                  '<chinese painting>',
                  '<flat illustration>'
                ],
                type: 'enum'
              }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/text2image/image-synthesis' }
          }
        }
      },
      inputModalities: ['text', 'image'],
      modelId: 'wanx-v1',
      name: 'Wanx v1',
      outputModalities: ['image'],
      ownedBy: 'alibaba'
    },
    {
      apiModelId: 'wanx2.0-t2i-turbo',
      capabilities: { force: ['image-generation'] },
      imageGeneration: {
        modes: {
          generate: {
            supports: wanxT2iSupports,
            vendorTransport: { endpoint: '/api/v1/services/aigc/text2image/image-synthesis' }
          }
        }
      },
      inputModalities: ['text'],
      modelId: 'wanx2-0-t2i-turbo',
      name: 'Wanx 2.0 T2I Turbo',
      outputModalities: ['image'],
      ownedBy: 'alibaba'
    },
    {
      apiModelId: 'wanx2.1-imageedit',
      capabilities: { force: ['image-generation'] },
      imageGeneration: {
        modes: {
          edit: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              bottomScale: { default: 1, max: 2, min: 1, step: 0.05, type: 'range' },
              function: {
                default: 'stylization_all',
                options: [
                  'stylization_all',
                  'stylization_local',
                  'description_edit',
                  'description_edit_with_mask',
                  'remove_watermark',
                  'expand',
                  'super_resolution',
                  'colorization',
                  'doodle',
                  'control_cartoon_feature'
                ],
                type: 'enum'
              },
              isSketch: { default: false, type: 'switch' },
              leftScale: { default: 1, max: 2, min: 1, step: 0.05, type: 'range' },
              numImages: { default: 1, max: 4, min: 1, type: 'range' },
              rightScale: { default: 1, max: 2, min: 1, step: 0.05, type: 'range' },
              seed: { type: 'text' },
              strength: { default: 0.5, max: 1, min: 0, step: 0.05, type: 'range' },
              topScale: { default: 1, max: 2, min: 1, step: 0.05, type: 'range' },
              upscaleFactor: { default: 2, max: 4, min: 1, step: 1, type: 'range' }
            },
            vendorTransport: { endpoint: '/api/v1/services/aigc/image2image/image-synthesis' }
          }
        }
      },
      inputModalities: ['text', 'image'],
      modelId: 'wanx2-1-imageedit',
      name: 'Wanx 2.1 Image Edit',
      outputModalities: ['image'],
      ownedBy: 'alibaba'
    },
    {
      apiModelId: 'wanx2.1-t2i-plus',
      capabilities: { force: ['image-generation'] },
      imageGeneration: {
        modes: {
          generate: {
            supports: wanxT2iSupports,
            vendorTransport: { endpoint: '/api/v1/services/aigc/text2image/image-synthesis' }
          }
        }
      },
      inputModalities: ['text'],
      modelId: 'wanx2-1-t2i-plus',
      name: 'Wanx 2.1 T2I Plus',
      outputModalities: ['image'],
      ownedBy: 'alibaba'
    },
    {
      apiModelId: 'wanx2.1-t2i-turbo',
      capabilities: { force: ['image-generation'] },
      imageGeneration: {
        modes: {
          generate: {
            supports: wanxT2iSupports,
            vendorTransport: { endpoint: '/api/v1/services/aigc/text2image/image-synthesis' }
          }
        }
      },
      inputModalities: ['text'],
      modelId: 'wanx2-1-t2i-turbo',
      name: 'Wanx 2.1 T2I Turbo',
      outputModalities: ['image'],
      ownedBy: 'alibaba'
    }
  ]
})
