import { delay } from 'es-toolkit/promise'

import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import type { ClauseTranslator } from '../captions/TranslationQueue'
import { TranslationFailedError, type Translator } from './translator'

/** A distant model answers slowly, so one clause must not wait for the other. */
const AT_ONCE = 2
const RETRY_MS = 2_000
/** Without translations, the sound would be sent and paid for without a use. */
const GIVE_UP_MS = 60_000

/** Translates the clauses of one session, all with the same model, and ends it when that does not work. */
export function cloudTranslator(translator: Translator, signal: AbortSignal): ClauseTranslator {
  /** When the first clause failed after the last one that was translated. */
  let failingSince: number | undefined
  return {
    atOnce: AT_ONCE,
    async translate({ text, direction: { target } }) {
      const translation = await translator.translate(text, target, signal)
      failingSince = undefined
      return translation
    },
    async afterFailure(error, attempt) {
      const failure = error instanceof TranslationFailedError ? error.failure : 'passing'
      if (failure === 'refused') return 'end'
      failingSince ??= performance.now()
      if (failure === 'passing' && attempt === 1) {
        await delay(RETRY_MS)
        return 'retry'
      }
      return performance.now() - failingSince >= GIVE_UP_MS ? 'end' : 'skip'
    }
  }
}

export const translationFailureReason = (error: unknown): InterpretationErrorReason =>
  error instanceof TranslationFailedError && error.failure === 'refused'
    ? 'translation_refused'
    : 'translation_unavailable'
