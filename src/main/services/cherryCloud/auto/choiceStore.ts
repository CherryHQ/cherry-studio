import { application } from '@application'

import type { AutoChoice } from './turnPlan'

// Losing a choice costs one prompt-cache miss, so it lives in the disposable internal cache.
const CACHE_KEY = 'cherryCloudAuto.choices'
const CHOICE_TTL_MS = 24 * 60 * 60_000
const MAX_CONVERSATIONS = 200

interface StoredChoices {
  /** The Cherry Cloud identity the choices belong to; another identity never reuses them. */
  identity: string
  choices: Record<string, AutoChoice>
}

function read(identity: string): StoredChoices {
  const stored = application.get('CacheService').get<StoredChoices>(CACHE_KEY)
  return stored?.identity === identity ? stored : { identity, choices: {} }
}

/** The model each conversation last answered on under Auto, for the current Cherry Cloud identity. */
export const autoChoiceStore = {
  get(identity: string, conversationId: string): AutoChoice | null {
    return read(identity).choices[conversationId] ?? null
  },

  set(identity: string, conversationId: string, choice: AutoChoice | null): void {
    const others = Object.entries(read(identity).choices).filter(([id]) => id !== conversationId)
    // Insertion order keeps the most recent conversation last, so the oldest are dropped first.
    const kept = others.slice(-(MAX_CONVERSATIONS - 1))
    const choices = Object.fromEntries(choice ? [...kept, [conversationId, choice]] : kept)
    application.get('CacheService').set<StoredChoices>(CACHE_KEY, { identity, choices }, CHOICE_TTL_MS)
  },

  /** Forgets every choice, as when the identity's policy turns Auto off. */
  clear(): void {
    application.get('CacheService').delete(CACHE_KEY)
  }
}
