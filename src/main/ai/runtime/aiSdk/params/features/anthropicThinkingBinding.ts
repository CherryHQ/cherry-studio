import { createAnthropicThinkingBindingMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'

import type { RequestFeature } from '../feature'

const preservedThinkingModel = /^claude-(?:(?:opus|sonnet|haiku)-5-5|(?:fable|mythos)-5-[12])(?:-\d{8})?$/

const plugin = definePlugin({
  name: 'anthropic-thinking-binding',
  enforce: 'pre',
  configureContext: (context) => {
    context.middlewares ??= []
    context.middlewares.push(createAnthropicThinkingBindingMiddleware())
  }
})

export const anthropicThinkingBindingFeature: RequestFeature = {
  name: plugin.name,
  applies: ({ request, sdkConfig }) => {
    if (
      request.contextOwner === 'caller' ||
      sdkConfig.providerId !== 'anthropic' ||
      !preservedThinkingModel.test(sdkConfig.modelId)
    )
      return false
    const settings = sdkConfig.providerSettings
    return (
      'baseURL' in settings &&
      typeof settings.baseURL === 'string' &&
      URL.parse(settings.baseURL)?.origin === 'https://api.anthropic.com'
    )
  },
  contributeModelAdapters: () => [plugin]
}
