import {
  createGatewayAnthropicCacheMiddleware,
  gatewayUsageNormalizeMiddleware
} from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { resolveAnthropicCacheSettings, usesGatewayAutoCaching } from '@shared/ai/anthropicCache'
import type { Provider } from '@shared/data/types/provider'

import type { RequestFeature } from '../feature'

export {
  ensureNestedV3Usage,
  isFlatV3Usage as isFlatUsage,
  normalizeFlatV3Usage,
  normalizeFlatV3Usage as normalizeGatewayUsage
} from '@main/ai/utils/usageNormalize'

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

/**
 * The gateway discards the `anthropic` provider options that `anthropicCacheFeature` writes
 * onto prompt parts; enabling its own caching is the only way those breakpoints survive.
 */
function createGatewayAnthropicCachePlugin(provider: Provider) {
  const { ttl } = resolveAnthropicCacheSettings(provider)
  return definePlugin({
    name: 'gateway-anthropic-cache',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createGatewayAnthropicCacheMiddleware({ ttl }))
    }
  })
}

export const gatewayUsageNormalizeFeature: RequestFeature = {
  name: 'gateway-usage-normalize',
  // Flat usage can surface on any provider path; `isFlatV3Usage` is the gate.
  applies: () => true,
  contributeModelAdapters: () => [createGatewayUsageNormalizePlugin()]
}

export const gatewayAnthropicCacheFeature: RequestFeature = {
  name: 'gateway-anthropic-cache',
  applies: (scope) => usesGatewayAutoCaching(scope.provider) && resolveAnthropicCacheSettings(scope.provider).enabled,
  contributeModelAdapters: (scope) => [createGatewayAnthropicCachePlugin(scope.provider)]
}
