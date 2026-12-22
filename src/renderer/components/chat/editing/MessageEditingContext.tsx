import type { ReactNode } from 'react'
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  type ChatMessageEditDraftCache,
  clearChatMessageEditDraft,
  readChatMessageEditDraft,
  subscribeChatMessageEditDraft
} from '@renderer/services/chatMessageEditCache'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'

import type { MessageListItem } from '../messages/types'

export type EditingMessageTarget = Pick<MessageListItem, 'id' | 'topicId' | 'role'>

export interface EditingMessageSnapshot {
  message: EditingMessageTarget
  parts: CherryMessagePart[]
  lockedMentionedModels?: Model[]
  editingSessionId: number
  /** Cached draft payload when resuming an active edit session across switches or remounts. */
  restoredDraft?: ChatMessageEditDraftCache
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
}

const MessageEditingContext = createContext<MessageEditingContextType | null>(null)

const IDLE_MESSAGE_EDITING_CONTEXT: MessageEditingContextType = {
  editingMessageId: null,
  editingMessage: null,
  startEditing: () => {},
  cancelEditing: () => {},
  stopEditing: () => {}
}

function createRestoredSnapshot(cached: ChatMessageEditDraftCache, editingSessionId: number): EditingMessageSnapshot {
  return {
    message: cached.message,
    parts: cached.parts,
    lockedMentionedModels: cached.lockedMentionedModels,
    editingSessionId,
    restoredDraft: cached
  }
}

export function MessageEditingProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string }) {
  const parent = use(MessageEditingContext)
  const editingSessionIdRef = useRef(0)
  const scopeKeyRef = useRef(scopeKey)
  scopeKeyRef.current = scopeKey
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey)
  const [editingState, setEditingState] = useState<{
    scopeKey?: string
    snapshot: EditingMessageSnapshot
  } | null>(() => {
    if (!scopeKey) return null
    const cached = readChatMessageEditDraft(scopeKey)
    if (!cached || cached.message.topicId !== scopeKey) return null
    editingSessionIdRef.current += 1
    return {
      scopeKey,
      snapshot: createRestoredSnapshot(cached, editingSessionIdRef.current)
    }
  })
  const editingStateRef = useRef(editingState)
  editingStateRef.current = editingState

  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey)
    const cached = scopeKey ? readChatMessageEditDraft(scopeKey) : null
    if (cached && cached.message.topicId === scopeKey) {
      editingSessionIdRef.current += 1
      setEditingState({
        scopeKey,
        snapshot: createRestoredSnapshot(cached, editingSessionIdRef.current)
      })
    } else if (editingState !== null) {
      setEditingState(null)
    }
  }

  useEffect(() => {
    if (parent || !scopeKey) return
    return subscribeChatMessageEditDraft(scopeKey, () => {
      if (readChatMessageEditDraft(scopeKey) !== null) return
      setEditingState((current) => (current?.scopeKey === scopeKey ? null : current))
    })
  }, [parent, scopeKey])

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

  const cancelEditing = useCallback(() => {
    const activeTopicId = editingStateRef.current?.snapshot.message.topicId ?? scopeKeyRef.current
    if (activeTopicId) clearChatMessageEditDraft(activeTopicId)
    setEditingState(null)
  }, [])

  const value = useMemo<MessageEditingContextType>(
    () => ({
      editingMessageId: editingMessage?.message.id ?? null,
      editingMessage,
      startEditing,
      cancelEditing,
      stopEditing
    }),
    [cancelEditing, editingMessage, startEditing, stopEditing]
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
