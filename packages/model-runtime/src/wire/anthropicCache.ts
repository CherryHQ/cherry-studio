import type { AnthropicCacheTtl, RuntimeProvider } from '../types/provider'
import { isAIGatewayProvider } from '../types/providerPredicates'

export const ANTHROPIC_CACHE_DEFAULT_TOKEN_THRESHOLD = 1024
export const ANTHROPIC_CACHE_DEFAULT_LAST_N_MESSAGES = 2
export const ANTHROPIC_CACHE_DEFAULT_TTL = '5m' satisfies AnthropicCacheTtl

export interface EffectiveAnthropicCacheSettings {
  enabled: boolean
  tokenThreshold: number
  cacheSystemMessage: boolean
  cacheLastNMessages: number
  ttl: AnthropicCacheTtl
}

export function resolveAnthropicCacheSettings(
  provider: Pick<RuntimeProvider, 'settings'>
): EffectiveAnthropicCacheSettings {
  const settings = provider.settings?.cacheControl
  const tokenThreshold = settings?.tokenThreshold ?? ANTHROPIC_CACHE_DEFAULT_TOKEN_THRESHOLD

  return {
    // v1 used tokenThreshold: 0 as the off switch and migrated providers can still carry that shape.
    enabled: settings?.enabled !== false && tokenThreshold > 0,
    tokenThreshold,
    cacheSystemMessage: settings?.cacheSystemMessage ?? true,
    cacheLastNMessages: settings?.cacheLastNMessages ?? ANTHROPIC_CACHE_DEFAULT_LAST_N_MESSAGES,
    ttl: settings?.ttl ?? ANTHROPIC_CACHE_DEFAULT_TTL
  }
}

export function usesGatewayAutoCaching(provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>): boolean {
  return isAIGatewayProvider(provider)
}
