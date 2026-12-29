import type { ReactNode } from 'react'
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useLatest } from '@renderer/hooks/useLatest'
import {
  type EditingMessageSnapshot as ServiceEditingMessageSnapshot,
  messageEditingSessionService,
  type StoredMessageEditDraft,
  type StoredMessageEditSession as ServiceStoredMessageEditSession
} from '@renderer/services/MessageEditingSessionService'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'

import type { MessageListItem } from '../messages/types'

export type EditingMessageSnapshot = ServiceEditingMessageSnapshot<MessageListItem>
export type StoredMessageEditSession = ServiceStoredMessageEditSession<MessageListItem>
export type { StoredMessageEditDraft }

interface MessageEditingContextType {
  editingMessageId: string | null
  editingMessage: EditingMessageSnapshot | null
  editingDraftRevision: number
  isSavingEditing: boolean
  startEditing: (
    message: MessageListItem,
    parts: CherryMessagePart[],
    options?: { lockedMentionedModels?: Model[] }
  ) => void
  cancelEditing: () => void
  stopEditing: () => void
  syncTopic: (topicId: string | undefined) => void
}

interface ProviderEditingState {
  scopeKey?: string
  snapshot: EditingMessageSnapshot
  isSaving: boolean
  draftRevision: number
}

const MessageEditingContext = createContext<MessageEditingContextType | null>(null)

const IDLE_MESSAGE_EDITING_CONTEXT: MessageEditingContextType = {
  editingMessageId: null,
  editingMessage: null,
  editingDraftRevision: 0,
  isSavingEditing: false,
  startEditing: () => {},
  cancelEditing: () => {},
  stopEditing: () => {},
  syncTopic: () => {}
}

function readProviderState(scopeKey: string | undefined): ProviderEditingState | null {
  if (!scopeKey) return null
  const stored = messageEditingSessionService.getSession<MessageListItem>(scopeKey)
  return stored
    ? { scopeKey, snapshot: stored.snapshot, isSaving: stored.isSaving, draftRevision: stored.draftRevision }
    : null
}

export function MessageEditingProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string }) {
  const parent = use(MessageEditingContext)
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey)
  const [editingState, setEditingState] = useState<ProviderEditingState | null>(() => readProviderState(scopeKey))
  const activeScopeKeyRef = useRef<string | undefined>(scopeKey)

  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey)
    activeScopeKeyRef.current = scopeKey
    setEditingState(readProviderState(scopeKey))
  }

  const effectiveScopeKey = scopeKey ?? activeScopeKeyRef.current
  const activeState =
    editingState && (effectiveScopeKey === undefined || editingState.scopeKey === effectiveScopeKey)
      ? editingState
      : null
  const editingMessage = activeState?.snapshot ?? null
  const editingDraftRevision = activeState?.draftRevision ?? 0
  const isSavingEditing = activeState?.isSaving ?? false
  const editingMessageRef = useLatest(editingMessage)

  const syncTopic = useCallback((nextTopicId: string | undefined) => {
    activeScopeKeyRef.current = nextTopicId
    const nextState = readProviderState(nextTopicId)
    setEditingState((current) => {
      if (current === nextState) return current
      if (
        current &&
        nextState &&
        current.scopeKey === nextState.scopeKey &&
        current.snapshot.editingSessionId === nextState.snapshot.editingSessionId &&
        current.isSaving === nextState.isSaving &&
        current.draftRevision === nextState.draftRevision
      ) {
        return current
      }
      return nextState
    })
  }, [])

  useEffect(() => {
    if (parent) return
    const syncFromService = () => {
      const currentScopeKey = activeScopeKeyRef.current
      if (!currentScopeKey) return
      const nextState = readProviderState(currentScopeKey)
      setEditingState((current) => {
        if (current === nextState) return current
        if (
          current &&
          nextState &&
          current.scopeKey === nextState.scopeKey &&
          current.snapshot.editingSessionId === nextState.snapshot.editingSessionId &&
          current.isSaving === nextState.isSaving &&
          current.draftRevision === nextState.draftRevision
        ) {
          return current
        }
        return nextState
      })
    }
    syncFromService()
    return messageEditingSessionService.subscribe(syncFromService)
  }, [parent])

  const startEditing = useCallback(
    (message: MessageListItem, parts: CherryMessagePart[], options?: { lockedMentionedModels?: Model[] }) => {
      const targetScopeKey = message.topicId || activeScopeKeyRef.current
      if (targetScopeKey) activeScopeKeyRef.current = targetScopeKey
      const snapshot = messageEditingSessionService.startSession(message, parts, options)
      setEditingState({
        scopeKey: targetScopeKey,
        snapshot,
        isSaving: false,
        draftRevision: 0
      })
    },
    []
  )

  const stopEditing = useCallback(() => {
    const current = editingMessageRef.current
    if (current?.message.topicId) {
      messageEditingSessionService.clearSession(current.message.topicId, current.editingSessionId)
    }
    setEditingState(null)
  }, [editingMessageRef])

  const value = useMemo<MessageEditingContextType>(
    () => ({
      editingMessageId: editingMessage?.message.id ?? null,
      editingMessage,
      editingDraftRevision,
      isSavingEditing,
      startEditing,
      cancelEditing: stopEditing,
      stopEditing,
      syncTopic
    }),
    [editingDraftRevision, editingMessage, isSavingEditing, startEditing, stopEditing, syncTopic]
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
