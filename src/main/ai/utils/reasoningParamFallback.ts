import type { FetchFunction } from '@ai-sdk/provider-utils'

import { withReasoningParamFallback as withPortableReasoningParamFallback } from '@cherrystudio/model-runtime/wire'
import { loggerService } from '@logger'

const logger = loggerService.withContext('aiCore.utils.reasoningParamFallback')

export function withReasoningParamFallback(baseFetch: FetchFunction): FetchFunction {
  return withPortableReasoningParamFallback(baseFetch, logger)
}
