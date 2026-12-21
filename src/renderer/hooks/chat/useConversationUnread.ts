import { useCallback, useSyncExternalStore, useEffect, useRef, useState } from 'react'

import { cacheService } from '@data/CacheService'

const keys = { topic: 'ui.chat.unread_topic_ids', session: 'ui.agent.unread_session_ids' } as const
type ConversationKind = keyof typeof keys

export function useIsConversationUnread(kind: ConversationKind, id: string) {
  const key = keys[kind]
  const subscribe = useCallback((notify: () => void) => cacheService.subscribe(key, notify), [key])
  return useSyncExternalStore(subscribe, () => {
    const ids = cacheService.getPersist(key)
    return Array.isArray(ids) && ids.includes(id)
  })
}

export function markConversationUnread(kind: ConversationKind, id: string) {
  cacheService.setPersist(keys[kind], (prev) => {
    const ids = Array.isArray(prev) ? prev : []
    return ids.includes(id) ? ids : [...ids, id]
  })
}

export function clearConversationUnread(kind: ConversationKind, id: string) {
  cacheService.setPersist(keys[kind], (prev) => {
    const ids = Array.isArray(prev) ? prev : []
    return ids.includes(id) ? ids.filter((value) => value !== id) : ids
  })
}

export function clearConversationsUnread(kind: ConversationKind, removed: readonly string[]) {
  if (!removed.length) return
  const deleted = new Set(removed)
  cacheService.setPersist(keys[kind], (prev) => {
    const ids = Array.isArray(prev) ? prev : []
    return ids.some((id) => deleted.has(id)) ? ids.filter((id) => !deleted.has(id)) : ids
  })
}

// A restored tab can mount before its conversation has loaded. Capture the saved ID before navigation updates it.
export function useClearUnreadOnOpen(kind: ConversationKind, activeId: string | null | undefined) {
  const [initialId] = useState(
    () =>
      activeId ??
      cacheService.getPersist(kind === 'topic' ? 'ui.chat.last_used_topic_id' : 'ui.agent.last_used_session_id')
  )
  const previous = useRef(initialId)
  useEffect(() => {
    if (!activeId) return
    if (activeId !== previous.current) clearConversationUnread(kind, activeId)
    previous.current = activeId
  }, [kind, activeId])
}
