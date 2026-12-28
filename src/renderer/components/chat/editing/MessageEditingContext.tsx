import type { ReactNode } from 'react'
import { createContext, use, useCallback, useMemo, useRef, useState } from 'react'

import type { CherryMessagePart } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'

import type { MessageListItem } from '../messages/types'

export interface EditingMessageSnapshot {
  message: MessageListItem
  parts: CherryMessagePart[]
  lockedMentionedModels?: Model[]
  editingSessionId: number
}

interface MessageEditingContextType {
  editingMessageId: string | null
  editingMessage: EditingMessageSnapshot | null
  startEditing: (
    message: MessageListItem,
    parts: CherryMessagePart[],
    options?: { lockedMentionedModels?: Model[] }
  ) => void
  cancelEditing: () => void
  stopEditing: () => void
  stopEditingSession: (editingSessionId: number) => void
  savingEditingSessionId: number | null
  beginSaving: (sessionId: number) => boolean
  endSaving: (sessionId: number) => void
}

const MessageEditingContext = createContext<MessageEditingContextType | null>(null)

const IDLE_MESSAGE_EDITING_CONTEXT: MessageEditingContextType = {
  editingMessageId: null,
  editingMessage: null,
  startEditing: () => {},
  cancelEditing: () => {},
  stopEditing: () => {},
  stopEditingSession: () => {},
  savingEditingSessionId: null,
  beginSaving: () => false,
  endSaving: () => {}
}

export function MessageEditingProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string }) {
  const parent = use(MessageEditingContext)
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey)
  const [editingState, setEditingState] = useState<{
    scopeKey?: string
    snapshot: EditingMessageSnapshot
  } | null>(null)
  const editingSessionIdRef = useRef(0)
  const savingSessionRef = useRef<number | null>(null)
  const [savingEditingSessionId, setSavingEditingSessionId] = useState<number | null>(null)
  const scopeKeyRef = useRef(scopeKey)
  scopeKeyRef.current = scopeKey
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey)
    if (editingState !== null) {
      setEditingState(null)
    }
  }
  const editingMessage = editingState && editingState.scopeKey === scopeKey ? editingState.snapshot : null

  const startEditing = useCallback(
    (message: MessageListItem, parts: CherryMessagePart[], options?: { lockedMentionedModels?: Model[] }) => {
      editingSessionIdRef.current += 1
      setEditingState({
        scopeKey: scopeKeyRef.current,
        snapshot: {
          message,
          parts,
          lockedMentionedModels: options?.lockedMentionedModels,
          editingSessionId: editingSessionIdRef.current
        }
      })
    },
    []
  )

  const stopEditing = useCallback(() => {
    setEditingState(null)
  }, [])

  const stopEditingSession = useCallback((editingSessionId: number) => {
    setEditingState((current) => (current?.snapshot.editingSessionId === editingSessionId ? null : current))
  }, [])

  // The provider outlives keyed composers, including their synchronous double-submit guard.
  const beginSaving = useCallback((sessionId: number) => {
    if (savingSessionRef.current === sessionId) return false
    savingSessionRef.current = sessionId
    setSavingEditingSessionId(sessionId)
    return true
  }, [])

  const endSaving = useCallback((sessionId: number) => {
    if (savingSessionRef.current !== sessionId) return
    savingSessionRef.current = null
    setSavingEditingSessionId(null)
  }, [])

  const value = useMemo<MessageEditingContextType>(
    () => ({
      editingMessageId: editingMessage?.message.id ?? null,
      editingMessage,
      startEditing,
      cancelEditing: stopEditing,
      stopEditing,
      stopEditingSession,
      savingEditingSessionId,
      beginSaving,
      endSaving
    }),
    [editingMessage, startEditing, stopEditing, stopEditingSession, savingEditingSessionId, beginSaving, endSaving]
  )

  if (parent) return <>{children}</>

  return <MessageEditingContext value={value}>{children}</MessageEditingContext>
}

export function MessageEditingSlotBoundary({ active, children }: { active: boolean; children: ReactNode }) {
  const parent = use(MessageEditingContext)
  return (
    <MessageEditingContext value={active ? (parent ?? IDLE_MESSAGE_EDITING_CONTEXT) : IDLE_MESSAGE_EDITING_CONTEXT}>
      {children}
    </MessageEditingContext>
  )
}

export function useMessageEditing() {
  const context = use(MessageEditingContext)
  if (!context) {
    throw new Error('useMessageEditing must be used within a MessageEditingProvider')
  }
  return context
}
