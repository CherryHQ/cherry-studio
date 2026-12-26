import type { ConversationId, EntryId } from '@earendil-works/pi-durable'

import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { openDurableStorage, probeDurableStoreFile } from '@main/ai/agentSession/durableNativeContext'
import type { AgentSessionForkAvailabilityDecision } from '@shared/ai/agentSessionFork'

import type { RuntimeForkProbeCandidate } from '../fork'
import { DurableForkCheckpointSchema } from './forkCheckpoint'

export async function probePiFork(candidates: readonly RuntimeForkProbeCandidate[]) {
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context')
  const results = new Map<string, AgentSessionForkAvailabilityDecision>()
  const stores = new Map<string, Array<{ messageId: string; conversation: ConversationId; entries: EntryId[] }>>()
  for (const { messageId, checkpoint, checkpoints } of candidates) {
    const selected = DurableForkCheckpointSchema.safeParse(checkpoint)
    const prefix = DurableForkCheckpointSchema.array().safeParse(checkpoints)
    if (
      !selected.success ||
      !prefix.success ||
      prefix.data.some(
        (c) => c.backendId !== selected.data.backendId || c.conversationId !== selected.data.conversationId
      )
    ) {
      results.set(messageId, { enabled: false, reason: 'unsupported_checkpoint' })
      continue
    }
    const { backendId, conversationId, entryId } = selected.data
    const entries = new Set(prefix.data.map((c) => Number(c.entryId) as EntryId))
    entries.add(Number(entryId) as EntryId)
    if ([...entries].some((id) => id > Number(entryId))) {
      results.set(messageId, { enabled: false, reason: 'history_changed' })
      continue
    }
    const group = stores.get(backendId) ?? []
    group.push({ messageId, conversation: Number(conversationId) as ConversationId, entries: [...entries] })
    stores.set(backendId, group)
  }
  for (const [backendId, group] of stores) {
    try {
      const store = contexts.durableStore(backendId)
      const state = probeDurableStoreFile(store)
      if (store.state !== 'bound') continue
      if (state === 'missing') {
        for (const { messageId } of group) results.set(messageId, { enabled: false, reason: 'history_missing' })
        continue
      }
      if (state !== 'present') continue
      const storage = await openDurableStorage(store, 'ro')
      try {
        const visible = new Map<ConversationId, Map<EntryId, boolean>>()
        for (const { messageId, conversation, entries } of group) {
          let cache = visible.get(conversation)
          if (!cache) {
            if (!(await storage.conversation(conversation, BACKGROUND_CONTEXT))) {
              results.set(messageId, { enabled: false, reason: 'history_missing' })
              continue
            }
            cache = new Map()
            visible.set(conversation, cache)
          }
          for (const id of entries) {
            // The scoped overload respects every ancestor's fork point.
            if (!cache.has(id)) cache.set(id, Boolean(await storage.entry(conversation, id, BACKGROUND_CONTEXT)))
            if (!cache.get(id)) {
              results.set(messageId, { enabled: false, reason: 'history_changed' })
              break
            }
          }
          if (!results.has(messageId)) results.set(messageId, { enabled: true })
        }
      } finally {
        await storage.close(BACKGROUND_CONTEXT)
      }
    } catch {
      // A temporarily unreadable store leaves unresolved candidates unknown.
    }
  }
  return results
}
