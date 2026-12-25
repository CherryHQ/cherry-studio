import { createContext, type ReactNode, use, useLayoutEffect, useState, useSyncExternalStore } from 'react'

import type { UniqueModelId } from '@shared/data/types/model'

export interface ChatContextUsageSource {
  contextTokens: number | 'pending'
  modelId: UniqueModelId
}

interface ChatContextUsageStore {
  getSnapshot: () => ChatContextUsageSource | null
  subscribe: (listener: () => void) => () => void
  publish: (next: ChatContextUsageSource | null) => void
}

function isSameContextUsage(a: ChatContextUsageSource | null, b: ChatContextUsageSource | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.contextTokens === b.contextTokens && a.modelId === b.modelId
}

function createChatContextUsageStore(initial: ChatContextUsageSource | null): ChatContextUsageStore {
  let current = initial
  const listeners = new Set<() => void>()

  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    publish: (next) => {
      if (isSameContextUsage(current, next)) return
      current = next
      listeners.forEach((listener) => listener())
    }
  }
}

const ChatContextUsageStoreContext = createContext<ChatContextUsageStore | null>(null)
const NOOP_SUBSCRIBE = () => () => {}
const NULL_SNAPSHOT = () => null

/**
 * Provides Chat context usage through a reference-stable external store so dynamic
 * step readings re-render only the leaf meter, never the composer shell or editor.
 */
export function ChatContextUsageProvider({
  value,
  children
}: {
  value: ChatContextUsageSource | null
  children: ReactNode
}) {
  const [store] = useState(() => createChatContextUsageStore(value))

  useLayoutEffect(() => {
    store.publish(value)
  }, [store, value])

  return <ChatContextUsageStoreContext value={store}>{children}</ChatContextUsageStoreContext>
}

export function useChatContextUsage(override?: ChatContextUsageSource | null): ChatContextUsageSource | null {
  const store = use(ChatContextUsageStoreContext)
  const subscribed = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : NULL_SNAPSHOT,
    store ? store.getSnapshot : NULL_SNAPSHOT
  )
  return override !== undefined ? override : subscribed
}
