import { existsSync, readFileSync } from 'node:fs'

import type { Candidate, ProviderRow } from '../types'

export interface RegistryProvider {
  id: string
  name: string
  defaultChatEndpoint?: string
  availableInEditions?: string[]
  endpointConfigs?: Record<string, { baseUrl?: string }>
}

export interface Registry {
  version?: string
  providers: RegistryProvider[]
}

export function loadRegistry(file: string): Registry | null {
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Registry
    return Array.isArray(parsed.providers) ? parsed : null
  } catch {
    return null
  }
}

export function findRegistryProvider(registry: Registry | null, provider: ProviderRow): RegistryProvider | null {
  if (!registry) return null
  const wanted = [provider.providerId, provider.presetProviderId].filter(Boolean) as string[]
  return registry.providers.find((entry) => wanted.includes(entry.id)) ?? null
}

export function registryBaseUrl(entry: RegistryProvider | null, edition = 'global'): string | null {
  const endpoint = entry?.endpointConfigs?.['openai-chat-completions']
  if (!endpoint?.baseUrl) return null
  if (!entry?.availableInEditions?.length || entry.availableInEditions.includes(edition)) {
    return endpoint.baseUrl
  }
  return endpoint.baseUrl
}

export function providerBaseUrl(provider: ProviderRow, registry: Registry | null, edition = 'global'): string | null {
  const override = provider.endpointConfigs?.['openai-chat-completions']?.baseUrl
  if (typeof override === 'string' && override.length > 0) return override
  return registryBaseUrl(findRegistryProvider(registry, provider), edition)
}

// Cherry treats these presets as already carrying their own route layout.
const NO_VERSION_PROVIDERS = new Set(['copilot', 'cherryai', 'perplexity', 'newapi', 'new-api', 'azure-openai'])
const VERSION_SEGMENT = /\/v\d+(?:alpha|beta)?(?:\/|$)/i

export function endpointBase(candidate: Candidate): string {
  const normalized = candidate.baseUrl.trim().replace(/\/+$/, '')
  if (normalized.endsWith('#')) return normalized.slice(0, -1)
  const ids = [candidate.providerId, candidate.presetProviderId].filter(Boolean) as string[]
  if (ids.some((id) => NO_VERSION_PROVIDERS.has(id))) return normalized
  if (VERSION_SEGMENT.test(normalized)) return normalized
  return `${normalized}/v1`
}
