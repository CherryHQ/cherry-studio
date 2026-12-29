import { simulateStreamingMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'

import type { RequestFeature } from '../feature'

/**
 * Simulate Streaming Plugin
 * Converts non-streaming responses to streaming format
 * Uses AI SDK's built-in simulateStreamingMiddleware
 */
const createSimulateStreamingPlugin = () =>
  definePlugin({
    name: 'simulate-streaming',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(simulateStreamingMiddleware())
    }
  })

/** Wrap non-streaming `generate()` as a single-chunk stream. */
export const simulateStreamingFeature: RequestFeature = {
  name: 'simulate-streaming',
  applies: (scope) =>
    scope.capabilities?.streamOutput === false ||
    scope.request.topicSettings?.streamOutput === false ||
    (scope.provider.id === LOCAL_LLM_PROVIDER_ID && scope.model.supportsStreaming === false),
  contributeModelAdapters: () => [createSimulateStreamingPlugin()]
}
