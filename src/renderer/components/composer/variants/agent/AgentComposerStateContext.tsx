import { isEqual } from 'es-toolkit/compat'
import { createContext, type ReactNode, use, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

import type { QueuedSessionDeliveryItem } from '@renderer/components/composer/queuedSessionDeliveries'
import type { AgentConversationWorkspace } from '@renderer/components/composer/variants/agent/AgentConversationControls'
import type { AgentEntity } from '@shared/data/types/agent'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'

export type AgentComposerSessionSnapshot = {
  workspace?: AgentConversationWorkspace | null
  environment?: { path: string } | null
  workspaceId?: string | null
}

export interface AgentComposerState {
  sessionId?: string
  session: AgentComposerSessionSnapshot | undefined
  activeAgent: AgentEntity | undefined
  activeModel: Model | undefined
  workspaceWarning: string | null
  suggestSubscriptionModel: boolean
  providerQuotaExhausted: boolean
  queuedSessionDeliveries: readonly QueuedSessionDeliveryItem[]
  promptSuggestionMessages: readonly CherryUIMessage[] | undefined
}

export interface AgentComposerStateStore {
  getSnapshot: () => AgentComposerState
  subscribe: (listener: () => void) => () => void
  publish: (next: AgentComposerState) => void
}

const EMPTY_DELIVERIES: readonly QueuedSessionDeliveryItem[] = []

function isSameAgentComposerState(a: AgentComposerState, b: AgentComposerState): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.session === b.session &&
    a.activeAgent === b.activeAgent &&
    a.activeModel === b.activeModel &&
    a.workspaceWarning === b.workspaceWarning &&
    a.suggestSubscriptionModel === b.suggestSubscriptionModel &&
    a.providerQuotaExhausted === b.providerQuotaExhausted &&
    a.queuedSessionDeliveries === b.queuedSessionDeliveries &&
    a.promptSuggestionMessages === b.promptSuggestionMessages
  )
}

function createAgentComposerStateStore(initial: AgentComposerState): AgentComposerStateStore {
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
      if (isSameAgentComposerState(current, next)) return
      current = next
      listeners.forEach((listener) => listener())
    }
  }
}

const AgentComposerStateStoreContext = createContext<AgentComposerStateStore | null>(null)
const NOOP_SUBSCRIBE = () => () => {}

/**
 * Provides session-derived Agent composer state through a reference-stable external store
 * so volatile notices, deliveries, prompt suggestions, and entity refreshes bypass
 * AgentComposerSlot and re-render only the subscribing leaves.
 */
export function AgentComposerStateProvider({ value, children }: { value: AgentComposerState; children: ReactNode }) {
  const [store] = useState(() => createAgentComposerStateStore(value))

  useLayoutEffect(() => {
    store.publish(value)
  }, [store, value])

  return <AgentComposerStateStoreContext value={store}>{children}</AgentComposerStateStoreContext>
}

export function useAgentComposerStateSelector<T>(
  selector: (state: AgentComposerState | null) => T,
  equalityFn: (a: T, b: T) => boolean = isEqual
): T {
  const store = use(AgentComposerStateStoreContext)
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

export const EMPTY_AGENT_COMPOSER_DELIVERIES = EMPTY_DELIVERIES
