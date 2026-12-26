import type { EndpointType } from '@shared/data/types/model'

/**
 * Normalize a preset baseUrl for co-hosted detection (#27221). Trimming +
 * trailing-slash stripping keeps `https://host/v1` and `https://host/v1/`
 * in the same group without affecting the stored/runtime values.
 *
 * Main-only: both production callers live in `src/main/data/services`
 * (`ProviderService`, `ProviderRegistryService`), so this stays out of the
 * cross-process `@shared` surface per `docs/dev/references/architecture/shared-layer.md`.
 */
export function normalizePresetBaseUrlForComparison(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return undefined
  const trimmed = baseUrl.trim()
  if (!trimmed) return trimmed
  return trimmed.replace(/\/+$/, '')
}

/**
 * Sibling endpoints that share the preset's primary host (#27221).
 *
 * A preset often declares the identical `baseUrl` for `openai-chat-completions`
 * and `openai-responses` (dashscope, qwencloud, deepseek, … — 24 providers).
 * Those siblings are "co-hosted": when the user overrides the primary host
 * (Token Plan, proxy, LAN IP), the sibling must inherit the override unless
 * the user explicitly diverged it. Endpoints with a distinct preset host
 * (e.g. dashscope `anthropic-messages`) are never co-hosted.
 */
export function getCoHostedSiblingEndpoints(
  presetConfigs: Partial<Record<EndpointType, { baseUrl?: string }>> | null | undefined,
  primaryEndpoint: EndpointType | undefined | null
): Set<EndpointType> {
  const coHosted = new Set<EndpointType>()
  if (!presetConfigs || !primaryEndpoint) return coHosted
  const primaryPresetBaseUrl = normalizePresetBaseUrlForComparison(presetConfigs[primaryEndpoint]?.baseUrl)
  if (primaryPresetBaseUrl === undefined) return coHosted
  for (const [key, config] of Object.entries(presetConfigs)) {
    const ep = key as EndpointType
    if (ep === primaryEndpoint) continue
    if (normalizePresetBaseUrlForComparison(config?.baseUrl) === primaryPresetBaseUrl) {
      coHosted.add(ep)
    }
  }
  return coHosted
}
