import { isIPv4 } from 'node:net'
import os from 'node:os'

import type { ProviderOptions } from '@ai-sdk/provider-utils'

import { application } from '@application'
import {
  OLLAMA_NUM_CTX_CAPS_SHARED_CACHE_KEY,
  resolveEffectiveRequestContextWindow,
  resolveOllamaNumCtx,
  type OllamaNumCtxRequestSnapshot,
  type ResolveOllamaNumCtxInput
} from '@shared/ai/ollamaNumCtx'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { resolveAiSdkProviderId } from '../provider/endpoint'
import { getBaseUrl } from './provider'

export interface OllamaNumCtxResolution extends ResolveOllamaNumCtxInput {
  numCtx: number
}

export function usesOllamaWirePath(
  provider?: Provider,
  preferredEndpoint?: EndpointType | null,
  runtimeProviderId?: string | null
): boolean {
  if (runtimeProviderId === SystemProviderIds.ollama) return true
  if (!provider) return false
  return resolveAiSdkProviderId(provider, preferredEndpoint ?? undefined) === SystemProviderIds.ollama
}

/** True when Ollama is served on this machine (default host or loopback). */
export function isLocalOllamaApiHost(apiHost: string): boolean {
  const trimmed = apiHost.trim()
  if (!trimmed) return true

  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`)
    // Node keeps a trailing root dot (`localhost.`) and brackets IPv6 literals.
    const hostname = url.hostname
      .toLowerCase()
      .replace(/\.$/, '')
      .replace(/^\[|\]$/g, '')
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '::1') return true
    if (isIPv4(hostname) && Number(hostname.split('.')[0]) === 127) return true
    // IPv4-mapped loopback: URL normalizes `::ffff:127.0.0.1` to `::ffff:7f00:1`.
    const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(hostname)
    if (mapped) {
      const [, high = ''] = mapped
      return Number.parseInt(high, 16) >> 8 === 127
    }
    return false
  } catch {
    return true
  }
}

function readSessionCap(model: Model): number | null | undefined {
  try {
    const caps = application.get('CacheService').getShared(OLLAMA_NUM_CTX_CAPS_SHARED_CACHE_KEY)
    return caps?.[model.id]
  } catch {
    return undefined
  }
}

export function resolveOllamaRequestNumCtx(
  model: Model,
  provider?: Provider,
  preferredEndpoint?: EndpointType | null
): OllamaNumCtxResolution | undefined {
  const trainedContextWindow = model.contextWindow
  if (!trainedContextWindow || trainedContextWindow <= 0) return undefined

  const apiHost = provider != null ? getBaseUrl(provider, preferredEndpoint ?? ENDPOINT_TYPE.OLLAMA_CHAT) : ''
  const useLocalMemory = provider == null || isLocalOllamaApiHost(apiHost)

  const input: ResolveOllamaNumCtxInput = {
    trainedContextWindow,
    freeMemoryBytes: useLocalMemory ? os.freemem() : 0,
    totalMemoryBytes: useLocalMemory ? os.totalmem() : 0,
    sessionCap: readSessionCap(model)
  }
  return { ...input, numCtx: resolveOllamaNumCtx(input) }
}

export function resolveModelRequestContextWindow(
  model: Model,
  provider?: Provider,
  preferredEndpoint?: EndpointType | null,
  runtimeProviderId?: string | null
): number | undefined {
  if (!usesOllamaWirePath(provider, preferredEndpoint, runtimeProviderId)) {
    return model.contextWindow
  }
  const resolution = resolveOllamaRequestNumCtx(model, provider, preferredEndpoint)
  if (!resolution) return model.contextWindow
  return resolveEffectiveRequestContextWindow(model.contextWindow, resolution.numCtx)
}

/** Uses a frozen Ollama snapshot when present so budgets match the wire window. */
export function resolveRequestContextWindow(
  model: Model,
  provider?: Provider,
  preferredEndpoint?: EndpointType | null,
  runtimeProviderId?: string | null,
  ollamaNumCtx?: OllamaNumCtxRequestSnapshot | null
): number | undefined {
  if (ollamaNumCtx) {
    return resolveEffectiveRequestContextWindow(model.contextWindow, ollamaNumCtx.numCtx)
  }
  return resolveModelRequestContextWindow(model, provider, preferredEndpoint, runtimeProviderId)
}

export function readOllamaWireNumCtx(providerOptions: ProviderOptions): number | undefined {
  const ollama = providerOptions.ollama
  if (!ollama || typeof ollama !== 'object' || Array.isArray(ollama)) return undefined
  const options = (ollama as Record<string, unknown>).options
  if (!options || typeof options !== 'object' || Array.isArray(options)) return undefined
  const numCtx = (options as Record<string, unknown>).num_ctx
  return typeof numCtx === 'number' && Number.isFinite(numCtx) ? numCtx : undefined
}

export function writeOllamaWireNumCtx(providerOptions: ProviderOptions, numCtx: number): ProviderOptions {
  const ollama = (providerOptions.ollama ?? {}) as Record<string, unknown>
  const options =
    ollama.options && typeof ollama.options === 'object' && !Array.isArray(ollama.options)
      ? (ollama.options as Record<string, unknown>)
      : {}
  return {
    ...providerOptions,
    ollama: {
      ...ollama,
      options: { ...options, num_ctx: numCtx }
    }
  }
}
