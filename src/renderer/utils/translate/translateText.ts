import { t } from 'i18next'
import { v4 as uuid } from 'uuid'

import { ipcApi } from '@renderer/ipc'
import { getFailedProviderId } from '@shared/ai/executionIdentity'
import { isTranslateLangCode, type TranslateLangCode } from '@shared/data/preference/preferenceTypes'
import type { TranslateLanguage } from '@shared/data/types/translate'

/** Must stay in sync with main-side prefix (validated in `translateService.open`). */
const TRANSLATE_STREAM_PREFIX = 'translate:'

/**
 * Translate `text` to `targetLanguage` via main's `translate.open` IPC.
 * Per-chunk `onResponse(accumulated, isComplete)` lets the caller pace the
 * display (see `useSmoothStream`). `signal` aborts via the `ai.stream.abort` route.
 */
export const translateText = async (
  text: string,
  targetLanguage: TranslateLangCode | TranslateLanguage,
  onResponse?: (text: string, isComplete: boolean) => void,
  signal?: AbortSignal
): Promise<string> => {
  if (signal?.aborted) {
    throw new DOMException('Translation aborted before start', 'AbortError')
  }

  const targetLangCode = typeof targetLanguage === 'string' ? targetLanguage : targetLanguage.langCode
  if (!isTranslateLangCode(targetLangCode) || targetLangCode === 'unknown') {
    throw new Error(`Invalid target language: ${targetLangCode}`)
  }

  const streamId = `${TRANSLATE_STREAM_PREFIX}${uuid()}`

  let accumulated = ''
  let cleaned = false
  const unsubscribers: Array<() => void> = []

  let abortListener: (() => void) | undefined
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    for (const off of unsubscribers) {
      try {
        off()
      } catch {
        // listener unsub never throws meaningfully
      }
    }
    if (signal && abortListener) signal.removeEventListener('abort', abortListener)
  }

  return new Promise<string>((resolve, reject) => {
    // Subscribe **before** calling main. Main starts the stream synchronously
    // inside `translate.open`, so the first chunk can land between `open()`'s
    // resolve and any post-await subscriber registration.
    unsubscribers.push(
      ipcApi.on('ai.stream.chunk', ({ topicId, chunk }) => {
        if (topicId !== streamId) return
        if (
          chunk &&
          (chunk as { type?: string }).type === 'text-delta' &&
          typeof (chunk as { delta?: unknown }).delta === 'string'
        ) {
          accumulated += (chunk as { delta: string }).delta
          onResponse?.(accumulated, false)
        }
      })
    )

    unsubscribers.push(
      ipcApi.on('ai.stream.done', ({ topicId }) => {
        if (topicId !== streamId) return
        const trimmed = accumulated.trim()
        cleanup()
        if (!trimmed) {
          reject(new Error(t('translate.error.empty')))
          return
        }
        onResponse?.(trimmed, true)
        resolve(trimmed)
      })
    )

    unsubscribers.push(
      ipcApi.on('ai.stream.error', ({ topicId, executionId, error }) => {
        if (topicId !== streamId) return
        cleanup()
        // Preserve error.name (e.g. 'AbortError') so downstream
        // `isAbortError(...)` classifies user stops correctly.
        const message =
          error?.i18nKey === 'output_token_limit_reached'
            ? t('error.output_token_limit_reached')
            : (error?.message ?? 'Translation stream error')
        const err = new Error(message)
        if (error?.name) err.name = error.name
        if (error?.i18nKey) Object.assign(err, { i18nKey: error.i18nKey })
        if (error?.finishReason) Object.assign(err, { finishReason: error.finishReason })
        const providerId = getFailedProviderId(error, executionId)
        if (providerId) Object.assign(err, { providerId })
        reject(err)
      })
    )

    if (signal) {
      abortListener = () => {
        // A paused stream can emit done. Settle locally before it can look like a completed translation.
        cleanup()
        reject(new DOMException('Translation aborted', 'AbortError'))
        void ipcApi.request('ai.stream.abort', { topicId: streamId }).catch(() => undefined)
      }
      signal.addEventListener('abort', abortListener, { once: true })
    }

    ipcApi.request('translate.open', { streamId, text, targetLangCode }).catch((openError: unknown) => {
      cleanup()
      reject(openError instanceof Error ? openError : new Error(String(openError)))
    })
  })
}
