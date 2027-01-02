import { isEqual } from 'es-toolkit/compat'
import { createContext, type ReactNode, use, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

import type { useAssistant } from '@renderer/hooks/useAssistant'
import type { ComposerChatTarget } from '@shared/ai/transport'
import type { UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

export interface ChatContextUsageSource {
  contextTokens: number | 'pending'
  modelId: UniqueModelId
}

export type ChatComposerResolvedContext = Pick<
  ReturnType<typeof useAssistant>,
  | 'assistant'
  | 'isLoading'
  | 'model'
  | 'isModelPending'
  | 'isModelMissing'
  | 'setModel'
  | 'previewModelSwitch'
  | 'updateAssistantSettings'
>

export interface ChatComposerState {
  contextUsage: ChatContextUsageSource | null
  lastUsedModelId: UniqueModelId | null
  lastUsedModelPending: boolean
  providerQuotaExhausted: boolean
  suggestSubscriptionModel: boolean
  chatTarget: ComposerChatTarget | undefined
  assistantContext: ChatComposerResolvedContext | undefined
  providers: Provider[] | undefined
}

export interface ChatComposerStateStore {
  getSnapshot: () => ChatComposerState
  subscribe: (listener: () => void) => () => void
  publish: (next: ChatComposerState) => void
}

function isSameContextUsage(a: ChatContextUsageSource | null, b: ChatContextUsageSource | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.contextTokens === b.contextTokens && a.modelId === b.modelId
}

function isSameChatTarget(a: ComposerChatTarget | undefined, b: ComposerChatTarget | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.parentAnchorId === b.parentAnchorId && a.mode === b.mode
}

function isSameChatComposerState(a: ChatComposerState, b: ChatComposerState): boolean {
  return (
    isSameContextUsage(a.contextUsage, b.contextUsage) &&
    a.lastUsedModelId === b.lastUsedModelId &&
    a.lastUsedModelPending === b.lastUsedModelPending &&
    a.providerQuotaExhausted === b.providerQuotaExhausted &&
    a.suggestSubscriptionModel === b.suggestSubscriptionModel &&
    isSameChatTarget(a.chatTarget, b.chatTarget) &&
    a.assistantContext === b.assistantContext &&
    a.providers === b.providers
  )
}

function createChatComposerStateStore(initial: ChatComposerState): ChatComposerStateStore {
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
      if (isSameChatComposerState(current, next)) return
      current = next
      listeners.forEach((listener) => listener())
    }
  }
}

const ChatComposerStateStoreContext = createContext<ChatComposerStateStore | null>(null)
const NOOP_SUBSCRIBE = () => () => {}

/**
 * Provides conversation-derived Chat composer state through a reference-stable external store
 * so volatile readings, error banners, and per-turn targets bypass ChatComposerSlot and
 * re-render only the subscribing leaf islands.
 */
export function ChatComposerStateProvider({
  topicId,
  value,
  children
}: {
  topicId: string
  value: ChatComposerState
  children: ReactNode
}) {
  const [scopedStore, setScopedStore] = useState(() => ({ topicId, store: createChatComposerStateStore(value) }))
  // A reused composer must read the new topic before its selector initialization effect runs.
  if (scopedStore.topicId !== topicId) {
    setScopedStore({ topicId, store: createChatComposerStateStore(value) })
  }
  const { store } = scopedStore

  useLayoutEffect(() => {
    store.publish(value)
  }, [store, value])

  return <ChatComposerStateStoreContext value={store}>{children}</ChatComposerStateStoreContext>
}

export function useChatComposerStateStore(): ChatComposerStateStore | null {
  return use(ChatComposerStateStoreContext)
}

export function useChatComposerStateSelector<T>(
  selector: (state: ChatComposerState | null) => T,
  equalityFn: (a: T, b: T) => boolean = isEqual
): T {
  const store = use(ChatComposerStateStoreContext)
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalityFnRef = useRef(equalityFn)
  equalityFnRef.current = equalityFn
  const cachedRef = useRef<{ initialized: boolean; value: T }>({ initialized: false, value: undefined as T })

  const getSelectedSnapshot = () => {
    const next = selectorRef.current(store ? store.getSnapshot() : null)
    if (cachedRef.current.initialized && equalityFnRef.current(cachedRef.current.value, next)) {
      return cachedRef.current.value
    }
    cachedRef.current = { initialized: true, value: next }
    return next
  }

  return useSyncExternalStore(store ? store.subscribe : NOOP_SUBSCRIBE, getSelectedSnapshot, getSelectedSnapshot)
}

export function useChatContextUsage(override?: ChatContextUsageSource | null): ChatContextUsageSource | null {
  const subscribed = useChatComposerStateSelector((state) => state?.contextUsage ?? null, isSameContextUsage)
  return override !== undefined ? override : subscribed
}
