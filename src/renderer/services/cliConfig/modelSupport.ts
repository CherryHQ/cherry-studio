import { getLocalAgentModelSupport } from '@shared/ai/localAgentModel'
import { MODEL_CONFIGURED_CLI_TOOL_IDS, type ModelConfiguredCli } from '@shared/cliConfig'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { CodeCli } from '@shared/types/codeCli'
import { isEmbeddingModel, isPublicGatewayRoutableModel, isRerankModel, isTextToImageModel } from '@shared/utils/model'
import {
  isAgentOnlyProvider,
  isCherryAIProvider,
  isGeminiProvider,
  isLoginBasedProvider,
  resolveEndpointDialect
} from '@shared/utils/provider'

/**
 * Aggregators fronting Gemini behind a non-Gemini provider type, surfaced
 * here so Gemini-compatible CLIs can select them despite lacking a Gemini endpoint.
 */
const GEMINI_AGGREGATOR_PROVIDERS = new Set(['aihubmix', 'dmxapi', 'new-api', 'cherryin'])

const hasEndpoint = (p: Provider, type: EndpointType): boolean => Boolean(p.endpointConfigs?.[type]?.baseUrl)
const hasAnthropic = (p: Provider): boolean => hasEndpoint(p, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
const hasOpenAILike = (p: Provider): boolean =>
  hasEndpoint(p, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) || hasEndpoint(p, ENDPOINT_TYPE.OPENAI_RESPONSES)
const hasGemini = (p: Provider): boolean => hasEndpoint(p, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)

const filterGeminiProviders = (providers: Provider[]): Provider[] =>
  providers.filter((p) => isGeminiProvider(p) || hasGemini(p) || GEMINI_AGGREGATOR_PROVIDERS.has(p.id))

function hasAnyModelEndpoint(model: Model, endpoints: readonly EndpointType[]): boolean {
  if (!model.endpointTypes?.length) return true
  return model.endpointTypes.some((endpoint) => endpoints.includes(endpoint))
}

/**
 * Filters candidate providers against a CLI descriptor's declared `modelSupport`
 * policy (`endpoints` and optional `providerPolicy`) without keeping a separate
 * hardcoded map of CLI tools to endpoints.
 */
export function filterSupportedProvidersForCliTool(
  tool: CodeCli | ModelConfiguredCli | string,
  providers: Provider[]
): Provider[] {
  const support = getLocalAgentModelSupport(tool)
  if (!support) return []
  switch (support.providerPolicy) {
    case 'none':
      return []
    case 'openclaw-gateway':
      return providers.filter((p) => !isAgentOnlyProvider(p))
    case 'gemini-with-aggregators':
      return filterGeminiProviders(providers)
    case 'deepseek-direct':
      return providers.filter(
        (p) =>
          !isLoginBasedProvider(p) &&
          (p.authOptional || p.apiKeys.some((key) => key.isEnabled)) &&
          (hasAnthropic(p) || hasOpenAILike(p)) &&
          (resolveEndpointDialect(p, p.defaultChatEndpoint ?? undefined).developerRole || hasAnthropic(p))
      )
    case 'endpoints':
    default:
      return providers.filter((provider) => support.endpoints.some((endpoint) => hasEndpoint(provider, endpoint)))
  }
}

export function modelSupportsCliTool(cliTool: CodeCli | ModelConfiguredCli | string, model: Model): boolean {
  const support = getLocalAgentModelSupport(cliTool)
  if (!support || support.providerPolicy === 'none') return false
  if (support.gatewayRoutableOnly) return isPublicGatewayRoutableModel(model)
  return hasAnyModelEndpoint(model, support.endpoints)
}

export function filterCliProviders(tool: CodeCli | ModelConfiguredCli, providers: Provider[]): Provider[] {
  return filterSupportedProvidersForCliTool(tool, providers).filter(
    (provider) =>
      provider.isEnabled &&
      !isCherryAIProvider(provider) &&
      (tool === CodeCli.OPENCLAW || !isLoginBasedProvider(provider))
  )
}

export function isCliChatModel(tool: CodeCli | ModelConfiguredCli, model: Model): boolean {
  return (
    modelSupportsCliTool(tool, model) && !isEmbeddingModel(model) && !isRerankModel(model) && !isTextToImageModel(model)
  )
}

export function getGatewayProviderIds(providers: Provider[]): Set<string> {
  return new Set(
    providers.filter((provider) => provider.isEnabled && !isAgentOnlyProvider(provider)).map((provider) => provider.id)
  )
}

export function isCliGatewayModel(providerIds: ReadonlySet<string>, model: Model): boolean {
  return providerIds.has(model.providerId) && isPublicGatewayRoutableModel(model)
}

const MODEL_CONFIGURED_CLI_TOOLS: ReadonlySet<string> = new Set(MODEL_CONFIGURED_CLI_TOOL_IDS)

export function isModelConfiguredCli(cliTool: string): cliTool is ModelConfiguredCli {
  return MODEL_CONFIGURED_CLI_TOOLS.has(cliTool)
}
