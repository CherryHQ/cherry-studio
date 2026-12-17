import { createHash } from 'node:crypto'

import type { LanguageModelV3Message, LanguageModelV3Prompt } from '@ai-sdk/provider'

import { resolveAihubmixChatRoute, resolveDmxapiChatRoute } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import { isDeepSeekModel } from '@shared/utils/model'

import type { SdkConfig } from '../provider/sdkConfig'
import { type ActiveToolStep, type ContinuationDecision, readReplayBinding } from './types'

export function getReplayEndpoint(
  endpoint: EndpointType | undefined,
  config: Pick<SdkConfig, 'providerId' | 'modelId'>
) {
  if (config.providerId === 'aihubmix') return resolveAihubmixChatRoute(config.modelId).endpointType
  if (config.providerId === 'dmxapi') return resolveDmxapiChatRoute(config.modelId).endpointType
  if (config.providerId === 'google-vertex-maas') return ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  return endpoint
}

export function needsPlainToolReasoning(endpoint: EndpointType | undefined, model: Model) {
  return (
    (endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) &&
    isDeepSeekModel(model)
  )
}

export function getReplayRouteId(
  connectionId: string,
  endpoint: EndpointType | undefined,
  config: Pick<SdkConfig, 'providerId' | 'modelId' | 'providerSettings' | 'baseQuery' | 'endpointQueries'>
): string {
  const endpointType = getReplayEndpoint(endpoint, config)
  const settings = config.providerSettings
  const geminiUrl =
    endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT && 'geminiBaseURL' in settings
      ? settings.geminiBaseURL
      : undefined
  const anthropicUrl =
    endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES && 'anthropicBaseURL' in settings
      ? settings.anthropicBaseURL
      : undefined
  const endpointUrl =
    endpointType && 'endpointBaseURLs' in settings ? settings.endpointBaseURLs?.[endpointType] : undefined
  const configuredUrl =
    geminiUrl ||
    anthropicUrl ||
    endpointUrl ||
    ('baseURL' in settings ? settings.baseURL : undefined) ||
    ('url' in settings ? settings.url : undefined)
  const url = typeof configuredUrl === 'string' ? URL.parse(configuredUrl) : null
  const endpointQuery = (endpointType && config.endpointQueries?.[endpointType]) ?? config.baseQuery
  const query = url && url.search.length > 1 ? url.searchParams : new URLSearchParams(endpointQuery)
  const pathname = url?.pathname.replace(/\/+$/, '')
  const isAzure = config.providerId === 'azure' || config.providerId === 'azure-responses'
  const useDeploymentBasedUrls = 'useDeploymentBasedUrls' in settings && settings.useDeploymentBasedUrls === true
  const isOfficialAzureHost =
    url?.hostname.endsWith('.openai.azure.com') ||
    url?.hostname.endsWith('.services.ai.azure.com') ||
    url?.hostname.endsWith('.cognitiveservices.azure.com')
  const isFoundryProject = url?.hostname.endsWith('.services.ai.azure.com') && pathname?.startsWith('/api/projects/')
  const isAzureVersioned = isOfficialAzureHost && pathname?.toLowerCase().endsWith('/openai/v1')
  // Deployment URLs always set the version. Cherry also sets it for custom Azure gateways.
  const overridesApiVersion = isAzure && (useDeploymentBasedUrls || (!isFoundryProject && !isAzureVersioned))
  const settingsApiVersion = 'apiVersion' in settings ? settings.apiVersion : undefined
  const queryApiVersion = query.get('api-version')
  // Omit the implicit Azure v1 default to keep existing unversioned replay IDs stable.
  const apiVersion = overridesApiVersion
    ? settingsApiVersion || undefined
    : (queryApiVersion ?? (isAzure ? undefined : settingsApiVersion))

  // Keep the first version in its historical slot. Stable key sorting preserves repeated values in wire order.
  const extraQuery: [string, string][] = []
  let seenVersion = false
  for (const entry of query) {
    if (entry[0] === 'api-version' && (overridesApiVersion || !seenVersion)) {
      seenVersion = true
      continue
    }
    extraQuery.push(entry)
  }
  extraQuery.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const route = [
    connectionId,
    endpointType,
    config.providerId,
    config.modelId,
    url?.origin,
    pathname,
    apiVersion,
    'project' in settings ? settings.project : undefined,
    'location' in settings ? settings.location : undefined,
    ...(extraQuery.length ? [extraQuery] : [])
  ]
  return createHash('sha256').update(JSON.stringify(route)).digest('hex')
}

export class ToolContinuationRouteError extends Error {
  constructor() {
    super('The route required to continue this tool call is unavailable. The tool results were retained.')
    this.name = 'ToolContinuationRouteError'
  }
}

/** Decide whether an active tool continuation must pin its source route or can run on the target route. */
export function decideContinuationRoute<Target>(input: {
  steps: readonly ActiveToolStep<Target>[]
  completedToolCallIds: ReadonlySet<string>
  targetRequiresPlainReasoning: boolean
}): ContinuationDecision<Target> {
  let pinned: { routeId: string; target: Target } | undefined
  for (const step of input.steps) {
    if (step.binding === 'plain-reasoning' && !input.targetRequiresPlainReasoning) continue
    if (!step.toolCallIds.some((id) => input.completedToolCallIds.has(id))) continue
    if (pinned && pinned.routeId !== step.routeId) throw new ToolContinuationRouteError()
    pinned = { routeId: step.routeId, target: step.target }
  }
  return pinned ? { kind: 'pin-origin', ...pinned } : { kind: 'use-target' }
}

export function isReplayUserMessage(
  message: LanguageModelV3Message
): message is Extract<LanguageModelV3Message, { role: 'user' }> {
  return message.role === 'user' && message.providerOptions?.cherry?.toolResultMedia !== true
}

export function getPendingReplayRoute(
  prompt: LanguageModelV3Prompt,
  options?: { targetRequiresPlainReasoning?: boolean }
): string | undefined {
  const active = prompt.slice(prompt.findLastIndex(isReplayUserMessage) + 1)
  const completedToolCallIds = new Set(
    active.flatMap((message) =>
      message.role === 'tool'
        ? message.content.flatMap((part) => (part.type === 'tool-result' ? [part.toolCallId] : []))
        : []
    )
  )
  const steps: ActiveToolStep<string>[] = active
    .filter((message) => message.role === 'assistant')
    .flatMap((message) => {
      const toolCallIds = message.content.flatMap((part) =>
        part.type === 'tool-call' && !part.providerExecuted ? [part.toolCallId] : []
      )
      return message.content.flatMap((part) => {
        const cherry = part.providerOptions?.cherry
        const routeId = cherry?.replayRouteId
        const binding = readReplayBinding(cherry)
        return typeof routeId === 'string' && binding !== 'none'
          ? [{ routeId, binding, toolCallIds, target: routeId }]
          : []
      })
    })
  const decision = decideContinuationRoute({
    steps,
    completedToolCallIds,
    targetRequiresPlainReasoning: options?.targetRequiresPlainReasoning ?? true
  })
  return decision.kind === 'pin-origin' ? decision.routeId : undefined
}
