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
  beginSaving: (edit: EditingMessageSnapshot) => boolean
  endSaving: (edit: EditingMessageSnapshot) => boolean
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
  endSaving: () => false
}

export function MessageEditingProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string }) {
  const parent = use(MessageEditingContext)
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey)
  const [editingState, setEditingState] = useState<{
    scopeKey?: string
    snapshot: EditingMessageSnapshot
  } | null>(null)
  const editingSessionIdRef = useRef(0)
  const savingSessionsRef = useRef(new Map<string, number>())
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
      // A previous save can finish after this edit has already cached a new draft.
      savingSessionsRef.current.delete(message.id)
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
  const beginSaving = useCallback(({ message, editingSessionId }: EditingMessageSnapshot) => {
    if (savingSessionsRef.current.get(message.id) === editingSessionId) return false
    savingSessionsRef.current.set(message.id, editingSessionId)
    setSavingEditingSessionId(editingSessionId)
    return true
  }, [])

  const endSaving = useCallback(({ message, editingSessionId }: EditingMessageSnapshot) => {
    setSavingEditingSessionId((current) => (current === editingSessionId ? null : current))
    if (savingSessionsRef.current.get(message.id) !== editingSessionId) return false
    return savingSessionsRef.current.delete(message.id)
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
