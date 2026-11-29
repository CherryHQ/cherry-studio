import type { ComposerQueuedMessagePayload } from './transport'

/** Renderer-owned serialized draft shape carried opaquely through the main-process queue. */
export interface ComposerFollowupDraft {
  text: string
  tokens: Array<{
    id: string
    kind: string
    label: string
    icon?: string
    description?: string
    sourceMessageId?: string
    promptText?: string
    payload?: unknown
    index: number
    textOffset: number
  }>
}

export interface ComposerFollowupQueueItem {
  id: string
  draft: ComposerFollowupDraft
  payload: ComposerQueuedMessagePayload
  sending?: true
  editing?: true
}

export interface ComposerFollowupQueueSnapshot {
  items: ComposerFollowupQueueItem[]
  paused: boolean
}

export const COMPOSER_FOLLOWUPS_CACHE_KEY = (topicId: string) => `composer.followups.${topicId}` as const
