import type { LanguageModelMiddleware } from 'ai'

import { createReplayMiddleware as createPortableReplayMiddleware } from '@cherrystudio/model-runtime/middlewares'

import { runWithResponsesStoreObserver } from '../utils/responsesSseNormalizer'
import type { ReplayContract } from './types'

/** Create one unified AI SDK replay middleware driven by a resolved `ReplayContract`. */
export function createReplayMiddleware(routeId: string, contract: ReplayContract): LanguageModelMiddleware {
  return createPortableReplayMiddleware(routeId, contract, { runWithResponsesStoreObserver })
}
