import { loggerService } from '@logger'
import { TranslationError, type TranslationSession } from '@main/ai/localModel'

import type { ClauseTranslator } from '../captions/TranslationQueue'
import { RestartLimit } from './RestartLimit'

const logger = loggerService.withContext('InterpretationLocalTranslator')

/** Includes loading the model again after a failure. */
const TIMEOUT_MS = 60_000

/** Translates with the local model. Another attempt loads it again if its process is gone. */
export function localTranslator(session: Promise<TranslationSession>): ClauseTranslator {
  const restarts = new RestartLimit()
  return {
    async translate({ text, direction: { source: from, target: to } }) {
      const model = await session
      return await model.translate({ text, from, to, signal: AbortSignal.timeout(TIMEOUT_MS) })
    },
    afterFailure(error, attempt) {
      if (error instanceof TranslationError && error.reason === 'text_too_long') return 'skip'
      // A clause that runs into the time limit again would otherwise outlast the restart limit and never end.
      const retries = attempt === 1 && restarts.allow()
      logger.warn('Translation failed', { retries, error })
      return retries ? 'retry' : 'end'
    }
  }
}
