import { useCallback, useEffect, useMemo, useRef } from 'react'

import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { notifyProviderDisabledError } from '@renderer/services/providerDisabledToast'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { readComposerFileTokenSourceIdFromTokenId } from '@renderer/utils/message/composerFileTokenSource'
import {
  COMPOSER_FOLLOWUPS_CACHE_KEY,
  type ComposerFollowupDraft,
  type ComposerFollowupQueueItem
} from '@shared/ai/composerFollowups'
import type { ComposerQueuedAttachment, ComposerQueuedMessagePayload } from '@shared/ai/transport'

import type { ComposerSerializedDraft } from './tokens'

export interface FollowupQueueItem {
  id: string
  editing?: true
  sending?: true
  /** Serialized draft (text + tokens) — drives the dock preview and edit-restore. */
  draft: ComposerSerializedDraft
  /** Send-ready payload (text + parts + files/models) captured at enqueue time. */
  payload: ComposerQueuedMessagePayload
}

interface UseFollowupQueueParams {
  /** Conversation/dispatch topic owned by the main-process queue. */
  scopeKey: string
  /** Stream-status topic; agent recovery can stream on a context topic distinct from the session topic. */
  statusTopicId?: string
  /** Composer-owned active scope check for async completions that outlive a topic switch. */
  isScopeActive?: (scopeKey: string) => boolean
}

export interface FollowupEditLease {
  scopeKey: string
  id: string
}

export interface FollowupEditOptions {
  /** The composer holds a message edit rather than a queued draft, so nothing is swapped back. */
  editingMessage: boolean
  getDraft: () => ComposerSerializedDraft
  buildPayload: (draft: ComposerSerializedDraft) => ComposerQueuedMessagePayload | null
  hasFiles: boolean
  restore: (item: FollowupQueueItem) => void
}

export interface FollowupQueueController {
  items: FollowupQueueItem[]
  enqueue: (
    draft: ComposerSerializedDraft,
    payload: ComposerQueuedMessagePayload,
    options?: { retainedEdit?: FollowupEditLease | null }
  ) => Promise<ComposerFollowupQueueItem | null>
  sendId: (id: string) => Promise<boolean>
  removeId: (id: string) => void
  reorder: (nextItems: FollowupQueueItem[]) => void
  /** Moves a queued item into the composer, returning any draft already taken to its queue slot. */
  editItem(id: string, options: FollowupEditOptions): Promise<void>
  releaseEdit(): void
  consumeEdit(): void
  retainEdit(): FollowupEditLease | null
  getActiveEditLease(): FollowupEditLease | null
  settleRetainedEdit(lease: FollowupEditLease, resolution: 'restore' | 'release' | 'consume'): void
  paused: boolean
  setPaused: (paused: boolean) => void
}

function bytesToBlob(data: unknown): Blob | undefined {
  if (data instanceof Uint8Array) return new Blob([new Uint8Array(data).buffer])
  if (data instanceof ArrayBuffer) return new Blob([data])
  if (Array.isArray(data)) return new Blob([Uint8Array.from(data).buffer])
  return undefined
}

function materializeItem(item: {
  id: string
  draft: ComposerFollowupDraft
  payload: ComposerQueuedMessagePayload
  sending?: true
}): FollowupQueueItem {
  const attachments = (item.payload.attachments ?? []).map((attachment) => ({
    ...attachment,
    blob: bytesToBlob(attachment.data)
  })) as ComposerAttachment[]
  const bySourceId = new Map(attachments.map((attachment) => [attachment.fileTokenSourceId, attachment]))
  const tokens = item.draft.tokens.map((token) => {
    if (token.kind !== 'file') return token
    const payloadRecord =
      typeof token.payload === 'object' && token.payload !== null
        ? (token.payload as { fileTokenSourceId?: unknown })
        : undefined
    const sourceId = payloadRecord?.fileTokenSourceId ?? readComposerFileTokenSourceIdFromTokenId(token.id)
    const attachment = typeof sourceId === 'string' ? bySourceId.get(sourceId) : undefined
    return attachment ? { ...token, payload: attachment } : token
  })
  return {
    ...item,
    draft: { text: item.draft.text, tokens: tokens as ComposerSerializedDraft['tokens'] },
    payload: { ...item.payload, attachments }
  }
}

async function serializeAttachments(
  payload: ComposerQueuedMessagePayload
): Promise<ComposerQueuedAttachment[] | undefined> {
  const attachments = (payload.attachments ?? []) as ComposerAttachment[]
  if (!attachments.length) return undefined
  return Promise.all(
    attachments.map(async (attachment) => {
      const { blob, ...serializable } = attachment
      return {
        ...serializable,
        ...(attachment.blob ? { data: new Uint8Array(await attachment.blob.arrayBuffer()) } : {})
      }
    })
  )
}

async function serializeForMain(
  draft: ComposerSerializedDraft,
  payload: ComposerQueuedMessagePayload
): Promise<{ draft: ComposerFollowupDraft; payload: ComposerQueuedMessagePayload }> {
  const attachments = await serializeAttachments(payload)
  const tokens = draft.tokens.map((token) => {
    if (token.kind !== 'file' || typeof token.payload !== 'object' || token.payload === null) return token
    const sourceId = readComposerFileTokenSourceIdFromTokenId(token.id)
    const attachment = attachments?.find((candidate) => candidate.fileTokenSourceId === sourceId)
    if (!attachment) return token
    const { data, prePublishedPart, ...displayAttachment } = attachment
    return { ...token, payload: displayAttachment }
  })
  return {
    draft: { text: draft.text, tokens },
    payload: { ...payload, attachments }
  }
}

/**
 * Renderer facade over the main-process per-conversation FIFO. Main owns ordering, pause state,
 * concurrent edits, and delivery after `done`; this hook only serializes blob-backed drafts for IPC
 * and materializes them again for composer restore.
 */
export function useFollowupQueue({
  scopeKey,
  statusTopicId,
  isScopeActive
}: UseFollowupQueueParams): FollowupQueueController {
  const snapshot = useSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY(scopeKey))
  const scopeKeyRef = useRef(scopeKey)
  scopeKeyRef.current = scopeKey
  const latestSnapshotRef = useRef(snapshot)
  latestSnapshotRef.current = snapshot
  const mountedRef = useRef(true)
  const editingRef = useRef<{ scopeKey: string; item: FollowupQueueItem } | null>(null)
  const retainedEditsRef = useRef<Map<string, { scopeKey: string; item: FollowupQueueItem }>>(new Map())
  const items = useMemo(() => (snapshot?.items ?? []).map(materializeItem), [snapshot?.items])

  const clearEditing = useCallback((releaseMain: boolean) => {
    const editing = editingRef.current
    editingRef.current = null
    if (releaseMain && editing) {
      void ipcApi
        .request('ai.followups.release_edit', { topicId: editing.scopeKey, id: editing.item.id })
        .catch(() => false)
    }
  }, [])

  const settleRetainedEdit = useCallback(
    (lease: FollowupEditLease, resolution: 'restore' | 'release' | 'consume') => {
      const retained = retainedEditsRef.current.get(lease.id)
      if (!retained || retained.scopeKey !== lease.scopeKey) return
      retainedEditsRef.current.delete(lease.id)
      if (resolution === 'restore') {
        const rowStillExists = latestSnapshotRef.current?.items.some((item) => item.id === retained.item.id)
        if (
          mountedRef.current &&
          scopeKeyRef.current === retained.scopeKey &&
          isScopeActive?.(retained.scopeKey) !== false &&
          !editingRef.current &&
          rowStillExists
        ) {
          editingRef.current = retained
          return
        }
      }
      void ipcApi
        .request('ai.followups.release_edit', {
          topicId: retained.scopeKey,
          id: retained.item.id,
          ...(resolution === 'consume' ? { consume: true } : {})
        })
        .catch(() => false)
    },
    [isScopeActive]
  )

  const enqueue = useCallback(
    async (
      draft: ComposerSerializedDraft,
      payload: ComposerQueuedMessagePayload,
      options?: { retainedEdit?: FollowupEditLease | null }
    ) => {
      const retainedEdit = options?.retainedEdit
      const retained = retainedEdit ? retainedEditsRef.current.get(retainedEdit.id) : undefined
      const matchingRetained = retained && retained.scopeKey === scopeKey ? retained : null
      const editing =
        matchingRetained ?? (!retainedEdit && editingRef.current?.scopeKey === scopeKey ? editingRef.current : null)
      try {
        const serialized = await serializeForMain(draft, payload)
        const item = await ipcApi.request('ai.followups.enqueue', {
          topicId: scopeKey,
          ...(statusTopicId && statusTopicId !== scopeKey ? { statusTopicId } : {}),
          ...serialized,
          ...(editing ? { consumeEditId: editing.item.id } : {})
        })
        if (matchingRetained) {
          retainedEditsRef.current.delete(matchingRetained.item.id)
        } else if (editing && editingRef.current === editing) {
          editingRef.current = null
        }
        return item
      } catch {
        return null
      }
    },
    [scopeKey, statusTopicId]
  )

  const removeId = useCallback(
    (id: string) => {
      void ipcApi.request('ai.followups.remove', { topicId: scopeKey, id }).catch(() => false)
    },
    [scopeKey]
  )

  const sendId = useCallback(
    (id: string) =>
      ipcApi.request('ai.followups.send', { topicId: scopeKey, id }).catch((error) => {
        notifyProviderDisabledError(error, (key) => i18n.t(key))
        return false
      }),
    [scopeKey]
  )

  const reorder = useCallback(
    (nextItems: FollowupQueueItem[]) => {
      void ipcApi
        .request('ai.followups.reorder', {
          topicId: scopeKey,
          before: items.map((item) => item.id),
          after: nextItems.map((item) => item.id)
        })
        .catch(() => false)
    },
    [items, scopeKey]
  )

  const setPaused = useCallback(
    (paused: boolean) => {
      void ipcApi.request('ai.followups.set_paused', { topicId: scopeKey, paused }).catch(() => false)
    },
    [scopeKey]
  )

  const releaseEdit = useCallback(() => clearEditing(true), [clearEditing])

  const retainEdit = useCallback(() => {
    const editing = editingRef.current?.scopeKey === scopeKey ? editingRef.current : null
    if (!editing) return null
    editingRef.current = null
    retainedEditsRef.current.set(editing.item.id, editing)
    return { scopeKey: editing.scopeKey, id: editing.item.id }
  }, [scopeKey])

  const consumeEdit = useCallback(() => {
    const editing = editingRef.current
    if (!editing || editing.scopeKey !== scopeKey) return
    editingRef.current = null
    void ipcApi
      .request('ai.followups.release_edit', { topicId: editing.scopeKey, id: editing.item.id, consume: true })
      .catch(() => false)
  }, [scopeKey])

  const getActiveEditLease = useCallback(() => {
    const editing = editingRef.current
    if (!editing || editing.scopeKey !== scopeKey) return null
    return { scopeKey: editing.scopeKey, id: editing.item.id }
  }, [scopeKey])

  useEffect(() => {
    const editing = editingRef.current
    if (!editing || editing.scopeKey !== scopeKey) return
    if (snapshot?.items.some((item) => item.id === editing.item.id)) return
    editingRef.current = null
  }, [scopeKey, snapshot?.items])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    return () => {
      const editing = editingRef.current
      if (editing?.scopeKey !== scopeKey) return
      editingRef.current = null
      void ipcApi
        .request('ai.followups.release_edit', { topicId: editing.scopeKey, id: editing.item.id })
        .catch(() => false)
    }
  }, [scopeKey])

  const editItem = useCallback<FollowupQueueController['editItem']>(
    async (id, { editingMessage, getDraft, buildPayload, hasFiles, restore }) => {
      if (editingMessage) {
        clearEditing(true)
        const item = items.find((entry) => entry.id === id)
        if (!item) return
        restore(item)
        removeId(id)
        return
      }

      const currentEdit = editingRef.current?.scopeKey === scopeKey ? editingRef.current : null
      let outgoing: { id: string; draft: ComposerFollowupDraft; payload: ComposerQueuedMessagePayload } | undefined
      if (currentEdit) {
        const draft = getDraft()
        const payload = buildPayload(draft)
        if (payload) {
          const serialized = await serializeForMain(draft, {
            ...payload,
            chatTarget: currentEdit.item.payload.chatTarget
          })
          outgoing = { id: currentEdit.item.id, ...serialized }
        } else if (!draft.text.trim() && !hasFiles) {
          const serialized = await serializeForMain(currentEdit.item.draft, currentEdit.item.payload)
          outgoing = { id: currentEdit.item.id, ...serialized }
        } else {
          return
        }
      }

      const taken = await ipcApi
        .request('ai.followups.begin_edit', { topicId: scopeKey, id, ...(outgoing ? { outgoing } : {}) })
        .catch(() => null)
      if (!taken) return
      if (!mountedRef.current || scopeKeyRef.current !== scopeKey || isScopeActive?.(scopeKey) === false) {
        void ipcApi.request('ai.followups.release_edit', { topicId: scopeKey, id: taken.id }).catch(() => false)
        return
      }
      const materialized = materializeItem(taken)
      editingRef.current = { scopeKey, item: materialized }
      restore(materialized)
    },
    [clearEditing, isScopeActive, items, removeId, scopeKey]
  )

  return {
    items,
    enqueue,
    sendId,
    removeId,
    reorder,
    editItem,
    releaseEdit,
    consumeEdit,
    retainEdit,
    getActiveEditLease,
    settleRetainedEdit,
    paused: snapshot?.paused === true,
    setPaused
  }
}
