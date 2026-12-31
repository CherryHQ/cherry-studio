import { createStripReasoningReplayMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { RequestFeature } from '../feature'

export { createStripReasoningReplayMiddleware }

const createStripReasoningReplayPlugin = () =>
  definePlugin({
    name: 'strip-reasoning-replay',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createStripReasoningReplayMiddleware())
    }
  })

/** Providers whose Responses endpoint rejects reasoning input items. */
export const stripReasoningReplayFeature: RequestFeature = {
  name: 'strip-reasoning-replay',
  applies: (scope) =>
    scope.aiSdkProviderId === 'open-responses' && matchesPreset(scope.provider, SystemProviderIds.huggingface),
  contributeModelAdapters: () => [createStripReasoningReplayPlugin()]
}
