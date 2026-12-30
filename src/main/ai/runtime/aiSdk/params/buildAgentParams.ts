import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { stepCountIs, type StopCondition, type ToolSet, type UIMessage } from 'ai'
import { isPlainObject, omit } from 'es-toolkit'

import { application } from '@application'
import { type AiPlugin, definePlugin } from '@cherrystudio/ai-core'
import { assistantDataService } from '@data/services/AssistantService'
import { projectRuntimeReasoning, providerRegistryService } from '@data/services/ProviderRegistryService'
import { topicService } from '@data/services/TopicService'
import { loggerService } from '@logger'
import { resolveRequestedMaxOutputTokens } from '@main/ai/contextBuild/resolveOutputReservation'
import { buildMcpInstructionsContext } from '@main/ai/mcp/serverInstructions'
import { collectMcpToolResources } from '@main/ai/messages/mcpToolResources'
import { bindChatApprovals } from '@main/ai/toolApproval/chatGate'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import type { AutomationRun } from '@main/services/automation'
import { knowledgeMcp } from '@main/services/plugins/builtin/knowledge/plugin'
import {
  browserPlugin,
  isAutomationSurfaceEnabled,
  isPluginToolEnabled,
  citableToolNames,
  computerUsePlugin,
  genUiPlugin,
  isBuiltinEnabled,
  imagePlugin,
  webPlugin,
  knowledgePlugin
} from '@main/services/plugins/builtinAgentPlugins'
import { getProviderById, getProviderForCapability, isPermanentWebSearchConfigError } from '@main/services/webSearch'
import { mergeHeaders } from '@main/utils/http'
import { FS_READ_TOOL_NAME } from '@shared/ai/builtinTools'
import type { CompactionSink } from '@shared/ai/compaction'
import type { WebSearchCapability } from '@shared/data/preference/preferenceTypes'
import { isCodexProviderId } from '@shared/data/presets/codex'
import {
  type Assistant,
  DEFAULT_ASSISTANT_SETTINGS,
  MAX_TOOL_CALLS,
  MIN_TOOL_CALLS
} from '@shared/data/types/assistant'
import { createUniqueModelId, ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getBaseModelName, isFunctionCallingModel } from '@shared/utils/model'
import { clampOutputBudget, resolveOutputBudgetCeiling } from '@shared/utils/outputBudget'
import {
  finalizeWebToolRoutes,
  isSupportFastMode,
  isSystemProvider,
  matchesPreset,
  resolveEndpointDialect,
  resolveWebToolRoutes,
  type WebToolRoutes
} from '@shared/utils/provider'
import { getWebSearchFallbackProviderIds, resolveReadyWebSearchProvider } from '@shared/utils/webSearch'

import { resolveRequestContextSettings } from '../../../contextBuild/resolveRequestContextSettings'
import type { FileAttachmentRef } from '../../../messages/attachmentTypes'
import { collectRetainedContext, type RetainedContext } from '../../../messages/retainedContext'
import {
  applyHttpTrace,
  type AgentRuntimeTraceContext,
  type ProviderExchangeAttempt,
  resolveHttpTraceAttempt
} from '../../../observability'
import { CODEX_SKIP_WEBSOCKET } from '../../../provider/codex'
import { buildConversationHeaders } from '../../../provider/conversationHeader'
import type { ServingCredentialReceipt } from '../../../provider/credential'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint } from '../../../provider/endpoint'
import { resolveSdkConfig } from '../../../provider/sdkConfig'
import { getReplayRouteId } from '../../../replay/routePolicy'
import type { RequestContext } from '../../../tools/adapters/aiSdk/context'
import { applyDeferExposition } from '../../../tools/adapters/aiSdk/exposition/applyDeferExposition'
import { syncMcpToolsToRegistry } from '../../../tools/adapters/aiSdk/mcp/mcpTools'
import {
  resolveAssistantMcpToolIds,
  resolveMcpResourceServers
} from '../../../tools/adapters/aiSdk/mcp/resolveAssistantMcpTools'
import { createMcpAliasMiddleware } from '../../../tools/adapters/aiSdk/mcpAliasMiddleware'
import { registry, ToolRegistry } from '../../../tools/adapters/aiSdk/registry'
import { createAiRepair } from '../../../tools/adapters/aiSdk/repair'
import type { ToolEntry } from '../../../tools/adapters/aiSdk/types'
import { GEN_UI_TOOL_NAME } from '../../../tools/genUi'
import { resolveConfiguredPaintingModel } from '../../../tools/painting'
import type { AiChatRequest, AppProviderId, CallOverrides } from '../../../types'
import {
  adjustMaxOutputTokensForReasoning,
  filterStandardParams,
  getTemperature,
  getTopP,
  stripUnsupportedModelParams
} from '../../../utils/modelParameters'
import {
  applyServiceTierToProviderOptions,
  buildCapabilityProviderOptions,
  extractAiSdkStandardParams,
  mergeCustomProviderParameters,
  resolveServiceTierWireValue
} from '../../../utils/options'
import type { PromptProgressSink } from '../../../utils/promptProgressFetch'
import { getCustomParameters } from '../../../utils/reasoning'
import {
  normalizeRequestedSelection,
  resolveReasoningInvocation,
  type ResolvedReasoningKind
} from '../../../utils/reasoningSerializers'
import { createToolCallLimitStopCondition } from '../loop/toolLoopTermination'
import type { AgentLoopHooks, AgentOptions } from '../loop/types'
import { observeChatBodyPlugin } from '../retry/chatBodyRetry'
import { withoutChatStreamUsage } from '../retry/chatStreamOptionsRetry'
import { assembleSystemPrompt } from './assembleSystemPrompt'
import { buildTelemetry } from './buildTelemetry'
import { resolveCapabilities } from './capabilities'
import { collectFromFeatures, type FeatureContributions } from './collectFromFeatures'
import { createCustomParamsFetch, selectCustomBodyParameters } from './customParamsFetch'
import type { RequestFeature } from './feature'
import { hasAnchorRow } from './features/contextBuild'
import { INTERNAL_FEATURES } from './features/internalFeatures'
import { maybeCreatePrivacyRedactionPlugin } from './features/privacyRedaction'
import { providerErrorBoundaryPlugin } from './features/providerErrorBoundary'
import { type NativeFileSupport, resolveNativeFileSupport } from './nativeFileSupport'
import type { RequestScope, SdkConfig } from './scope'

const logger = loggerService.withContext('buildAgentParams')
const NO_WEB_TOOL_ROUTES: WebToolRoutes = { webSearch: 'none', webFetch: 'none' }

export interface BuildAgentParamsInput {
  traceContext?: AgentRuntimeTraceContext
  providerExchangeAttempt?: ProviderExchangeAttempt
  promptProgressSink?: PromptProgressSink
  request: AiChatRequest & {
    system?: string
    messageId?: string
    messages?: UIMessage[]
    /** Raw-path surviving context from the chat provider (see AiStreamRequest.retainedContext). */
    retainedContext?: RetainedContext
  }
  signal: AbortSignal | undefined
  provider: Provider
  model: Model
  assistant?: Assistant
  /** Caller-supplied features merged after `INTERNAL_FEATURES`. */
  extraFeatures?: readonly RequestFeature[]
  /** Late-bound request usage middleware for nested tool-repair calls. */
  getRepairUsagePlugins?: () => AiPlugin[]
  /** Reports compaction progress to the UI; absent when there is no live stream. */
  compactionSink?: CompactionSink
}

export interface BuiltAgentParams {
  sdkConfig: SdkConfig
  replayRouteId: string
  endpointType: EndpointType | undefined
  /** Non-secret receipt for the credential path selected for this request. */
  credentialReceipt: ServingCredentialReceipt
  tools: ToolSet | undefined
  plugins: AiPlugin<any, any>[]
  system: string | undefined
  options: AgentOptions
  /** Hook contributions from features — caller composes with its own internal hooks. */
  hookParts: ReadonlyArray<Partial<AgentLoopHooks>>
  /** Attachment routing inputs for `prepareChatMessages` (chat path). */
  nativeFileSupport: NativeFileSupport
  fileAttachments: FileAttachmentRef[]
}

export async function buildAgentParams(input: BuildAgentParamsInput): Promise<BuiltAgentParams> {
  const { request, signal, provider, model, assistant, extraFeatures, compactionSink } = input

  const resolvedEndpoint = resolveEffectiveEndpoint(provider, model)
  const { sdkConfig, credentialReceipt } = await resolveSdkConfig(
    provider,
    model,
    resolvedEndpoint,
    request.apiKeyOverride,
    request.utilityTask,
    input.promptProgressSink
  )
  const replayRouteId = getReplayRouteId(provider.id, resolvedEndpoint.endpointType, sdkConfig)
  applyHttpTrace(sdkConfig.providerSettings, {
    attempt: request.utilityTask
      ? undefined
      : resolveHttpTraceAttempt(
          input.providerExchangeAttempt?.topicId ?? request.conversation.topicId,
          input.providerExchangeAttempt?.messageId ?? request.messageId,
          input.providerExchangeAttempt
        ),
    topicId: input.traceContext?.topicId ?? request.conversation.topicId,
    modelName: model.name ?? model.id
  })
  // Prefer the request-carried retained context: the persistent chat provider
  // computes it from the RAW message path, so attachments and persisted tool
  // outputs folded away by durable compaction stay readable via read_file /
  // fs_read. Scanning `messages` only sees the served (post-fold) view — the
  // fallback is for providers that never fold (temporary chat, agent).
  const retained = request.retainedContext ?? collectRetainedContext(request.messages ?? [])
  const fileAttachments = retained.fileAttachments
  const hasFileAttachments = fileAttachments.length > 0
  // Resolved before tool selection (fs_read's applies gate) and the tool
  // context (fs_read's per-call cap follows the effective persist threshold).
  const { contextSettings, compressionModel } = await resolveRequestContextSettings(
    model,
    request.conversation,
    request.contextOwner === 'caller' ? { enabled: false } : assistant?.settings.contextSettings
  )
  const hasPersistedOutputs = retained.persistedOutputPaths.size > 0
  // A marker minted on the last permitted tool step can never be read back —
  // the producing tool consumes that step and the loop ends.
  const hasReadBackStep = resolveToolCallLimit(assistant) > 1
  // Every condition a <persisted-output> marker needs to appear this request;
  // `resolveTruncateStorage` reuses the result rather than re-querying the row.
  const canOffloadToolOutputs =
    contextSettings.enabled && request.contextOwner !== 'caller' && hasAnchorRow(request.messageId) && hasReadBackStep
  const knowledgeBaseIds = resolveKnowledgeBaseScope(assistant?.knowledgeBaseIds, request.knowledgeBaseIds)
  const toolSignals =
    request.contextOwner !== 'caller' && !request.disableTools && canModelConsumeTools(model)
      ? await resolveRequestToolSignals(request, assistant)
      : undefined
  const webToolRoutes =
    request.contextOwner === 'caller'
      ? NO_WEB_TOOL_ROUTES
      : await resolveRequestWebToolRoutes(model, provider, assistant, {
          endpointType: resolvedEndpoint.endpointType,
          hasFunctionToolSignals: toolSignals
            ? toolSignals.browserEnabled === true ||
              toolSignals.computerUseEnabled === true ||
              toolSignals.genUiEnabled ||
              toolSignals.mcpToolIds.size > 0 ||
              // Same `applies` gate the mcp_resource_* tools use, so a resource-only assistant is not
              // mistaken for a request that loads no function tool.
              toolSignals.mcpResourceServerIds.size > 0 ||
              // Mirrors the KB tools' own `applies`: owning a base is not enough, this request must also
              // scope one. ORing the two made every user with any KB look like a function-tool conflict,
              // which withheld the server web-search route on Gemini 2.5 for requests that load no tool.
              (toolSignals.hasAnyKnowledgeBase && knowledgeBaseIds.length > 0) ||
              hasFileAttachments ||
              Object.keys(request.callOverrides?.tools ?? {}).length > 0 ||
              (assistant?.settings.enableGenerateImage === true && isPluginToolEnabled(imagePlugin, 'generate_image'))
            : false,
          reasoningEffort: request.reasoningEffort ?? assistant?.settings.reasoning_effort
        })
  const { tools, deferredEntries, citableTools, mcpToolIds, mcpResourceServerIds, mcpServerIds } = toolSignals
    ? await resolveTools(
        request,
        assistant,
        model,
        hasFileAttachments,
        knowledgeBaseIds,
        webToolRoutes,
        toolSignals,
        hasPersistedOutputs,
        canOffloadToolOutputs
      )
    : {
        tools: request.contextOwner === 'caller' && !request.disableTools ? request.callOverrides?.tools : undefined,
        deferredEntries: [] as ToolEntry[],
        citableTools: [],
        mcpToolIds: new Set<string>(),
        mcpResourceServerIds: new Set<string>(),
        mcpServerIds: new Set<string>()
      }
  const hasFunctionTools = tools !== undefined && Object.keys(tools).length > 0
  const finalWebToolRoutes = finalizeWebToolRoutes(webToolRoutes, model, provider, hasFunctionTools)
  const capabilities = assistant
    ? resolveCapabilities(model, provider, assistant, {
        webToolRoutes: finalWebToolRoutes,
        runtimeProviderId: sdkConfig.providerId,
        serving: sdkConfig.providerSettings
      })
    : undefined

  const { endpointType } = resolvedEndpoint
  const aiSdkProviderId = resolveAiSdkProviderId(provider, endpointType)
  const runtimeProviderId = sdkConfig.providerId
  const reasoningEndpointType =
    runtimeProviderId === 'google-vertex-maas' ? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS : endpointType
  const reasoningProfile = providerRegistryService.resolveReasoningProfile(provider, model, reasoningEndpointType)
  const serviceTierControl = providerRegistryService.resolveServiceTierControl(provider, model, endpointType)
  const invocationModel = reasoningProfile.support
    ? { ...model, reasoning: projectRuntimeReasoning(reasoningProfile.support, reasoningProfile.wire) }
    : model
  const customParameters = extractAiSdkStandardParams(getCustomParameters(model))
  const selectableEfforts = invocationModel.reasoning?.selectableEfforts
  if (selectableEfforts?.length && !selectableEfforts.includes('none')) {
    const { providerParams } = customParameters
    if (providerParams.reasoning_effort === 'none') delete providerParams.reasoning_effort
    const outputConfig = providerParams.output_config
    if (
      endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
      isPlainObject(outputConfig) &&
      outputConfig.effort === 'none'
    ) {
      const remaining = omit(outputConfig, ['effort'])
      if (Object.keys(remaining).length) providerParams.output_config = remaining
      else delete providerParams.output_config
    }
  }
  const isDeepSeek = runtimeProviderId === 'deepseek' || matchesPreset(provider, 'deepseek')
  if (isDeepSeek) {
    // Raw body passthrough and Responses effort forwarding would otherwise ship blank or whitespace-padded values.
    const { providerParams } = customParameters
    const { reasoning_effort: effort, thinking } = providerParams
    if (typeof effort === 'string') {
      const trimmed = effort.trim()
      if (!trimmed) delete providerParams.reasoning_effort
      else providerParams.reasoning_effort = trimmed
    }
    if (runtimeProviderId === 'deepseek' && isPlainObject(thinking) && thinking.type === undefined) {
      delete providerParams.thinking
    }
    // @ai-sdk/deepseek rejects blank namespace values that would override the base effort.
    if (runtimeProviderId === 'deepseek') {
      for (const namespaceKey of new Set([sdkConfig.providerOptionsKey, provider.id])) {
        if (!Object.hasOwn(providerParams, namespaceKey)) continue
        const namespace = providerParams[namespaceKey]
        if (
          isPlainObject(namespace) &&
          typeof namespace.reasoningEffort === 'string' &&
          !namespace.reasoningEffort.trim()
        ) {
          providerParams[namespaceKey] = omit(namespace, ['reasoningEffort'])
        }
      }
    }
  }
  customParameters.standardParams = filterStandardParams(customParameters.standardParams, model)
  const requestedMaxOutputTokens = resolveRequestedMaxOutputTokens(
    request.callOverrides?.maxOutputTokens,
    customParameters.standardParams.maxOutputTokens,
    assistant,
    model,
    endpointType
  )
  const requestedReasoningSelection = request.reasoningEffort ?? assistant?.settings.reasoning_effort ?? 'default'
  const reasoningSelection = normalizeRequestedSelection(requestedReasoningSelection, invocationModel)
  const reasoning = resolveReasoningInvocation({
    selection: reasoningSelection,
    model: invocationModel,
    profile: reasoningProfile.wire,
    maxTokens: clampOutputBudget(requestedMaxOutputTokens ?? model.maxOutputTokens, model.maxOutputTokens),
    assistantSummary: assistant?.settings.reasoning_summary
  })
  const nativeFileSupport = resolveNativeFileSupport(provider, model, {
    endpointType,
    aiSdkProviderId,
    runtimeProviderId
  })

  let automationRun: Promise<AutomationRun> | undefined
  const automationAbort = new AbortController()
  let automationFinished = false
  const getAutomationRun =
    assistant && request.conversation.topicId && (toolSignals?.browserEnabled || toolSignals?.computerUseEnabled)
      ? () => {
          if (automationFinished) throw new Error('Automation request has finished')
          const topicId = request.conversation.topicId!
          automationRun ??= application.get('AutomationReplService').acquireRun(
            {
              kind: 'topic',
              sessionId: topicId,
              ownerId: assistant.id,
              label: `${assistant.name} · ${topicId.slice(0, 8)}`
            },
            request.messageId ?? crypto.randomUUID(),
            () => {
              if (topicService.getById(topicId).assistantId !== assistant.id)
                throw new Error('Conversation owner changed')
              const settings = assistantDataService.getById(assistant.id).settings
              return {
                traceOperation: (runId, attributes) =>
                  application.get('AiStreamManager').recordComputerOperation(topicId, runId, attributes),
                computerApproval: { bypass: false, windowId: request.interactionWindowId },
                browser:
                  toolSignals?.browserEnabled === true &&
                  settings.enableBrowser !== false &&
                  isPluginToolEnabled(browserPlugin, 'js'),
                computer: toolSignals?.computerUseEnabled === true && isPluginToolEnabled(computerUsePlugin, 'js')
              }
            },
            signal ? AbortSignal.any([signal, automationAbort.signal]) : automationAbort.signal
          )
          return automationRun
        }
      : undefined
  const requestContext: RequestContext = {
    requestId: request.messageId ?? crypto.randomUUID(),
    topicId: request.conversation.topicId,
    windowId: request.interactionWindowId,
    model: request.uniqueModelId ?? createUniqueModelId(provider.id, model.id),
    assistant,
    abortSignal: signal,
    automationRun: getAutomationRun,
    fileAttachments,
    knowledgeBaseIds,
    // fs_read's exact allow-list: blobs referenced by the conversation, plus
    // whatever the in-flight offload adapter appends mid-turn. Cloned so those
    // per-turn appends never contaminate the RetainedContext shared across the
    // models of a multi-model send.
    persistedOutputPaths: new Set(retained.persistedOutputPaths),
    // Frozen with the tool set: `mcp_resource_*` may only ever narrow this at execution time.
    mcpResourceServerIds,
    mcpToolResources: collectMcpToolResources(request.messages ?? []),
    toolOutputCharCap: contextSettings.truncateThreshold
  }

  bindChatApprovals(requestContext, request.messages ?? [])
  const scope: RequestScope = {
    request,
    signal,
    registry,
    assistant,
    model,
    provider,
    capabilities,
    sdkConfig,
    replayRouteId,
    endpointType,
    aiSdkProviderId,
    reasoningProfile,
    reasoning,
    serviceTierControl,
    requestContext,
    traceContext: input.traceContext,
    mcpToolIds,
    mcpResourceServerIds,
    contextSettings,
    compressionModel,
    compactionSink,
    webToolRoutes: finalWebToolRoutes,
    hasFileAttachments,
    hasPersistedOutputs,
    canOffloadToolOutputs,
    knowledgeBaseIds
  }

  const features = extraFeatures?.length ? [...INTERNAL_FEATURES, ...extraFeatures] : INTERNAL_FEATURES
  const contributions = collectFromFeatures(scope, features)

  const mcpInstructions = request.contextOwner === 'caller' ? '' : buildMcpInstructionsContext(mcpServerIds)
  const system =
    request.contextOwner === 'caller'
      ? request.system
      : request.system !== undefined
        ? [request.system, mcpInstructions].filter(Boolean).join('\n\n')
        : await assembleSystemPrompt({
            assistant,
            model,
            tools,
            deferredEntries,
            citableTools,
            webSearchEnabled: finalWebToolRoutes.webSearch !== 'none',
            mcpInstructions
          })
  const requestTools: ToolSet = { ...tools }
  for (const entry of deferredEntries) requestTools[entry.name] = entry.tool
  if (request.contextOwner !== 'caller' && Object.keys(requestTools).length) {
    contributions.modelAdapters.push(
      definePlugin({
        name: 'request-mcp-alias-identity',
        enforce: 'post',
        configureContext: (context) => {
          context.middlewares ??= []
          context.middlewares.push(createMcpAliasMiddleware(tools ?? {}, requestTools))
        }
      })
    )
  }
  const options = buildAgentOptions(
    scope,
    invocationModel,
    contributions,
    customParameters,
    requestedMaxOutputTokens,
    input.getRepairUsagePlugins,
    requestTools
  )
  if (request.contextOwner !== 'caller') {
    applyResponsesInstructions(options, system, endpointType, sdkConfig.providerOptionsKey, {
      providerId: sdkConfig.providerId,
      actualProviderId: provider.id,
      modelId: sdkConfig.modelId,
      utilityTask: request.utilityTask,
      developerRoleAllowed: !endpointDisablesDeveloperRole(provider, endpointType)
    })
  }

  const hookParts = [...contributions.hookParts]
  if (getAutomationRun) {
    const finish = async () => {
      automationFinished = true
      automationAbort.abort(new Error('Automation request has finished'))
      const run = await automationRun?.catch(() => undefined)
      await run?.finish()
    }
    hookParts.push({
      onFinish: finish,
      onAbort: finish,
      onError: async () => {
        await finish()
        return 'abort' as const
      }
    })
  }

  return {
    sdkConfig,
    replayRouteId,
    endpointType,
    credentialReceipt,
    tools,
    // The innermost adapter classifies failures before recovery or retry can observe them.
    plugins: [
      ...contributions.modelAdapters,
      ...(endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ? [observeChatBodyPlugin] : []),
      providerErrorBoundaryPlugin
    ],
    system,
    options,
    hookParts,
    nativeFileSupport,
    fileAttachments
  }
}

export interface ResponsesInstructionsTarget {
  providerId?: string
  actualProviderId?: string
  modelId?: string
  utilityTask?: boolean
  developerRoleAllowed?: boolean
}

const OPENAI_RESPONSES_ADAPTER_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'openai',
  'azure-responses',
  'cherryin',
  'newapi',
  'aihubmix'
])

const OPENAI_DEVELOPER_ROLE_PROVIDERS: ReadonlySet<string> = new Set([
  'openai',
  'openai-chat',
  'azure',
  'azure-responses',
  'cherryin',
  'newapi',
  'aihubmix',
  'dmxapi'
])

/**
 * Explicit `dialect.developerRole` always wins. When absent, custom providers
 * follow the UI switch default (`false`), while system providers keep their
 * native adapter defaults unless the registry explicitly sets `false`.
 */
function endpointDisablesDeveloperRole(provider: Provider, endpointType: EndpointType | undefined): boolean {
  const declared = endpointType ? provider.endpointConfigs?.[endpointType]?.dialect?.developerRole : undefined
  if (declared !== undefined) return !declared
  return !isSystemProvider(provider)
}

const GPT_VERSION_PATTERN = /^gpt-(\d+)(?:\.(\d+)(?=[.-]|$)|-(\d{1,2})(?=[.-]|$)|(?=-|$))/i

function isGpt62OrLaterModel(modelId: string): boolean {
  const match = GPT_VERSION_PATTERN.exec(getBaseModelName(modelId))
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2] ?? match[3] ?? 0)
  return major > 6 || (major === 6 && minor >= 2)
}

function usesDeveloperMessageForResponsesInstructions(target: ResponsesInstructionsTarget | undefined): boolean {
  if (!target || target.utilityTask || target.developerRoleAllowed === false) return false
  if (target.actualProviderId && isCodexProviderId(target.actualProviderId)) return false
  if (!target.providerId || !OPENAI_RESPONSES_ADAPTER_PROVIDER_IDS.has(target.providerId)) return false
  return Boolean(target.modelId && isGpt62OrLaterModel(target.modelId))
}

/** Keeps GPT-6.2+ chat prompts inside the cacheable prefix and preserves relay instructions for legacy routes (#16008). */
export function applyResponsesInstructions(
  options: AgentOptions,
  system: string | undefined,
  endpointType: EndpointType | undefined,
  providerOptionsKey: string,
  target?: ResponsesInstructionsTarget
): void {
  if (!system || endpointType !== ENDPOINT_TYPE.OPENAI_RESPONSES) return
  const providerOptions = (options.providerOptions ??= {})
  const namespace = (providerOptions[providerOptionsKey] ??= {})
  if (namespace.instructions != null) return
  if (usesDeveloperMessageForResponsesInstructions(target)) {
    delete namespace.instructions
    namespace.systemMessageMode = 'developer'
    return
  }
  namespace.instructions = system
  // `instructions` does not displace the system input message; without this the
  // whole prompt ships twice.
  namespace.systemMessageMode = 'remove'
}

/**
 * Skip the entire tool-resolution path (registry sync, defer exposition,
 * meta-tool injection) when the model can't consume tools at all. Without
 * this gate, a non-function-calling model gets the meta-tools + system-
 * prompt section pushed at it for nothing — pure token waste with no way
 * for the model to act on it.
 *
 * "Can consume" means the model supports native function calling (the
 * provider's tool API).
 */
function canModelConsumeTools(model: Model): boolean {
  return isFunctionCallingModel(model)
}

/**
 * Pre-tool-resolution signals — feed the web-tool routing and are reused by `resolveTools`.
 *
 * `mcpResourceServerIds` is resolved (and frozen) here rather than inside `resolveTools` because web
 * routing runs first and has to know that this request will carry function tools: a resource-only
 * assistant that reported "no function tools" would be routed to a provider's server web route, and
 * `finalizeWebToolRoutes` can only withdraw that route afterwards, not fall back to the client one.
 */
async function resolveRequestToolSignals(
  request: BuildAgentParamsInput['request'],
  assistant: Assistant | undefined
): Promise<{
  mcpToolIds: ReadonlySet<string>
  mcpResourceServerIds: ReadonlySet<string>
  hasAnyKnowledgeBase: boolean
  browserEnabled?: boolean
  computerUseEnabled?: boolean
  genUiEnabled: boolean
}> {
  let mcpIdList = request.mcpToolIds
  if (!mcpIdList && request.assistantId) {
    mcpIdList = await resolveAssistantMcpToolIds(request.assistantId)
  }
  return {
    mcpToolIds: new Set(mcpIdList ?? []),
    mcpResourceServerIds: new Set(resolveMcpResourceServers(assistant).map((server) => server.id)),
    browserEnabled: Boolean(
      request.conversation.topicId &&
      assistant &&
      assistant.settings.enableBrowser !== false &&
      isAutomationSurfaceEnabled(browserPlugin)
    ),
    computerUseEnabled: Boolean(
      request.conversation.topicId &&
      assistant &&
      request.contextOwner !== 'caller' &&
      isAutomationSurfaceEnabled(computerUsePlugin)
    ),
    // Conversations only: a caller without a topic has no message list to draw the UI in, and a
    // one-shot window cannot send the message a Button fills in.
    genUiEnabled: Boolean(
      request.conversation.topicId && !request.oneShot && assistant && isPluginToolEnabled(genUiPlugin, 'render_ui')
    ),
    hasAnyKnowledgeBase:
      knowledgeMcp.tools.some((name) => isPluginToolEnabled(knowledgePlugin, name)) && resolveHasAnyKnowledgeBase()
  }
}

/**
 * Tool selection: pick MCP ids (caller wins, else derived from assistant),
 * sync the MCP entries into the registry, then materialise the active
 * `ToolSet` via `applies` predicates and defer exposition.
 */
export async function resolveTools(
  request: BuildAgentParamsInput['request'],
  assistant: Assistant | undefined,
  model: Model,
  hasFileAttachments: boolean,
  knowledgeBaseIds: readonly string[],
  webToolRoutes: WebToolRoutes = NO_WEB_TOOL_ROUTES,
  signals?: Awaited<ReturnType<typeof resolveRequestToolSignals>>,
  hasPersistedOutputs: boolean = false,
  canOffloadToolOutputs: boolean = false
): Promise<{
  tools: ToolSet | undefined
  deferredEntries: ToolEntry[]
  citableTools: string[]
  mcpToolIds: ReadonlySet<string>
  mcpResourceServerIds: ReadonlySet<string>
  mcpServerIds: ReadonlySet<string>
}> {
  const { mcpToolIds, mcpResourceServerIds, hasAnyKnowledgeBase, browserEnabled, computerUseEnabled, genUiEnabled } =
    signals ?? (await resolveRequestToolSignals(request, assistant))
  if (mcpToolIds.size) {
    // Reconcile selected tool ids against every active server's cache-only catalog,
    // resolving ownership by exact id without MCP network round trips.
    await syncMcpToolsToRegistry(undefined, { selectedToolIds: mcpToolIds })
  }

  const paintingModel = isPluginToolEnabled(imagePlugin, 'generate_image')
    ? resolveConfiguredPaintingModel()
    : undefined
  const selected = registry.selectActive({
    assistant,
    paintingModel: paintingModel ?? undefined,
    browserEnabled,
    computerUseEnabled,
    genUiEnabled,
    mcpToolIds,
    mcpResourceServerIds,
    hasFileAttachments,
    hasPersistedOutputs,
    canOffloadToolOutputs,
    hasAnyKnowledgeBase,
    knowledgeBaseIds,
    webToolRoutes
  })
  // Client tools (no `execute`) from assistant-less callers; merged below so
  // they share the registry/defer-exposition path.
  const clientTools = request.callOverrides?.tools
  const clientToolNames = new Set(Object.keys(clientTools ?? {}))
  // A lone fs_read has nothing to read back: no other tool can produce an
  // offloadable output mid-loop (#18084). render_ui returns only a short note.
  const producers = selected.filter((entry) => entry.name !== GEN_UI_TOOL_NAME)
  const activeEntries =
    !hasPersistedOutputs &&
    clientToolNames.size === 0 &&
    producers.length === 1 &&
    producers[0].name === FS_READ_TOOL_NAME
      ? selected.filter((entry) => entry.name !== FS_READ_TOOL_NAME)
      : selected.filter((entry) => !clientToolNames.has(entry.name))
  let tools: ToolSet | undefined
  if (activeEntries.length > 0) {
    tools = {}
    for (const entry of activeEntries) tools[entry.name] = entry.tool
  }
  if (clientTools && Object.keys(clientTools).length > 0) {
    tools = {
      ...tools,
      ...clientTools
    }
  }
  // Meta-tools must see request-materialized entries rather than the process-wide static entries.
  const requestRegistry = new ToolRegistry()
  for (const entry of activeEntries) requestRegistry.register(entry)
  const exposed = await applyDeferExposition(tools, requestRegistry, model.contextWindow)
  const citableTools = activeEntries.map((entry) => entry.name).filter((name) => citableToolNames.has(name))
  return {
    tools: exposed.tools,
    deferredEntries: exposed.deferredEntries,
    citableTools,
    mcpToolIds,
    mcpResourceServerIds,
    mcpServerIds: new Set([
      ...mcpResourceServerIds,
      ...activeEntries.flatMap((entry) => (entry.namespace.startsWith('mcp:') ? [entry.namespace.slice(4)] : []))
    ])
  }
}

async function resolveRequestWebToolRoutes(
  model: Model,
  provider: Provider,
  assistant: Assistant | undefined,
  requestContext: {
    endpointType: EndpointType | undefined
    hasFunctionToolSignals: boolean
    reasoningEffort: string | undefined
  }
): Promise<WebToolRoutes> {
  if (!assistant) return NO_WEB_TOOL_ROUTES

  const preferenceService = application.get('PreferenceService')
  const clientWebToolsEnabled = assistant.settings.enableWebSearch === true
  const [clientSearchAvailable, clientFetchAvailable] =
    clientWebToolsEnabled && isBuiltinEnabled(webPlugin.id)
      ? await Promise.all([
          isPluginToolEnabled(webPlugin, 'web_search') && resolveClientWebCapabilityAvailability('searchKeywords'),
          isPluginToolEnabled(webPlugin, 'web_fetch') && resolveClientWebCapabilityAvailability('fetchUrls')
        ])
      : [false, false]
  const modelToolsPreferred = preferenceService.get('chat.web_search.model_tools_preferred')

  return resolveWebToolRoutes(model, provider, {
    webSearchEnabled: clientWebToolsEnabled,
    clientSearchAvailable,
    clientFetchAvailable,
    modelToolsPreferred,
    endpointType: requestContext.endpointType,
    hasFunctionToolSignals: requestContext.hasFunctionToolSignals,
    reasoningEffort: requestContext.reasoningEffort
  })

  async function resolveClientWebCapabilityAvailability(capability: WebSearchCapability): Promise<boolean> {
    try {
      const clientProvider = await getProviderForCapability(undefined, capability, preferenceService)
      const fallbackProviders = await Promise.all(
        getWebSearchFallbackProviderIds(clientProvider.id, capability).map((providerId) =>
          getProviderById(providerId, preferenceService)
        )
      )

      return Boolean(resolveReadyWebSearchProvider([clientProvider, ...fallbackProviders], clientProvider, capability))
    } catch (error) {
      if (!isPermanentWebSearchConfigError(error)) {
        logger.warn(`Failed to resolve the client ${capability} provider; falling back to the server tool`, { error })
      }
      return false
    }
  }
}

/**
 * Whether the user has any knowledge base, used to gate the `kb_*` tools in `selectActive`. Fail-open:
 * a transient count error must not suppress the KB tools for users who do have bases (the tools
 * themselves steer gracefully when a lookup fails), so an error is treated as "present".
 */
function resolveHasAnyKnowledgeBase(): boolean {
  try {
    return application.get('KnowledgeService').hasAnyBase()
  } catch (error) {
    logger.warn('Failed to check for knowledge bases during tool resolution; treating as present', { error })
    return true
  }
}

/**
 * Assemble `AgentOptions`: capability-driven providerOptions overlaid with
 * the user's customParameters (split into AI-SDK standard params vs
 * provider-scoped params), per-call headers/maxRetries, stop-after-N-tools,
 * and the tool-call repair function.
 */
function buildAgentOptions(
  scope: RequestScope,
  invocationModel: Model,
  contributions: FeatureContributions,
  customParameters: ReturnType<typeof extractAiSdkStandardParams>,
  requestedMaxOutputTokens: number | undefined,
  getRepairUsagePlugins?: () => AiPlugin[],
  requestTools?: ToolSet
): AgentOptions {
  const {
    assistant,
    capabilities,
    model,
    provider,
    sdkConfig,
    requestContext,
    request,
    aiSdkProviderId,
    endpointType,
    reasoning,
    serviceTierControl
  } = scope

  // One path for both callers, so protocol/model defaults (store, safetySettings, num_ctx…)
  // can't diverge. Assistant-less callers (translate, prompt streams) carry no capabilities;
  // they opt into reasoning by setting `request.reasoningEffort` explicitly.
  const enableReasoning = capabilities ? capabilities.enableReasoning : request.reasoningEffort !== undefined
  let providerOptions = buildCapabilityProviderOptions(
    model,
    provider,
    {
      enableReasoning,
      enableGenerateImage: capabilities?.enableGenerateImage ?? false,
      enableWebSearch: capabilities ? scope.webToolRoutes?.webSearch === 'server' : false
    },
    {
      aiSdkProviderId,
      runtimeProviderId: sdkConfig.providerId,
      providerOptionsKey: sdkConfig.providerOptionsKey,
      endpointType,
      reasoning
    }
  )
  let bodyParams: Record<string, unknown> = {}
  let { providerParams } = customParameters
  if (Object.keys(providerParams).length > 0) {
    bodyParams = selectCustomBodyParameters(providerParams, providerOptions, provider.id)
    if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
      delete bodyParams.store
    }
    const customChoice = bodyParams.tool_choice
    if (
      endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
      (customChoice === 'auto' || customChoice === 'none' || customChoice === 'any' || customChoice === 'required')
    ) {
      delete bodyParams.tool_choice
      providerParams = { ...providerParams }
      delete providerParams.tool_choice
      const type = customChoice === 'any' ? 'required' : customChoice
      contributions.modelAdapters.push(
        definePlugin({
          name: 'anthropic-custom-tool-choice',
          enforce: 'post',
          configureContext: (context) => {
            context.middlewares ??= []
            context.middlewares.push({
              specificationVersion: 'v3',
              transformParams: async ({ params }) =>
                params.tools?.length && params.toolChoice === undefined ? { ...params, toolChoice: { type } } : params
            })
          }
        })
      )
    }
    providerOptions = mergeCustomProviderParameters(
      providerOptions,
      providerParams,
      provider.id,
      sdkConfig.providerId === 'google-vertex-maas' ? 'openai-compatible' : aiSdkProviderId
    )
    if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES && typeof bodyParams.reasoning_effort === 'string') {
      const { reasoning_effort, ...remainingBodyParams } = bodyParams
      bodyParams = remainingBodyParams
      const key = sdkConfig.providerOptionsKey
      providerOptions[key] = { ...providerOptions[key], reasoningEffort: reasoning_effort }
    }
  }

  if (serviceTierControl) {
    providerOptions = applyServiceTierToProviderOptions(
      providerOptions,
      sdkConfig.providerOptionsKey,
      serviceTierControl,
      request.serviceTier ?? assistant?.settings.service_tier
    )
    if (serviceTierControl.wire.delivery.type === 'request-body') {
      bodyParams = {
        ...bodyParams,
        [serviceTierControl.wire.delivery.key]: resolveServiceTierWireValue(
          serviceTierControl,
          request.serviceTier ?? assistant?.settings.service_tier
        )
      }
    }
  }

  // Highest-precedence per-request overrides (assistant-less callers, e.g. the API gateway).
  const callOverrides = request.callOverrides
  let effectiveProviderOptions = stripBlankReasoningEffortAliases(
    mergeCallOverrideProviderOptions(providerOptions, callOverrides?.providerOptions),
    sdkConfig.providerOptionsKey
  )
  const effectiveReasoning = {
    kind: resolveEffectiveReasoningKind(
      effectiveProviderOptions,
      bodyParams,
      sdkConfig.providerOptionsKey,
      sdkConfig.providerId,
      endpointType,
      sdkConfig.modelId,
      enableReasoning ? reasoning.kind : 'omit'
    )
  }
  const {
    temperature = assistant && getTemperature(assistant.settings, invocationModel, effectiveReasoning),
    topP = assistant && getTopP(assistant.settings, invocationModel, effectiveReasoning),
    ...customRest
  } = customParameters.standardParams
  let standardParams: Partial<Record<string, unknown>> = applyCallOverrideStandardParams(
    {
      ...customRest,
      ...(temperature !== undefined && { temperature }),
      ...(topP !== undefined && { topP })
    },
    callOverrides,
    model
  )
  if (
    request.fastMode === true &&
    isSupportFastMode(provider, model) &&
    provider.fastMode.transport === 'openai-priority'
  ) {
    const namespace = sdkConfig.providerOptionsKey
    const options = { ...effectiveProviderOptions[namespace] }
    delete options.serviceTier
    delete options.service_tier
    effectiveProviderOptions = { ...effectiveProviderOptions, [namespace]: options }
    // Compatible adapters use different namespaces; Responses can drop tiers for non-OpenAI model IDs.
    bodyParams = { ...bodyParams, service_tier: provider.fastMode.serviceTier ?? 'priority' }
  }
  const effectiveBudgetTokens = resolveEffectiveThinkingBudget(
    effectiveProviderOptions,
    sdkConfig.providerOptionsKey,
    reasoning.budgetTokens,
    endpointType
  )
  // Explicit thinking overrides bypass `resolveModeBudget`'s `clampToMaxTokens`,
  // so bound them here: the Anthropic adapter sends
  // `max_tokens = remainder + thinking`, and an unbounded override would push
  // that total above the requested total / model ceiling (#26372).
  const outputCeiling = resolveOutputBudgetCeiling(model.maxOutputTokens)
  const boundedBudgetTokens = boundAnthropicThinkingBudget(
    effectiveBudgetTokens,
    requestedMaxOutputTokens,
    outputCeiling,
    endpointType
  )
  if (boundedBudgetTokens !== effectiveBudgetTokens) {
    effectiveProviderOptions = withThinkingBudget(
      effectiveProviderOptions,
      sdkConfig.providerOptionsKey,
      boundedBudgetTokens
    )
  }
  // Subtract the bounded thinking budget from the capped total, not the raw
  // requested total: the Anthropic adapter re-adds thinking onto the remainder,
  // so a requested total above the ceiling would otherwise serialize above the
  // ceiling even though the remainder alone is clamped below (#26372).
  // `requestedMaxOutputTokens` is already clamped by
  // `resolveRequestedMaxOutputTokens`; capping here keeps the invariant local.
  const cappedMaxOutputTokens =
    requestedMaxOutputTokens !== undefined ? Math.min(requestedMaxOutputTokens, outputCeiling) : undefined
  const adjustedMaxOutputTokens = adjustMaxOutputTokensForReasoning(cappedMaxOutputTokens, endpointType, {
    budgetTokens: boundedBudgetTokens
  })
  // Defense in depth: `requestedMaxOutputTokens` is already clamped, but the
  // reasoning adjustment and custom `standardParams` merges run after it —
  // clamp again so no path can put an out-of-`u32` value on the wire (#26372).
  const maxOutputTokens = clampOutputBudget(adjustedMaxOutputTokens, model.maxOutputTokens)
  if (maxOutputTokens !== undefined && maxOutputTokens !== adjustedMaxOutputTokens) {
    logger.warn('clamped final max output tokens to the provider-accepted range', {
      modelId: model.id,
      requested: adjustedMaxOutputTokens,
      clamped: maxOutputTokens
    })
  }
  if (maxOutputTokens !== undefined) {
    standardParams = { ...standardParams, maxOutputTokens }
  } else if ('maxOutputTokens' in standardParams) {
    standardParams = { ...standardParams }
    delete standardParams.maxOutputTokens
  }

  const sanitized = stripUnsupportedModelParams(
    { standardParams, providerOptions: effectiveProviderOptions, bodyParams },
    invocationModel,
    provider,
    effectiveReasoning
  )
  const chatCompletions = endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  // The SDK adapter owns stream_options so raw parameters cannot restore it after repair.
  const customBodyParams = chatCompletions ? omit(sanitized.bodyParams, ['stream_options']) : sanitized.bodyParams
  // Capture only filtered body parameters; a fetch closure cannot be sanitized later.
  if (chatCompletions || Object.keys(customBodyParams).length > 0) {
    sdkConfig.providerSettings.fetch = createCustomParamsFetch(
      sdkConfig.providerSettings.fetch ?? globalThis.fetch,
      customBodyParams,
      chatCompletions,
      endpointType,
      model.maxOutputTokens
    )
  }
  if (request.conversation.singleShot && isCodexProviderId(provider.id) && sdkConfig.providerSettings.fetch) {
    const fetch = sdkConfig.providerSettings.fetch
    sdkConfig.providerSettings.fetch = (input, init) => {
      const probeInit = { ...init, [CODEX_SKIP_WEBSOCKET]: true }
      return fetch(input, probeInit)
    }
  }
  const optionsAfterStreamDialect =
    chatCompletions && !resolveEndpointDialect(provider, endpointType).streamOptions
      ? withoutChatStreamUsage(sanitized.providerOptions)
      : sanitized.providerOptions
  const disablesDeveloperRole =
    (chatCompletions || endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) &&
    OPENAI_DEVELOPER_ROLE_PROVIDERS.has(sdkConfig.providerId) &&
    endpointDisablesDeveloperRole(provider, endpointType) &&
    optionsAfterStreamDialect.openai?.systemMessageMode === undefined
  const finalProviderOptions = disablesDeveloperRole
    ? {
        ...optionsAfterStreamDialect,
        openai: { ...optionsAfterStreamDialect.openai, systemMessageMode: 'system' }
      }
    : optionsAfterStreamDialect
  const hasProviderOptions = Object.values(finalProviderOptions).some((ns) => Object.keys(ns ?? {}).length > 0)

  const { headers: callerHeaders, maxRetries } = request.requestOptions ?? {}
  const { id, clearContextMarkerId } = request.conversation
  const conversationId = clearContextMarkerId && isCodexProviderId(provider.id) ? `${id}:${clearContextMarkerId}` : id
  // A provider that keys on the conversation declared the header; the caller's own headers win.
  const headers = sdkConfig.conversationHeader
    ? mergeHeaders(buildConversationHeaders(sdkConfig.conversationHeader, conversationId), callerHeaders)
    : callerHeaders
  const toolCallLimit = resolveToolCallLimit(assistant)
  const baseStopWhen = createToolCallLimitStopCondition(toolCallLimit)
  const stopWhen =
    request.contextOwner === 'caller' ? undefined : composeStopWhen(baseStopWhen, contributions.stopConditions)
  const telemetry = buildTelemetry(scope)

  return {
    maxRetries: maxRetries ?? 0,
    ...(stopWhen && { stopWhen }),
    ...(headers && { headers }),
    ...(callOverrides?.toolChoice && { toolChoice: callOverrides.toolChoice }),
    ...(callOverrides?.activeTools && { activeTools: callOverrides.activeTools }),
    ...(callOverrides?.output && { output: callOverrides.output }),
    ...(hasProviderOptions && { providerOptions: finalProviderOptions }),
    ...(telemetry && { telemetry }),
    ...sanitized.standardParams,
    context: requestContext,
    repairToolCall:
      request.contextOwner === 'caller'
        ? undefined
        : createAiRepair({
            providerId: sdkConfig.providerId,
            providerSettings: sdkConfig.providerSettings,
            modelId: sdkConfig.modelId,
            headers,
            signal: scope.signal,
            retryInvalidOutput: maxRetries !== 0,
            getUsagePlugins: getRepairUsagePlugins,
            requestTools,
            redaction: maybeCreatePrivacyRedactionPlugin(scope, { repairInput: true })
          })
  }
}

function parseReasoningEffortKind(value: unknown): ResolvedReasoningKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === 'none' || normalized === 'off' || normalized === 'disabled') return 'off'
  if (normalized === 'auto' || normalized === 'adaptive') return 'auto'
  return 'effort'
}

function stripBlankReasoningEffortAliases(
  providerOptions: ProviderOptions,
  providerOptionsKey: string
): ProviderOptions {
  const namespace = providerOptions[providerOptionsKey]
  if (!isPlainObject(namespace)) return providerOptions

  const blankCamel = typeof namespace.reasoningEffort === 'string' && !namespace.reasoningEffort.trim()
  const blankSnake = typeof namespace.reasoning_effort === 'string' && !namespace.reasoning_effort.trim()
  if (!blankCamel && !blankSnake) return providerOptions

  const cleaned = { ...namespace }
  if (blankCamel) delete cleaned.reasoningEffort
  if (blankSnake) delete cleaned.reasoning_effort
  return { ...providerOptions, [providerOptionsKey]: cleaned }
}

function readThinkingObjectKind(thinking: unknown): ResolvedReasoningKind | undefined {
  if (!isPlainObject(thinking) || Array.isArray(thinking)) return undefined
  if (thinking.type === 'disabled') return 'off'
  if (thinking.type === 'adaptive') return 'auto'
  if (thinking.type === 'enabled') {
    return typeof thinking.budgetTokens === 'number' || typeof thinking.budget_tokens === 'number' ? 'budget' : 'effort'
  }
  return undefined
}

function readNestedReasoningKind(record: Record<string, unknown>): ResolvedReasoningKind | undefined {
  const reasoning = record.reasoning
  if (!isPlainObject(reasoning)) return undefined

  const nestedEffort = parseReasoningEffortKind(reasoning.effort)
  if (nestedEffort !== undefined) return nestedEffort
  if (typeof reasoning.max_tokens === 'number' && Number.isFinite(reasoning.max_tokens)) {
    return reasoning.max_tokens > 0 ? 'budget' : 'off'
  }
  if (typeof reasoning.enabled === 'boolean') {
    return reasoning.enabled ? 'auto' : 'off'
  }
  return undefined
}

function readReasoningKindFromRecord(
  record: Record<string, unknown> | undefined,
  preferNestedReasoning = false
): ResolvedReasoningKind | undefined {
  if (!record) return undefined

  if (preferNestedReasoning) {
    const nestedFirst = readNestedReasoningKind(record)
    if (nestedFirst !== undefined) return nestedFirst
  }

  const directEffort =
    parseReasoningEffortKind(record.reasoningEffort) ?? parseReasoningEffortKind(record.reasoning_effort)
  if (directEffort !== undefined) return directEffort

  if (!preferNestedReasoning) {
    const nested = readNestedReasoningKind(record)
    if (nested !== undefined) return nested
  }

  return readThinkingObjectKind(record.thinking)
}

const NATIVE_OPENAI_GPT_6_NONE_EFFORT_IDS: ReadonlySet<string> = new Set(['gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-terra'])
const NATIVE_OPENAI_GPT_6_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const NATIVE_OPENAI_GPT_6_WITH_NONE_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
])

// Mirror @ai-sdk/openai getOpenAILanguageModelCapabilities so unserialized scoped efforts cannot shadow bodyParams.
function getNativeOpenAIWireReasoningCapabilities(wireModelId: string): {
  isReasoningModel: boolean
  supportedReasoningEfforts?: ReadonlySet<string>
} {
  if (/^o\d+(?:-|$)/.test(wireModelId)) {
    return { isReasoningModel: true }
  }
  const gpt = /^gpt-(\d+)(?:\.(\d+))?(?:-(.+))?$/.exec(wireModelId)
  if (!gpt) return { isReasoningModel: false }

  const major = Number(gpt[1])
  const minor = gpt[2] === undefined ? undefined : Number(gpt[2])
  const variant = gpt[3]
  const isGptChatModel = minor === undefined && (variant?.startsWith('chat') ?? false)
  const isGpt6OrLater = major >= 6
  return {
    isReasoningModel: major >= 5 && !isGptChatModel,
    supportedReasoningEfforts: isGpt6OrLater
      ? NATIVE_OPENAI_GPT_6_NONE_EFFORT_IDS.has(wireModelId)
        ? NATIVE_OPENAI_GPT_6_WITH_NONE_EFFORTS
        : NATIVE_OPENAI_GPT_6_EFFORTS
      : undefined
  }
}

function readProviderOptionsReasoningKind(
  namespace: Record<string, unknown>,
  providerOptionsKey: string,
  runtimeProviderId: AppProviderId,
  endpointType: EndpointType | undefined,
  wireModelId: string
): ResolvedReasoningKind | undefined {
  if (providerOptionsKey === 'xai') {
    return parseReasoningEffortKind(namespace.reasoningEffort)
  }

  if (providerOptionsKey === 'openai') {
    const effort = typeof namespace.reasoningEffort === 'string' ? namespace.reasoningEffort : undefined
    if (effort === undefined) return undefined
    if (runtimeProviderId === 'open-responses') return parseReasoningEffortKind(effort)

    const wireCapabilities = getNativeOpenAIWireReasoningCapabilities(wireModelId)
    const isResponsesReasoningEligible =
      typeof namespace.forceReasoning === 'boolean' ? namespace.forceReasoning : wireCapabilities.isReasoningModel
    if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES && !isResponsesReasoningEligible) return undefined
    if (
      wireCapabilities.supportedReasoningEfforts !== undefined &&
      !wireCapabilities.supportedReasoningEfforts.has(effort)
    ) {
      return undefined
    }
    return parseReasoningEffortKind(effort)
  }

  if (providerOptionsKey === 'anthropic' || runtimeProviderId === 'google-vertex-anthropic') {
    return readThinkingObjectKind(namespace.thinking) ?? parseReasoningEffortKind(namespace.effort)
  }

  if (providerOptionsKey === 'google' || (providerOptionsKey === 'vertex' && runtimeProviderId === 'google-vertex')) {
    const thinkingConfig = namespace.thinkingConfig
    if (isPlainObject(thinkingConfig) && !Array.isArray(thinkingConfig)) {
      const level = parseReasoningEffortKind(thinkingConfig.thinkingLevel)
      if (level !== undefined) return level
      if (typeof thinkingConfig.thinkingBudget === 'number' && Number.isFinite(thinkingConfig.thinkingBudget)) {
        return thinkingConfig.thinkingBudget > 0 ? 'budget' : 'off'
      }
    }
    return parseReasoningEffortKind(namespace.thinkingLevel)
  }

  if (providerOptionsKey === 'bedrock') {
    const reasoningConfig = namespace.reasoningConfig
    if (!isPlainObject(reasoningConfig) || Array.isArray(reasoningConfig)) return undefined
    return readThinkingObjectKind(reasoningConfig) ?? parseReasoningEffortKind(reasoningConfig.maxReasoningEffort)
  }

  if (providerOptionsKey === 'openrouter') {
    const nested = readNestedReasoningKind(namespace)
    if (nested !== undefined) return nested
    const snakeEffort = parseReasoningEffortKind(namespace.reasoning_effort)
    if (snakeEffort !== undefined) return snakeEffort
    const extraBody = namespace.extra_body
    if (isPlainObject(extraBody) && !Array.isArray(extraBody)) {
      return readReasoningKindFromRecord(extraBody, true)
    }
    return undefined
  }

  const fromRecord = readReasoningKindFromRecord(namespace, false)
  if (fromRecord !== undefined) return fromRecord
  const extraBody = namespace.extra_body
  if (isPlainObject(extraBody) && !Array.isArray(extraBody)) {
    return readReasoningKindFromRecord(extraBody, false)
  }
  return undefined
}

function resolveEffectiveReasoningKind(
  providerOptions: ProviderOptions,
  bodyParams: Record<string, unknown>,
  providerOptionsKey: string,
  runtimeProviderId: AppProviderId,
  endpointType: EndpointType | undefined,
  wireModelId: string,
  fallbackKind: ResolvedReasoningKind
): ResolvedReasoningKind {
  // SDK-serialized providerOptions override bodyParams in createCustomParamsFetch; inspect only fields the adapter serializes.
  const primaryNamespace = providerOptions[providerOptionsKey]
  const fromPrimary = isPlainObject(primaryNamespace)
    ? readProviderOptionsReasoningKind(
        primaryNamespace,
        providerOptionsKey,
        runtimeProviderId,
        endpointType,
        wireModelId
      )
    : undefined
  if (fromPrimary !== undefined) return fromPrimary

  const preferNestedReasoning = providerOptionsKey === 'openrouter'
  const fromBody = readReasoningKindFromRecord(bodyParams, preferNestedReasoning)
  if (fromBody !== undefined) return fromBody

  const bodyExtraBody = bodyParams.extra_body
  if (isPlainObject(bodyExtraBody) && !Array.isArray(bodyExtraBody)) {
    const fromBodyExtraBody = readReasoningKindFromRecord(bodyExtraBody, preferNestedReasoning)
    if (fromBodyExtraBody !== undefined) return fromBodyExtraBody
  }

  return fallbackKind
}

/**
 * `@ai-sdk/anthropic` defaults `budget_tokens` to 1024 when `thinking.type === 'enabled'`
 * omits `budgetTokens` and adds it onto `maxOutputTokens` (`max_tokens = maxOutputTokens + 1024`).
 */
const ANTHROPIC_DEFAULT_THINKING_BUDGET_TOKENS = 1024

function resolveEffectiveThinkingBudget(
  providerOptions: ProviderOptions,
  providerOptionsKey: string,
  fallbackBudgetTokens: number | undefined,
  endpointType: EndpointType | undefined
): number | undefined {
  const thinking = providerOptions[providerOptionsKey]?.thinking
  if (thinking === undefined) return fallbackBudgetTokens
  if (thinking === null || typeof thinking !== 'object' || Array.isArray(thinking)) return undefined

  const thinkingOptions = thinking as Record<string, unknown>
  if (thinkingOptions.type !== 'enabled') return undefined
  if (typeof thinkingOptions.budgetTokens === 'number' && Number.isFinite(thinkingOptions.budgetTokens)) {
    return thinkingOptions.budgetTokens
  }
  return endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES ? ANTHROPIC_DEFAULT_THINKING_BUDGET_TOKENS : undefined
}

function mergeCallOverrideProviderOptions(
  base: ProviderOptions,
  override: ProviderOptions | undefined
): ProviderOptions {
  if (!override) return base
  const merged: ProviderOptions = { ...base }
  for (const [pid, opts] of Object.entries(override)) {
    merged[pid] = { ...merged[pid], ...opts }
  }
  return merged
}

function applyCallOverrideStandardParams(
  baseStandardParams: Partial<Record<string, unknown>>,
  callOverrides: CallOverrides | undefined,
  model: Model
): Partial<Record<string, unknown>> {
  if (!callOverrides) return baseStandardParams

  const sampling: Partial<Record<string, unknown>> = {}
  if (callOverrides.temperature !== undefined) sampling.temperature = callOverrides.temperature
  if (callOverrides.maxOutputTokens !== undefined)
    sampling.maxOutputTokens = clampOutputBudget(callOverrides.maxOutputTokens, model.maxOutputTokens)
  if (callOverrides.topP !== undefined) sampling.topP = callOverrides.topP
  if (callOverrides.topK !== undefined) sampling.topK = callOverrides.topK
  if (callOverrides.stopSequences !== undefined) sampling.stopSequences = callOverrides.stopSequences
  if (callOverrides.presencePenalty !== undefined) sampling.presencePenalty = callOverrides.presencePenalty
  if (callOverrides.frequencyPenalty !== undefined) sampling.frequencyPenalty = callOverrides.frequencyPenalty
  if (callOverrides.seed !== undefined) sampling.seed = callOverrides.seed
  const mergedStandardParams = { ...baseStandardParams, ...filterStandardParams(sampling, model) }
  // `filterStandardParams` preserves unknown sampling keys; an out-of-range
  // override must not survive the merge even if `resolveRequestedMaxOutputTokens`
  // later overwrites it — clamp defensively (#26372).
  if ('maxOutputTokens' in mergedStandardParams) {
    const clamped = clampOutputBudget(mergedStandardParams.maxOutputTokens, model.maxOutputTokens)
    if (clamped === undefined) delete mergedStandardParams.maxOutputTokens
    else mergedStandardParams.maxOutputTokens = clamped
  }
  return mergedStandardParams
}

/**
 * Bound an explicit Anthropic thinking budget so the adapter-serialized total
 * (`remainder + thinking`) stays within the requested total and the model
 * ceiling (#26372). Mirrors `resolveModeBudget`'s `clampToMaxTokens`, which
 * explicit provider-option overrides bypass. Returns `undefined` when no
 * thinking budget can fit (the caller then omits thinking rather than sending
 * an invalid `budget >= max_tokens` request). Anthropic also rejects
 * `budget_tokens` below 1024, so a bound that would land below that minimum
 * (e.g. a 1024-token cap leaving a 1023-token remainder) omits thinking
 * instead of sending a request the API would reject. Exported for unit testing.
 */
export const ANTHROPIC_THINKING_MIN_BUDGET = 1024

export function boundAnthropicThinkingBudget(
  budgetTokens: number | undefined,
  requestedMaxOutputTokens: number | undefined,
  outputCeiling: number,
  endpointType: EndpointType | undefined
): number | undefined {
  if (budgetTokens === undefined || endpointType !== ENDPOINT_TYPE.ANTHROPIC_MESSAGES) return budgetTokens
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0) return undefined
  const cap = requestedMaxOutputTokens !== undefined ? Math.min(requestedMaxOutputTokens, outputCeiling) : outputCeiling
  const maxBudget = cap - 1
  if (maxBudget < ANTHROPIC_THINKING_MIN_BUDGET) return undefined
  const bounded = budgetTokens > maxBudget ? maxBudget : budgetTokens
  if (bounded < ANTHROPIC_THINKING_MIN_BUDGET) return undefined
  return bounded
}

function withThinkingBudget(
  providerOptions: ProviderOptions,
  providerOptionsKey: string,
  budgetTokens: number | undefined
): ProviderOptions {
  const namespace = providerOptions[providerOptionsKey]
  const thinking = (namespace as Record<string, unknown> | undefined)?.thinking
  if (thinking === null || typeof thinking !== 'object' || Array.isArray(thinking)) return providerOptions
  const thinkingRecord = thinking as Record<string, unknown>
  if (thinkingRecord.type !== 'enabled') return providerOptions
  // No budget fits (e.g. the total cap is 1 token): drop thinking rather than
  // send an invalid `budget >= max_tokens` request.
  if (budgetTokens === undefined) {
    const ns = { ...(namespace as Record<string, unknown>) }
    delete ns.thinking
    return { ...providerOptions, [providerOptionsKey]: ns as ProviderOptions[string] }
  }
  return {
    ...providerOptions,
    [providerOptionsKey]: {
      ...(namespace as Record<string, unknown>),
      thinking: { ...thinkingRecord, budgetTokens }
    }
  }
}

/**
 * Merge per-request `callOverrides` (highest precedence) onto base sampling params +
 * providerOptions. Sampling passes through `filterStandardParams` for model-capability
 * gating (e.g. topK dropped for Gemini 3.x / Claude 4.7); providerOptions merge
 * per-provider so other providers' keys aren't clobbered. Exported for unit testing.
 */
export function applyCallOverrides(
  base: { standardParams: Partial<Record<string, unknown>>; providerOptions: ProviderOptions },
  callOverrides: CallOverrides | undefined,
  model: Model
): { standardParams: Partial<Record<string, unknown>>; providerOptions: ProviderOptions } {
  if (!callOverrides) return base
  return {
    standardParams: applyCallOverrideStandardParams(base.standardParams, callOverrides, model),
    providerOptions: mergeCallOverrideProviderOptions(base.providerOptions, callOverrides.providerOptions)
  }
}

/** Mirrors the AI SDK / `ToolLoopAgent` default step cap (`stepCountIs(20)`). Used as the fallback
 *  bound when a feature contributes a `stopWhen` but no assistant base supplies one — passing any
 *  explicit `stopWhen` otherwise suppresses the SDK default and leaves the tool loop uncapped. */
const SDK_DEFAULT_STEP_COUNT = 20

/**
 * OR the assistant's step cap with feature-contributed stop conditions. An explicit `stopWhen`
 * suppresses the loop's default `stepCountIs(20)`, so when a feature contributes a condition but no
 * assistant base supplies a cap, fall back to that default — otherwise an assistant-less tool loop
 * (e.g. a `chatId`-only steer-yield request) would run unbounded.
 */
export function composeStopWhen(
  baseStopWhen: StopCondition<ToolSet> | undefined,
  featureStopConditions: StopCondition<ToolSet>[]
): StopCondition<ToolSet> | StopCondition<ToolSet>[] | undefined {
  if (featureStopConditions.length === 0) return baseStopWhen
  const base = baseStopWhen ?? stepCountIs(SDK_DEFAULT_STEP_COUNT)
  return [base, ...featureStopConditions]
}

export function resolveToolCallLimit(assistant: Assistant | undefined): number {
  if (!assistant) return SDK_DEFAULT_STEP_COUNT

  const enableMaxToolCalls = assistant.settings?.enableMaxToolCalls ?? DEFAULT_ASSISTANT_SETTINGS.enableMaxToolCalls
  if (!enableMaxToolCalls) {
    return DEFAULT_ASSISTANT_SETTINGS.maxToolCalls
  }
  const raw = assistant.settings?.maxToolCalls
  const valid = raw !== undefined && raw >= MIN_TOOL_CALLS && raw <= MAX_TOOL_CALLS
  return valid ? raw : DEFAULT_ASSISTANT_SETTINGS.maxToolCalls
}
