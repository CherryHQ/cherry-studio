/**
 * Sets `anthropic-beta` for Anthropic-DIRECT requests (Bedrock handles
 * beta flags via `providerOptions.bedrock.anthropicBeta`).
 */

import {
  type AiPlugin,
  definePlugin,
  type StreamTextParams,
  type StreamTextResult
} from '@cherrystudio/model-runtime/runtime'
import { mergeAnthropicBetaHeader } from '@cherrystudio/model-runtime/wire'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isAnthropicModel } from '@shared/utils/model'

import { addAnthropicHeaders } from '../../../../utils/anthropicHeaders'
import type { RequestFeature } from '../feature'

export interface AnthropicHeadersPluginConfig {
  model: Model
  provider: Provider
  serverWebSearch: boolean
}

const createAnthropicHeadersPlugin = ({
  model,
  provider,
  serverWebSearch
}: AnthropicHeadersPluginConfig): AiPlugin<StreamTextParams, StreamTextResult> =>
  definePlugin<StreamTextParams, StreamTextResult>({
    name: 'anthropic-headers',
    enforce: 'pre',
    transformParams: (params) => {
      const headers = mergeAnthropicBetaHeader(
        params.headers as Record<string, string> | undefined,
        addAnthropicHeaders(model, provider, serverWebSearch)
      )
      return headers === params.headers ? params : { ...params, headers }
    }
  })

export const anthropicHeadersFeature: RequestFeature = {
  name: 'anthropic-headers',
  applies: (scope) =>
    Boolean(scope.assistant) &&
    isAnthropicModel(scope.model) &&
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    scope.aiSdkProviderId !== 'bedrock',
  contributeModelAdapters: (scope) => [
    createAnthropicHeadersPlugin({
      model: scope.model,
      provider: scope.provider,
      serverWebSearch: scope.webToolRoutes?.webSearch === 'server'
    })
  ]
}
