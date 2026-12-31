import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import type { LanguageModelMiddleware, UIMessage } from 'ai'
import * as z from 'zod'

import { stripBedrockDottedVendorPrefix, VENDOR_PATTERNS } from '@cherrystudio/provider-registry'

import { noopLogger, type RuntimeLogger } from '../host'
import {
  type AnthropicCacheOptions,
  createAnthropicCacheMiddleware,
  transformAnthropicCacheParams as transformPortableAnthropicCacheParams
} from '../middlewares/anthropicCache'
import { createAnthropicThinkingBindingMiddleware } from '../middlewares/anthropicThinkingBinding'
import {
  createBedrockAnthropicCacheMiddleware,
  transformBedrockCacheParams
} from '../middlewares/bedrockAnthropicCache'
import { createReplayMiddleware, type ReplayMiddlewareOptions } from '../middlewares/conversationReplay'
import { createDeepseekDsmlParserMiddleware } from '../middlewares/deepseekDsml'
import {
  createDeepseekResponsesReasoningReplayMiddleware,
  createDeepseekResponsesToolOrderMiddleware
} from '../middlewares/deepseekResponses'
import { createFlattenTextContentMiddleware } from '../middlewares/flattenTextContent'
import {
  createGatewayAnthropicCacheMiddleware,
  gatewayUsageNormalizeMiddleware
} from '../middlewares/gatewayUsageNormalize'
import {
  createOmitSignedGeminiWhitespaceMiddleware,
  geminiCompatibleToolSignatures
} from '../middlewares/geminiSignatureReplay'
import { createGrokReasoningReplayMiddleware as createPortableGrokReasoningReplayMiddleware } from '../middlewares/grokReasoningReplay'
import { createNoThinkMiddleware } from '../middlewares/noThink'
import { createOpenrouterReasoningMiddleware } from '../middlewares/openrouterReasoning'
import { createQwenAnthropicWebToolsMiddleware } from '../middlewares/qwenAnthropicWebTools'
import { applyQwenEnableThinkingProviderOptions, createQwenThinkingMiddleware } from '../middlewares/qwenThinking'
import { createAnchoredReasoningExtraction } from '../middlewares/reasoningExtraction'
import { createStripReasoningReplayMiddleware } from '../middlewares/stripReasoningReplay'
import { ENDPOINT_TYPE, type EndpointType, type RuntimeModel } from '../types/model'
import {
  getLowerBaseModelName,
  getRawModelId,
  isAnthropicModel,
  isClaude45ReasoningModel,
  isClaude4SeriesModel,
  isClaude5SeriesModel,
  isDeepSeekModel,
  isQwen35to39Model,
  isQwenModel,
  isSupportedThinkingTokenQwenModel
} from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import {
  isAwsBedrockProvider,
  isOllamaProvider,
  isSupportEnableThinkingProvider,
  isVertexProvider,
  matchesPreset
} from '../types/providerPredicates'
import { SystemProviderIds } from '../types/systemProviderId'
import { resolveAnthropicCacheSettings, usesGatewayAutoCaching } from '../wire/anthropicCache'
import { mergeAnthropicBetaHeader, resolveAnthropicBetaHeaders } from '../wire/anthropicHeaders'
import { hasSignedGeminiWhitespace } from '../wire/geminiTextSignature'
import { getReplayEndpoint, isGeminiCompatibleChat, resolveReplayContract } from '../wire/replayContracts'
import type { RequestFeature } from './feature'
import { type AiPlugin, definePlugin, type StreamTextParams, type StreamTextResult } from './plugins'
import { providerToolPlugin } from './plugins/providerToolPlugin'
import { getReasoningTagName } from './reasoning'

export { transformBedrockCacheParams }

const DEFAULT_VOLATILE_PROMPT_VARIABLES = ['{{time}}', '{{datetime}}'] as const
const PRESERVED_THINKING_MODEL_RE = /^claude-(?:(?:opus|sonnet|haiku)-5-5|(?:fable|mythos)-5-[12])(?:-\d{8})?$/
const GROK_CLI_PROVIDER_ID = 'grok-cli'

const qwenWebFetchInputSchema = z.union([
  z.object({ url: z.string() }),
  z.object({ urls: z.array(z.string()).min(1), goal: z.string().optional() })
])

export interface PortableWireFeatureScope {
  readonly provider: RuntimeProvider
  readonly model: RuntimeModel
  readonly assistant?: { readonly prompt?: string }
  readonly endpointType: EndpointType | undefined
  readonly aiSdkProviderId: string
  readonly replayRouteId: string
  readonly sdkConfig: {
    readonly providerId: string
    readonly modelId: string
    readonly providerOptionsKey: string
    readonly providerSettings: object
  }
  readonly request: {
    readonly contextOwner?: string
    readonly reasoningEffort?: string
    readonly replayProviderState?: boolean
    readonly messages?: UIMessage[]
  }
  readonly reasoning: {
    readonly kind: string
    readonly emissions: readonly { readonly target: string }[]
  }
  readonly webToolRoutes?: {
    readonly webSearch?: string
    readonly webFetch?: string
  }
  readonly capabilities?: {
    readonly webSearchPluginConfig?: Record<string, any>
  }
  readonly mcpToolIds: ReadonlySet<string>
}

export interface PortableWireFeatureOptions {
  readonly dsmlLogger?: RuntimeLogger
  readonly noThinkLogger?: RuntimeLogger
  readonly volatilePromptVariables?: readonly string[]
  readonly runWithResponsesStoreObserver?: ReplayMiddlewareOptions['runWithResponsesStoreObserver']
}

export type PortableWireFeature<TScope extends PortableWireFeatureScope = PortableWireFeatureScope> = RequestFeature<
  TScope,
  AiPlugin<any, any>,
  any
>

function hasVolatilePromptVariables(
  assistant: { readonly prompt?: string } | undefined,
  volatileVars: readonly string[] = DEFAULT_VOLATILE_PROMPT_VARIABLES
): boolean {
  const prompt = assistant?.prompt
  return Boolean(prompt && volatileVars.some((variable) => prompt.includes(variable)))
}

function toAnthropicCacheOptions(
  provider: Pick<RuntimeProvider, 'settings'>,
  assistant: { readonly prompt?: string } | undefined,
  callerOwned: boolean,
  volatileVars?: readonly string[]
): AnthropicCacheOptions {
  const settings = resolveAnthropicCacheSettings(provider)
  return {
    ...settings,
    volatileSystemPrompt: hasVolatilePromptVariables(assistant, volatileVars),
    callerOwned
  }
}

export async function transformProviderAnthropicCacheParams(
  params: LanguageModelV3CallOptions,
  provider: Pick<RuntimeProvider, 'settings'>,
  assistant: { readonly prompt?: string } | undefined,
  callerOwned = false,
  volatileVars?: readonly string[]
): Promise<LanguageModelV3CallOptions> {
  return transformPortableAnthropicCacheParams(
    params,
    toAnthropicCacheOptions(provider, assistant, callerOwned, volatileVars)
  )
}

function getBedrockModelName(model: Pick<RuntimeModel, 'id' | 'apiModelId'>): string {
  return stripBedrockDottedVendorPrefix(getLowerBaseModelName(getRawModelId(model)))
}

/** Claude only: Bedrock rejects cache checkpoints on models without prompt caching (e.g. Llama, Mistral). */
export function isBedrockClaudeModel(model: Pick<RuntimeModel, 'id' | 'apiModelId'>): boolean {
  return VENDOR_PATTERNS.anthropic.test(getBedrockModelName(model))
}

/** Bedrock lists only the five-minute lifetime for Claude Opus 4.1; a `ttl` there can be rejected. */
export function supportsBedrockOneHourCache(model: Pick<RuntimeModel, 'id' | 'apiModelId'>): boolean {
  return !/^claude-opus-4-1(?:[-@:]|$)/.test(getBedrockModelName(model))
}

export function createDeepseekDsmlParserPlugin(logger: RuntimeLogger = noopLogger) {
  return definePlugin({
    name: 'deepseekDsmlParser',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createDeepseekDsmlParserMiddleware({ logger }))
    }
  })
}

export function createDeepseekResponsesReasoningReplayPlugin(providerOptionsKey = 'openai') {
  return definePlugin({
    name: 'deepseek-responses-reasoning-replay',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createDeepseekResponsesReasoningReplayMiddleware(providerOptionsKey))
    }
  })
}

export function createProviderGrokReasoningReplayMiddleware(
  providerId: string,
  modelId: string
): LanguageModelMiddleware {
  return createPortableGrokReasoningReplayMiddleware({
    providerId,
    modelId,
    isGrokCli: providerId === GROK_CLI_PROVIDER_ID
  })
}

function createGatewayUsageNormalizePlugin() {
  return definePlugin({
    name: 'gateway-usage-normalize',
    // Shape adapters belong directly against the provider. `post` makes this middleware
    // innermost, so it unwinds before the normal-phase usage-capture middleware.
    enforce: 'post',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(gatewayUsageNormalizeMiddleware)
    }
  })
}

function createGatewayAnthropicCachePlugin(provider: Pick<RuntimeProvider, 'settings'>) {
  const { ttl } = resolveAnthropicCacheSettings(provider)
  return definePlugin({
    name: 'gateway-anthropic-cache',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createGatewayAnthropicCacheMiddleware({ ttl }))
    }
  })
}

function createAnthropicCachePlugin(
  provider: Pick<RuntimeProvider, 'settings'>,
  assistant: { readonly prompt?: string } | undefined,
  callerOwned: boolean,
  volatileVars?: readonly string[]
) {
  return definePlugin({
    name: 'anthropic-cache',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(
        createAnthropicCacheMiddleware(toAnthropicCacheOptions(provider, assistant, callerOwned, volatileVars))
      )
    }
  })
}

function createBedrockAnthropicCachePlugin(supportsOneHourTtl: boolean) {
  return definePlugin({
    name: 'bedrock-anthropic-cache',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createBedrockAnthropicCacheMiddleware(supportsOneHourTtl))
    }
  })
}

function createAnthropicHeadersPlugin(
  model: RuntimeModel,
  provider: RuntimeProvider,
  serverWebSearch: boolean
): AiPlugin<StreamTextParams, StreamTextResult> {
  return definePlugin<StreamTextParams, StreamTextResult>({
    name: 'anthropic-headers',
    enforce: 'pre',
    transformParams: (params) => {
      const betas = resolveAnthropicBetaHeaders({
        isClaude45Reasoning: isClaude45ReasoningModel(model),
        isClaude4Series: isClaude4SeriesModel(model) || isClaude5SeriesModel(model),
        isVertex: isVertexProvider(provider),
        isBedrock: isAwsBedrockProvider(provider),
        serverWebSearch
      })
      const headers = mergeAnthropicBetaHeader(params.headers as Record<string, string> | undefined, betas)
      return headers === params.headers ? params : { ...params, headers }
    }
  })
}

const anthropicThinkingBindingPlugin = definePlugin({
  name: 'anthropic-thinking-binding',
  enforce: 'pre',
  configureContext: (context) => {
    context.middlewares ??= []
    context.middlewares.push(createAnthropicThinkingBindingMiddleware())
  }
})

export const gatewayUsageNormalizeFeature: PortableWireFeature = {
  name: 'gateway-usage-normalize',
  applies: () => true,
  contributeModelAdapters: () => [createGatewayUsageNormalizePlugin()]
}

export function createDeepseekDsmlParserFeature(logger: RuntimeLogger = noopLogger): PortableWireFeature {
  return {
    name: 'deepseek-dsml-parser',
    applies: (scope) => isDeepSeekModel(scope.model, scope.provider),
    contributeModelAdapters: () => [createDeepseekDsmlParserPlugin(logger)]
  }
}

export const deepseekDsmlParserFeature: PortableWireFeature = createDeepseekDsmlParserFeature()

export const deepseekResponsesReasoningReplayFeature: PortableWireFeature = {
  name: 'deepseek-responses-reasoning-replay',
  applies: (scope) =>
    getReplayEndpoint(scope.endpointType, scope.sdkConfig) === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    isDeepSeekModel(scope.model, scope.provider),
  contributeModelAdapters: (scope) => [createDeepseekResponsesReasoningReplayPlugin(scope.sdkConfig.providerOptionsKey)]
}

export const grokReasoningReplayFeature: PortableWireFeature = {
  name: 'grok-reasoning-replay',
  applies: (scope) => scope.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES,
  contributeModelAdapters: (scope) => [
    definePlugin({
      name: 'grok-reasoning-replay',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(
          createProviderGrokReasoningReplayMiddleware(scope.provider.id, getRawModelId(scope.model))
        )
      }
    })
  ]
}

export function createConversationStateReplayFeature(
  options?: Pick<PortableWireFeatureOptions, 'runWithResponsesStoreObserver'>
): PortableWireFeature {
  return {
    name: 'conversation-state-replay',
    applies: (scope) => {
      const endpoint = getReplayEndpoint(scope.endpointType, scope.sdkConfig)
      return (
        resolveReplayContract(scope) !== undefined ||
        (scope.sdkConfig.providerId !== SystemProviderIds.openrouter && isGeminiCompatibleChat(scope, endpoint)) ||
        (endpoint !== ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT && hasSignedGeminiWhitespace(scope.request.messages))
      )
    },
    contributeModelAdapters: (scope) => {
      const { replayRouteId, sdkConfig } = scope
      const contract = resolveReplayContract(scope)
      const endpoint = contract?.endpoint ?? getReplayEndpoint(scope.endpointType, sdkConfig)
      const nativeGemini = endpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      const compatibleGemini =
        (scope.request.replayProviderState === true || sdkConfig.providerId !== SystemProviderIds.openrouter) &&
        isGeminiCompatibleChat(scope, endpoint)
      const replayOptions = options?.runWithResponsesStoreObserver
        ? { runWithResponsesStoreObserver: options.runWithResponsesStoreObserver }
        : undefined
      return [
        definePlugin({
          name: 'conversation-state-replay',
          enforce: 'pre',
          configureContext: (context) => {
            context.middlewares ??= []
            if (!nativeGemini) {
              context.middlewares.push(createOmitSignedGeminiWhitespaceMiddleware())
            }
            if (contract) context.middlewares.push(createReplayMiddleware(replayRouteId, contract, replayOptions))
            if (compatibleGemini) context.middlewares.push(geminiCompatibleToolSignatures)
          }
        })
      ]
    }
  }
}

export const conversationStateReplayFeature: PortableWireFeature = createConversationStateReplayFeature()

export const reasoningExtractionFeature: PortableWireFeature = {
  name: 'reasoning-extraction',
  applies: (scope) =>
    scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || scope.endpointType === ENDPOINT_TYPE.OLLAMA_CHAT,
  contributeModelAdapters: (scope) => [
    definePlugin({
      name: 'reasoning-extraction',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares = context.middlewares || []
        context.middlewares.push(
          createAnchoredReasoningExtraction(getReasoningTagName(scope.model.id.toLowerCase()) || 'thinking')
        )
      }
    })
  ]
}

export const deepseekResponsesToolOrderFeature: PortableWireFeature = {
  name: 'deepseek-responses-tool-order',
  applies: (scope) =>
    getReplayEndpoint(scope.endpointType, scope.sdkConfig) === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    isDeepSeekModel(scope.model, scope.provider),
  contributeModelAdapters: () => [
    definePlugin({
      name: 'deepseek-responses-tool-order',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createDeepseekResponsesToolOrderMiddleware())
      }
    })
  ]
}

export function createAnthropicCacheFeature(volatileVars?: readonly string[]): PortableWireFeature {
  return {
    name: 'anthropic-cache',
    applies: (scope) =>
      scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES && resolveAnthropicCacheSettings(scope.provider).enabled,
    contributeModelAdapters: (scope) => [
      createAnthropicCachePlugin(scope.provider, scope.assistant, scope.request.contextOwner === 'caller', volatileVars)
    ]
  }
}

export const anthropicCacheFeature: PortableWireFeature = createAnthropicCacheFeature()

export const bedrockAnthropicCacheFeature: PortableWireFeature = {
  name: 'bedrock-anthropic-cache',
  applies: (scope) =>
    scope.aiSdkProviderId === 'bedrock' &&
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    resolveAnthropicCacheSettings(scope.provider).enabled &&
    isBedrockClaudeModel(scope.model),
  contributeModelAdapters: (scope) => [createBedrockAnthropicCachePlugin(supportsBedrockOneHourCache(scope.model))]
}

export const gatewayAnthropicCacheFeature: PortableWireFeature = {
  name: 'gateway-anthropic-cache',
  applies: (scope) => usesGatewayAutoCaching(scope.provider) && resolveAnthropicCacheSettings(scope.provider).enabled,
  contributeModelAdapters: (scope) => [createGatewayAnthropicCachePlugin(scope.provider)]
}

export const anthropicHeadersFeature: PortableWireFeature = {
  name: 'anthropic-headers',
  applies: (scope) =>
    Boolean(scope.assistant) &&
    isAnthropicModel(scope.model) &&
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    scope.aiSdkProviderId !== 'bedrock',
  contributeModelAdapters: (scope) => [
    createAnthropicHeadersPlugin(scope.model, scope.provider, scope.webToolRoutes?.webSearch === 'server')
  ]
}

export const flattenTextContentFeature: PortableWireFeature = {
  name: 'flatten-text-content',
  applies: (scope) =>
    scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS && scope.request.contextOwner !== 'caller',
  contributeModelAdapters: () => [
    definePlugin({
      name: 'flatten-text-content',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares = context.middlewares || []
        context.middlewares.push(createFlattenTextContentMiddleware())
      }
    })
  ]
}

export const anthropicThinkingBindingFeature: PortableWireFeature = {
  name: anthropicThinkingBindingPlugin.name,
  applies: ({ request, sdkConfig }) => {
    if (
      request.contextOwner === 'caller' ||
      sdkConfig.providerId !== 'anthropic' ||
      !PRESERVED_THINKING_MODEL_RE.test(sdkConfig.modelId)
    ) {
      return false
    }
    const settings = sdkConfig.providerSettings
    return (
      'baseURL' in settings &&
      typeof settings.baseURL === 'string' &&
      URL.parse(settings.baseURL)?.origin === 'https://api.anthropic.com'
    )
  },
  contributeModelAdapters: () => [anthropicThinkingBindingPlugin]
}

export const openrouterReasoningFeature: PortableWireFeature = {
  name: 'openrouter-reasoning',
  applies: (scope) => scope.sdkConfig.providerId === SystemProviderIds.openrouter,
  contributeModelAdapters: () => [
    definePlugin({
      name: 'openrouter-reasoning',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createOpenrouterReasoningMiddleware())
      }
    })
  ]
}

export function createNoThinkFeature(logger: RuntimeLogger = noopLogger): PortableWireFeature {
  return {
    name: 'no-think',
    applies: (scope) => matchesPreset(scope.provider, 'ovms') && scope.mcpToolIds.size > 0,
    contributeModelAdapters: () => [
      definePlugin({
        name: 'no-think',
        enforce: 'pre',
        configureContext: (context) => {
          context.middlewares = context.middlewares || []
          context.middlewares.push(createNoThinkMiddleware({ logger }))
        }
      })
    ]
  }
}

export const noThinkFeature: PortableWireFeature = createNoThinkFeature()

export const qwenThinkingFeature: PortableWireFeature = {
  name: 'qwen-thinking',
  applies: (scope) =>
    (Boolean(scope.assistant) || scope.request.reasoningEffort !== undefined) &&
    !isOllamaProvider(scope.provider) &&
    isSupportedThinkingTokenQwenModel(scope.model) &&
    !isQwen35to39Model(scope.model) &&
    !isSupportEnableThinkingProvider(scope.provider) &&
    scope.reasoning.kind !== 'omit',
  contributeModelAdapters: (scope) => [
    definePlugin({
      name: 'qwen-thinking',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares = context.middlewares || []
        context.middlewares.push(createQwenThinkingMiddleware(scope.reasoning.kind !== 'off'))
      }
    })
  ]
}

export const qwenEnableThinkingFeature: PortableWireFeature = {
  name: 'qwen-enable-thinking',
  applies: (scope) =>
    isQwenModel(scope.model) &&
    isSupportEnableThinkingProvider(scope.provider) &&
    scope.reasoning.kind !== 'omit' &&
    !scope.reasoning.emissions.some((e) => e.target === 'enable_thinking'),
  contributeModelAdapters: (scope) => [
    definePlugin({
      name: 'qwen-enable-thinking',
      enforce: 'pre',
      configureContext: (context) => {
        context.extensions.set('__qwenEnableThinkingKey', scope.sdkConfig.providerOptionsKey)
        context.extensions.set('__qwenEnableThinkingOn', scope.reasoning.kind !== 'off')
      },
      transformParams: (params, context) => {
        const key = context.extensions.get('__qwenEnableThinkingKey') as string | undefined
        const enabled = context.extensions.get('__qwenEnableThinkingOn') as boolean | undefined
        if (!key || enabled === undefined) return params

        return {
          ...params,
          providerOptions: applyQwenEnableThinkingProviderOptions(params.providerOptions, key, enabled)
        }
      }
    })
  ]
}

export const stripReasoningReplayFeature: PortableWireFeature = {
  name: 'strip-reasoning-replay',
  applies: (scope) =>
    scope.aiSdkProviderId === 'open-responses' && matchesPreset(scope.provider, SystemProviderIds.huggingface),
  contributeModelAdapters: () => [
    definePlugin({
      name: 'strip-reasoning-replay',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares = context.middlewares || []
        context.middlewares.push(createStripReasoningReplayMiddleware())
      }
    })
  ]
}

export const providerWebSearchFeature: PortableWireFeature = {
  name: 'provider-web-search',
  applies: (scope) => scope.webToolRoutes?.webSearch === 'server' && Boolean(scope.capabilities?.webSearchPluginConfig),
  contributeModelAdapters: (scope) => [providerToolPlugin('webSearch', scope.capabilities!.webSearchPluginConfig)]
}

export const providerUrlContextFeature: PortableWireFeature = {
  name: 'provider-url-context',
  applies: (scope) => scope.webToolRoutes?.webFetch === 'server',
  contributeModelAdapters: () => [providerToolPlugin('urlContext')]
}

export const qwenAnthropicWebToolsFeature: PortableWireFeature = {
  name: 'qwen-anthropic-web-tools',
  applies: (scope) =>
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    (matchesPreset(scope.provider, 'dashscope') || matchesPreset(scope.provider, 'qwencloud')),
  contributeModelAdapters: () => [
    definePlugin<StreamTextParams, StreamTextResult>({
      name: 'qwen-anthropic-web-tools',
      enforce: 'pre',
      transformParams: (params) => ({
        ...params,
        tools:
          params.tools &&
          Object.fromEntries(
            Object.entries(params.tools).map(([name, tool]) => [
              name,
              // Qwen returns urls + goal; preserve that input instead of triggering an AI repair for a finished server tool.
              tool.type === 'provider' && /^anthropic\.web_fetch_\d+$/.test(tool.id)
                ? { ...tool, inputSchema: qwenWebFetchInputSchema }
                : tool
            ])
          )
      }),
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createQwenAnthropicWebToolsMiddleware())
      }
    })
  ]
}

/** Portable wire features that run BEFORE context build / privacy redaction. */
export function createPortablePreContextWireFeatures<TScope extends PortableWireFeatureScope>(
  options?: PortableWireFeatureOptions
): readonly PortableWireFeature<TScope>[] {
  return [
    gatewayUsageNormalizeFeature,
    createDeepseekDsmlParserFeature(options?.dsmlLogger),
    deepseekResponsesReasoningReplayFeature,
    grokReasoningReplayFeature,
    createConversationStateReplayFeature({
      runWithResponsesStoreObserver: options?.runWithResponsesStoreObserver
    }),
    reasoningExtractionFeature
  ]
}

/** Portable wire features that run AFTER privacy redaction / image compression (split around toolSchemaCompatibility). */
export function createPortablePostRedactionWireFeatures<TScope extends PortableWireFeatureScope>(
  options?: PortableWireFeatureOptions
): {
  readonly beforeToolSchema: readonly PortableWireFeature<TScope>[]
  readonly afterToolSchema: readonly PortableWireFeature<TScope>[]
  readonly afterVideo: readonly PortableWireFeature<TScope>[]
} {
  return {
    beforeToolSchema: [
      deepseekResponsesToolOrderFeature,
      createAnthropicCacheFeature(options?.volatilePromptVariables),
      bedrockAnthropicCacheFeature,
      gatewayAnthropicCacheFeature,
      anthropicHeadersFeature,
      flattenTextContentFeature,
      anthropicThinkingBindingFeature
    ],
    afterToolSchema: [
      openrouterReasoningFeature,
      createNoThinkFeature(options?.noThinkLogger),
      qwenThinkingFeature,
      qwenEnableThinkingFeature,
      stripReasoningReplayFeature,
      providerWebSearchFeature,
      providerUrlContextFeature
    ],
    afterVideo: [qwenAnthropicWebToolsFeature]
  }
}
