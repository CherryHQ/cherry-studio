import { resolveAnthropicBetaHeaders } from '@cherrystudio/model-runtime/wire'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isClaude4SeriesModel, isClaude45ReasoningModel, isClaude5SeriesModel } from '@shared/utils/model'
import { isAwsBedrockProvider, isVertexProvider } from '@shared/utils/provider'

/** `serverWebSearch` is the finalized route decision (`webToolRoutes.webSearch === 'server'`), not the raw setting. */
export function addAnthropicHeaders(model: Model, provider?: Provider, serverWebSearch = false): string[] {
  return resolveAnthropicBetaHeaders({
    isClaude45Reasoning: isClaude45ReasoningModel(model),
    isClaude4Series: isClaude4SeriesModel(model) || isClaude5SeriesModel(model),
    isVertex: Boolean(provider && isVertexProvider(provider)),
    isBedrock: Boolean(provider && isAwsBedrockProvider(provider)),
    serverWebSearch
  })
}
