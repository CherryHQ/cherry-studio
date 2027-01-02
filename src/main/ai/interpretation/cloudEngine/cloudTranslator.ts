import { delay } from 'es-toolkit/promise'

import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import type { ClauseTranslator } from '../captions/TranslationQueue'
import { TranslationFailedError, type Translator } from './translator'

/** A distant model answers slowly, so one clause must not wait for the other. */
const AT_ONCE = 2
const RETRY_MS = 2_000
/** Without translations, the sound would be sent and paid for without a use. */
const GIVE_UP_MS = 60_000

export interface CloudTranslator extends ClauseTranslator {
  readonly unavailable: Promise<void>
  dispose(): void
}

/** Translates the clauses of one session, all with the same model, and ends it when that does not work. */
export function cloudTranslator(translator: Translator, signal: AbortSignal): CloudTranslator {
  const unavailable = Promise.withResolvers<void>()
  let deadline: ReturnType<typeof setTimeout> | undefined
  let ended = signal.aborted
  const clearDeadline = () => {
    clearTimeout(deadline)
    deadline = undefined
  }
  const dispose = () => {
    ended = true
    clearDeadline()
    signal.removeEventListener('abort', dispose)
  }
  const expire = () => {
    dispose()
    unavailable.resolve()
  }
  if (!ended) signal.addEventListener('abort', dispose, { once: true })

  return {
    atOnce: AT_ONCE,
    unavailable: unavailable.promise,
    dispose,
    async translate({ text, direction: { target } }) {
      if (ended) return ''
      const translation = await translator.translate(text, target, signal)
      clearDeadline()
      return translation
    },
    async afterFailure(error, attempt) {
      if (ended) return 'skip'
      const failure = error instanceof TranslationFailedError ? error.failure : 'passing'
      if (failure === 'refused') return 'end'
      deadline ??= setTimeout(expire, GIVE_UP_MS)
      if (failure === 'passing' && attempt === 1) {
        await delay(RETRY_MS)
        return 'retry'
      }
      return 'skip'
    }
  }
}

export const translationFailureReason = (error: unknown): InterpretationErrorReason =>
  error instanceof TranslationFailedError && error.failure === 'refused'
    ? 'translation_refused'
    : 'translation_unavailable'
