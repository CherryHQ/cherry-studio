import {
  COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY,
  COMPOSER_FOLLOWUPS_CACHE_KEY,
  type ComposerFollowupQueueItem
} from '@shared/ai/composerFollowups'

import { MockUseCacheUtils } from './useCache'

type QueueItem = ComposerFollowupQueueItem
type Dispatch = (topicId: string, item: QueueItem) => boolean | Promise<boolean>

type RecordState = {
  items: QueueItem[]
  paused: boolean
  editors: Set<string>
  sending: Set<string>
}

const emptyRecord = (): RecordState => ({ items: [], paused: false, editors: new Set(), sending: new Set() })

/**
 * Test double for the main-process follow-up queue boundary. It owns queue state and publishes
 * snapshots into the shared-cache mock exactly as the main service does, keeping renderer tests
 * honest about the asynchronous IPC/handoff boundary.
 */
export function createFollowupQueueHarness() {
  const records = new Map<string, RecordState>()
  let nextId = 1
  let dispatch: Dispatch = () => true

  const recordFor = (topicId: string) => {
    let record = records.get(topicId)
    if (!record) {
      record = emptyRecord()
      records.set(topicId, record)
    }
    return record
  }

  const publish = (topicId: string) => {
    const record = records.get(topicId)
    const key = COMPOSER_FOLLOWUPS_CACHE_KEY(topicId)
    if (!record || (!record.items.length && !record.editors.size)) {
      MockUseCacheUtils.deleteSharedCacheValue(key)
      records.delete(topicId)
      return
    }
    MockUseCacheUtils.setSharedCacheValue(key, {
      items: record.items.map((item) => ({
        ...item,
        ...(record.sending.has(item.id) ? { sending: true as const } : {}),
        ...(record.editors.has(item.id) ? { editing: true as const } : {})
      })),
      paused: record.paused
    })
  }

  const send = async (topicId: string, id: string) => {
    const record = records.get(topicId)
    const item = record?.items.find((candidate) => candidate.id === id)
    if (!record || !item || record.editors.has(id) || record.sending.has(id)) return false
    record.sending.add(id)
    publish(topicId)
    let sent = false
    try {
      sent = await dispatch(topicId, item)
      if (!sent) throw new Error('dispatch rejected')
      record.items = record.items.filter((candidate) => candidate.id !== id)
      MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY(id), { acceptedAt: Date.now() })
      return true
    } catch {
      record.paused = true
      return false
    } finally {
      record.sending.delete(id)
      publish(topicId)
    }
  }

  return {
    reset() {
      records.clear()
      nextId = 1
      dispatch = () => true
    },
    setDispatcher(next: Dispatch) {
      dispatch = next
    },
    send,
    async drain(topicId: string) {
      for (;;) {
        const record = records.get(topicId)
        const head = record?.items.find((item) => !record.editors.has(item.id) && !record.sending.has(item.id))
        if (!record || record.paused || !head) return
        if (!(await send(topicId, head.id))) return
      }
    },
    snapshot(topicId: string) {
      return MockUseCacheUtils.getSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))
    },
    async handle(route: string, input: any): Promise<{ handled: boolean; result?: unknown }> {
      if (!route.startsWith('ai.followups.')) return { handled: false }
      const topicId = input.topicId as string
      switch (route) {
        case 'ai.followups.enqueue': {
          const existingRecord = records.get(topicId)
          if (input.consumeEditId && !existingRecord?.editors.has(input.consumeEditId))
            throw new Error('edit is not held')
          const record = existingRecord ?? recordFor(topicId)
          const item: QueueItem = { id: `followup-${nextId++}`, draft: input.draft, payload: input.payload }
          record.items.push(item)
          if (input.consumeEditId) {
            record.items = record.items.filter((candidate) => candidate.id !== input.consumeEditId)
            record.editors.delete(input.consumeEditId)
          }
          publish(topicId)
          return { handled: true, result: { ...item } }
        }
        case 'ai.followups.remove': {
          const record = records.get(topicId)
          const before = record?.items.length ?? 0
          if (!record) return { handled: true, result: false }
          record.items = record.items.filter((candidate) => candidate.id !== input.id)
          record.editors.delete(input.id)
          publish(topicId)
          return { handled: true, result: record.items.length !== before }
        }
        case 'ai.followups.reorder': {
          const record = records.get(topicId)
          if (!record) return { handled: true, result: false }
          const current = record.items.map((item) => item.id)
          const valid =
            input.before.length === current.length &&
            input.before.every((id: string, index: number) => id === current[index]) &&
            input.after.length === input.before.length &&
            new Set(input.after).size === input.after.length &&
            input.after.every((id: string) => current.includes(id))
          if (!valid) return { handled: true, result: false }
          const byId = new Map(record.items.map((item) => [item.id, item]))
          record.items = input.after.map((id: string) => byId.get(id)!)
          publish(topicId)
          return { handled: true, result: true }
        }
        case 'ai.followups.set_paused': {
          const record = records.get(topicId)
          if (!record) return { handled: true, result: false }
          record.paused = input.paused
          publish(topicId)
          return { handled: true, result: true }
        }
        case 'ai.followups.send':
          return { handled: true, result: await send(topicId, input.id) }
        case 'ai.followups.begin_edit': {
          const record = records.get(topicId)
          const item = record?.items.find((candidate) => candidate.id === input.id)
          if (!record || !item || record.sending.has(input.id) || record.editors.has(input.id)) {
            return { handled: true, result: null }
          }
          const outgoing = input.outgoing
          if (outgoing) {
            if (!record.editors.has(outgoing.id)) return { handled: true, result: null }
            const index = record.items.findIndex((candidate) => candidate.id === outgoing.id)
            if (index === -1) return { handled: true, result: null }
            record.items[index] = { id: outgoing.id, draft: outgoing.draft, payload: outgoing.payload }
            record.editors.delete(outgoing.id)
          }
          record.editors.add(input.id)
          publish(topicId)
          return { handled: true, result: { ...item } }
        }
        case 'ai.followups.release_edit': {
          const record = records.get(topicId)
          if (!record?.editors.has(input.id)) return { handled: true, result: false }
          if (input.consume) record.items = record.items.filter((candidate) => candidate.id !== input.id)
          record.editors.delete(input.id)
          publish(topicId)
          return { handled: true, result: true }
        }
        default:
          return { handled: false }
      }
    }
  }
}

export type FollowupQueueHarness = ReturnType<typeof createFollowupQueueHarness>
