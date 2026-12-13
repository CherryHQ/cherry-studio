/**
 * useTemporaryTopic — lease a short-lived in-memory topic on the Main process.
 *
 * Used by single-turn quick assistants (selection toolbar, mini window) to
 * obtain a topic id whose messages live in `TemporaryChatService` (not
 * SQLite), so their scratch conversations never pollute persistent history.
 *
 * Lifecycle:
 *   - On mount (with `enabled: true`): `ai.temporary_topic.create`
 *   - On unmount / when `enabled` flips false / when `assistantId` changes:
 *     `ai.temporary_topic.delete`
 *   - Consumers can call `reset()` to drop the current topic and lease a
 *     fresh one (used by "new conversation" actions in the mini window).
 *
 * The returned `ready` flag guards the `useChat` call-site — consumers should
 * only submit messages once `ready` is true; until then `topicId` is `null`.
 *
 * Race handling: if the component unmounts (or reset is called) before the
 * request resolves, the hook still deletes the freshly created topic to avoid
 * Main-side leaks.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'

const logger = loggerService.withContext('useTemporaryTopic')

export interface UseTemporaryTopicOptions {
  /**
   * When falsy, no temp topic is leased and `topicId` stays `null`.
   * When truthy, a temp topic is leased. Default: `true` when `assistantId`
   * is provided, `false` otherwise — callers wanting to lease a temp topic
   * *without* an agent must pass `enabled: true` explicitly.
   */
  enabled?: boolean
  /**
   * Optional persisted agent id to bind the temp topic to. `undefined`
   * means the topic has no associated agent — main composes capabilities from
   * the default model preference.
   */
  assistantId?: string
}

export interface UseTemporaryTopicResult {
  /** Null until the temporary topic is created on Main. */
  topicId: string | null
  /** True once `topicId` is available. */
  ready: boolean
  /** Drop the current topic and lease a fresh one. No-op when disabled. */
  reset: () => void
}

export function useTemporaryTopic(options: UseTemporaryTopicOptions = {}): UseTemporaryTopicResult {
  const { assistantId, enabled = assistantId !== undefined } = options
  const [topicId, setTopicId] = useState<string | null>(null)
  /** Bumped by `reset()` to force the effect to re-run and allocate a new topic. */
  const [epoch, setEpoch] = useState(0)
  const activeIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!enabled) {
      setTopicId(null)
      return
    }

    let cancelled = false

    const body = assistantId ? { assistantId } : {}

    void ipcApi
      .request('ai.temporary_topic.create', body)
      .then((topic) => {
        activeIdRef.current = topic.id
        if (cancelled) {
          void ipcApi.request('ai.temporary_topic.delete', { id: topic.id }).catch((err) => {
            logger.warn('Failed to cleanup racing temporary topic', err as Error)
          })
          return
        }
        setTopicId(topic.id)
        logger.debug('Leased temporary topic', { topicId: topic.id, assistantId, epoch })
      })
      .catch((err) => {
        logger.error('Failed to create temporary topic', err as Error)
      })

    return () => {
      cancelled = true
      setTopicId(null)
      const idToCleanup = activeIdRef.current
      activeIdRef.current = null
      if (idToCleanup) {
        void ipcApi.request('ai.temporary_topic.delete', { id: idToCleanup }).catch((err) => {
          logger.warn('Failed to release temporary topic on unmount', err as Error)
        })
      }
    }
  }, [enabled, assistantId, epoch])

  const reset = useCallback(() => {
    setEpoch((n) => n + 1)
  }, [])

  return { topicId, ready: topicId !== null, reset }
}
