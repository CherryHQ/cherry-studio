import { trim } from 'es-toolkit/compat'

import { formatApiHost, formatVertexApiHost, isWithTrailingSharp, validateApiHost } from '@renderer/utils/api'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import { isModelRoutedGatewayProvider } from '@shared/data/presets/gatewayChatRouting'
import { GROK_CLI_PROVIDER_ID } from '@shared/data/presets/grokCli'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { AuthConfig, Provider } from '@shared/data/types/provider'
import {
  formatApiHost as formatSharedApiHost,
  formatOllamaApiHost,
  routeToEndpoint,
  withoutTrailingApiVersion,
  withoutTrailingSlash
} from '@shared/utils/api'
import {
  isAzureOpenAIProvider,
  isCherryAIProvider,
  isPerplexityProvider,
  isVertexProvider
} from '@shared/utils/provider'

/**
 * Mirrors `formatNewApiBaseURL` in `src/main/ai/provider/config.ts`: NewAPI
 * multiplexes every protocol over one host, so the version belongs to the
 * route (`/v1`, `/v1beta` for Gemini) and is re-derived per endpoint. A `#`
 * terminator still opts out entirely (handled by the caller falling through
 * to the verbatim path).
 */
function formatNewApiPreviewBaseURL(baseURL: string, endpointType: EndpointType): string {
  // Trim first so a trailing space can't hide the version from the
  // end-anchored `withoutTrailingApiVersion` (production inputs arrive
  // pre-trimmed via `formatApiHost`/`routeToEndpoint`), and strip every
  // trailing slash for the same reason: the regex tolerates only one, while
  // `routeToEndpoint` removes all of them before the NewAPI builder runs.
  // Without this, `…/v1beta//` would keep its typed version in the preview
  // instead of being re-rooted to `/v1` like production.
  const host = withoutTrailingApiVersion(trim(baseURL).replace(/\/+$/, ''))
  return endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    ? formatSharedApiHost(host, true, 'v1beta')
    : formatSharedApiHost(host, true)
}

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
  // Trim before the `#` check: production sees the saved (trimmed) host via
  // `routeToEndpoint`, so `https://host# ` must still opt out of versioning.
  const primaryRawHost = primaryEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES ? anthropicApiHost || apiHost : apiHost
  const hasPrimaryTrailingSharp = isWithTrailingSharp(trim(primaryRawHost))
  const appendVersion = !hasPrimaryTrailingSharp
  const adapterFamily = primaryEndpoint ? provider.endpointConfigs?.[primaryEndpoint]?.adapterFamily : undefined
  const isNewApiAdapter = adapterFamily === 'newapi'
  // Production resolves the AI SDK provider from `adapterFamily`
  // (`resolveAiSdkProviderId`), so a migrated custom row can route through
  // the gateway adapter without carrying the canonical `gateway` id.
  const isGatewayAdapter =
    adapterFamily === 'gateway' || provider.id === 'gateway' || provider.presetProviderId === 'gateway'
  // AiHubMix and Dmxapi route each model to a different wire endpoint
  // (`resolveGatewayChatRoute`), so the host preview for the primary endpoint
  // is not the request URL for every model on the provider either. Dmxapi's
  // settings page hides the generic host field, but the helper still
  // suppresses the preview for any model-routed provider identity.
  const isModelRoutedGateway = isModelRoutedGatewayProvider(provider)
  // Copilot's adapter picks the wire path per model id (`gpt-5*`/`gpt-6*` go
  // to `/responses`, everything else to `/chat/completions` — see
  // `copilotEndpointPatch.test.ts`), so no single static preview is exact.
  // Production routes by provider id (`buildCopilotConfig`) and by
  // `adapterFamily` (`resolveAiSdkProviderId`), so check both.
  const isCopilotAdapter =
    adapterFamily === 'github-copilot-openai-compatible' ||
    provider.id === 'copilot' ||
    provider.presetProviderId === 'copilot'
  // Production matches these OAuth CLI providers by id and uses the raw
  // configured host (`buildCodexConfig`/`buildGrokCliConfig` in
  // `main/ai/provider/config.ts`): the shared version formatting in
  // `formatBaseURL` is bypassed, so no `/v1` may be appended here either —
  // the default Codex host already carries its full path
  // (`…/backend-api/codex`) and Grok CLI's carries its own `/v1`.
  const isRawBaseUrlProvider = provider.id === OPENAI_CODEX_PROVIDER_ID || provider.id === GROK_CLI_PROVIDER_ID
  // Adapter families whose SDK owns the request path (Azure deployment URLs,
  // Vertex publisher hosts, Bedrock converse, ComfyUI workflows) do not post
  // to `<formatted host><endpoint path>`, even on a custom row whose
  // `authType` does not trip the provider-level Azure/Vertex checks above.
  // Production selects these by `adapterFamily` (`resolveAiSdkProviderId`).
  const isNonDerivableAdapterFamily =
    adapterFamily !== undefined &&
    [
      'azure',
      'azure-responses',
      'google-vertex',
      'google-vertex-anthropic',
      'google-vertex-maas',
      'bedrock',
      'comfyui'
    ].includes(adapterFamily)
  let formattedHost: string

  if (primaryEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    formattedHost = formatApiHost(anthropicApiHost || apiHost, appendVersion)
  } else if (isRawBaseUrlProvider) {
    formattedHost = trim(apiHost).replace(/\/+$/, '')
  } else if (
    primaryEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    withoutTrailingSlash(trim(apiHost)) === 'https://generativelanguage.googleapis.com/v1beta'
  ) {
    // Google serves OpenAI-compatible chat under a separate `/openai` prefix
    // from native Gemini (`main/ai/provider/config.ts` `formatBaseURL`).
    // Ahead of the NewAPI branch: production applies this exact-host rule
    // before NewAPI version routing, so a relay pointed at Google keeps
    // `/v1beta/openai` instead of being re-rooted to `/v1`.
    formattedHost = 'https://generativelanguage.googleapis.com/v1beta/openai'
  } else if (isNewApiAdapter && appendVersion) {
    // Relay endpoints need newapi's version-prefix routing, not a verbatim host:
    // `https://api.example.com` serves chat at `/v1/chat/completions` and
    // Gemini at `/v1beta/...`, regardless of the version the user typed.
    formattedHost = formatNewApiPreviewBaseURL(apiHost, primaryEndpoint)
  } else if (
    provider.id === 'copilot' ||
    isCherryAIProvider(provider) ||
    isPerplexityProvider(provider) ||
    isAzureOpenAIProvider(provider) ||
    // Production's no-version list (`formatBaseURL` in `main/ai/provider/config.ts`)
    // also matches legacy `newapi`/`new-api` ids that carry no `newapi`
    // adapterFamily: those keep their verbatim host (the adapter branch above
    // already handled rows that do carry the family).
    provider.id === 'newapi' ||
    provider.id === 'new-api' ||
    provider.presetProviderId === 'newapi' ||
    provider.presetProviderId === 'new-api'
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
  } else {
    formattedHost = formatApiHost(apiHost, appendVersion)
  }

  // Production strips every trailing slash and splits `#`-terminated full
  // endpoint URLs (`routeToEndpoint`) before the SDK appends its path, so
  // repeated slashes and `#` full endpoints preview identically to production.
  const normalizedFormattedHost = formattedHost.replace(/\/+$/, '')
  const routedPrimary =
    hasPrimaryTrailingSharp && normalizedFormattedHost
      ? routeToEndpoint(`${normalizedFormattedHost}#`, primaryEndpoint)
      : { baseURL: normalizedFormattedHost, endpoint: '' }
  formattedHost = routedPrimary.baseURL

  const hostPreview = (() => {
    if (!trim(apiHost) || !validateApiHost(apiHost)) return ''
    if (isCopilotAdapter) return ''
    // Suppress here (not only in the `ApiHost` render gate) so no caller can
    // surface a preview this helper cannot derive exactly: Azure posts to
    // deployment URLs, the Vercel AI Gateway to `/language-model`, and Vertex
    // derives its publisher host from project/location — none of which is the
    // generic `<host><endpoint path>` shape below.
    // Managed Cherry Cloud ignores the configured host entirely (its builder
    // posts to the Cherry Cloud API origin), so no preview can be derived
    // from the draft host for that provider id either.
    if (isManagedCherryCloudModel(provider.id)) return ''
    if (
      isGatewayAdapter ||
      isModelRoutedGateway ||
      isNonDerivableAdapterFamily ||
      isAzureOpenAIProvider(provider) ||
      isVertexProvider(provider)
    )
      return ''
    if (primaryEndpoint === ENDPOINT_TYPE.OLLAMA_CHAT) return `${formattedHost}/chat`
    if (primaryEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) return `${formattedHost}/chat/completions`
    if (primaryEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) return `${formattedHost}/responses`
    if (primaryEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) return `${formattedHost}/messages`
    if (primaryEndpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
      const method =
        routedPrimary.endpoint === 'streamGenerateContent' ? 'streamGenerateContent?alt=sse' : 'generateContent'
      return `${formattedHost}/models/{model}:${method}`
    }

    return formattedHost
  })()

  const previewAnthropicHost = [anthropicApiHost, providerAnthropicHost].find(
    (host) => host.trim() && validateApiHost(host)
  )
  const anthropicHostPreview = (() => {
    if (!previewAnthropicHost || isManagedCherryCloudModel(provider.id)) return ''
    const formattedAnthropicHost = formatApiHost(previewAnthropicHost).replace(/\/+$/, '')
    const anthropicBaseUrl =
      isWithTrailingSharp(trim(previewAnthropicHost)) && formattedAnthropicHost
        ? routeToEndpoint(`${formattedAnthropicHost}#`, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).baseURL
        : formattedAnthropicHost
    return `${anthropicBaseUrl}/messages`
  })()

  return {
    hostPreview,
    anthropicHostPreview
  }
}
