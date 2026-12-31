import { createOpenrouterReasoningMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { RequestFeature } from '../feature'

/** Preserve OpenRouter reasoning metadata and remove redaction markers from displayed text. */
export const openrouterReasoningFeature: RequestFeature = {
  name: 'openrouter-reasoning',
  applies: (scope) => scope.sdkConfig.providerId === SystemProviderIds.openrouter,
  contributeModelAdapters: () => [
    definePlugin({
      name: 'openrouter-reasoning',
      enforce: 'pre',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createOpenrouterReasoningMiddleware())
      }
    })
  ]
}
