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
  /** Typed image-limit rejection retained after a failed drain (#20030). */
  rejection?: { limit: number; count: number }
}

export interface ComposerFollowupQueueSnapshot {
  items: ComposerFollowupQueueItem[]
  paused: boolean
}

export const COMPOSER_FOLLOWUPS_CACHE_KEY = (topicId: string) => `composer.followups.${topicId}` as const

export interface ComposerFollowupAcceptance {
  acceptedAt: number
}

export const COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY = (itemId: string) =>
  `composer.followup_acceptance.${itemId}` as const
