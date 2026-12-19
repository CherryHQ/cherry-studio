import {
  appendUrlPath,
  formatApiHost,
  formatVertexApiHost,
  isWithTrailingSharp,
  validateApiHost
} from '@renderer/utils/api'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { AuthConfig, Provider } from '@shared/data/types/provider'
import { formatOllamaApiHost, formatOpenAIChatBaseHost } from '@shared/utils/api'
import {
  isAzureOpenAIProvider,
  isCherryAIProvider,
  isNewApiProvider,
  isPerplexityProvider,
  isVertexProvider
} from '@shared/utils/provider'

export function buildHostEndpointPreviews(params: {
  provider: Provider
  /** Vertex-only: provider's iam-gcp authConfig from `/providers/:id/auth-config`. */
  authConfig?: AuthConfig | null
  primaryEndpoint: EndpointType
  apiHost: string
  anthropicApiHost: string
  providerAnthropicHost: string
}) {
  const { provider, authConfig, primaryEndpoint, apiHost, anthropicApiHost, providerAnthropicHost } = params
  const appendVersion = !isWithTrailingSharp(apiHost)
  let formattedHost: string

  if (primaryEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    formattedHost = formatApiHost(anthropicApiHost || apiHost, appendVersion)
  } else if (
    provider.id === 'copilot' ||
    isCherryAIProvider(provider) ||
    isPerplexityProvider(provider) ||
    isNewApiProvider(provider) ||
    isAzureOpenAIProvider(provider)
  ) {
    formattedHost = formatApiHost(apiHost, false)
  } else if (primaryEndpoint === ENDPOINT_TYPE.OLLAMA_CHAT) {
    formattedHost = formatOllamaApiHost(apiHost)
  } else if (isVertexProvider(provider)) {
    // Ahead of the generic google-generate-content rule, mirroring the request
    // path in `main/ai/provider/config.ts` — Vertex owns its own base URL.
    // Vertex project/location live on the `iam-gcp` authConfig discriminator.
    // Empty fallbacks keep the formatter resilient when authConfig is unset
    // during onboarding — formatVertexApiHost still produces a usable preview.
    const project = authConfig?.type === 'iam-gcp' ? authConfig.project : ''
    const location = authConfig?.type === 'iam-gcp' ? authConfig.location : ''
    formattedHost = formatVertexApiHost({ apiHost, project, location })
  } else if (primaryEndpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    formattedHost = formatApiHost(apiHost, appendVersion, 'v1beta')
  } else if (primaryEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) {
    formattedHost = formatOpenAIChatBaseHost(apiHost, appendVersion)
  } else {
    formattedHost = formatApiHost(apiHost, appendVersion)
  }

  const hostPreview = (() => {
    if (primaryEndpoint === ENDPOINT_TYPE.OLLAMA_CHAT) return appendUrlPath(formattedHost, '/chat')
    if (provider.id === 'gateway') return appendUrlPath(formattedHost, '/language-model')
    if (isAzureOpenAIProvider(provider)) {
      const version = provider.settings?.apiVersion?.trim() || ''
      const path = primaryEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES ? '/v1/responses' : '/v1/chat/completions'
      return appendUrlPath(formattedHost, `${path}?apiVersion=${version || 'v1'}`)
    }
    if (primaryEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
      return appendUrlPath(formattedHost, '/chat/completions')
    if (primaryEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) return appendUrlPath(formattedHost, '/responses')
    if (primaryEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) return appendUrlPath(formattedHost, '/messages')
    if (isVertexProvider(provider)) return appendUrlPath(formattedHost, '/publishers/google')
    if (primaryEndpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) return appendUrlPath(formattedHost, '/models')

    return formattedHost
  })()

  const previewAnthropicHost = [anthropicApiHost, providerAnthropicHost].find(
    (host) => host.trim() && validateApiHost(host)
  )
  const anthropicHostPreview = previewAnthropicHost
    ? appendUrlPath(formatApiHost(previewAnthropicHost), '/messages')
    : ''

  return {
    hostPreview,
    anthropicHostPreview
  }
}
