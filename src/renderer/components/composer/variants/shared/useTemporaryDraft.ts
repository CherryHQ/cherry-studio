import { type SetStateAction, useCallback, useRef, useState } from 'react'

import type { ComposerSerializedDraft } from '../../tokens'
import type { FollowupQueueItem } from '../../useFollowupQueue'

interface QueuedEdit {
  itemId: string
  status: 'editing' | 'submitting' | 'continued'
}

export function useTemporaryDraft(initial: ComposerSerializedDraft | null = null) {
  const [temporaryDraft, setDraft] = useState(initial)
  const revision = useRef(0)
  const setTemporaryDraft = useCallback((next: SetStateAction<ComposerSerializedDraft | null>) => {
    revision.current++
    setDraft(next)
  }, [])

  const [queuedEdit, setEdit] = useState<QueuedEdit | null>(null)
  const queuedEditRef = useRef<QueuedEdit | null>(null)
  const setQueuedEdit = useCallback((edit: QueuedEdit | null) => {
    queuedEditRef.current = edit
    setEdit(edit)
  }, [])

  const empty = !temporaryDraft?.text && !temporaryDraft?.tokens.length
  const shouldReleaseQueuedEdit = useCallback(
    (items: FollowupQueueItem[]) => {
      if (queuedEdit?.status === 'continued') return empty
      return queuedEdit?.status === 'editing' && !items.some((item) => item.id === queuedEdit.itemId && item.editing)
    },
    [empty, queuedEdit]
  )

  const beginTemporarySubmission = useCallback(() => {
    const edit = queuedEditRef.current
    if (edit?.status === 'submitting') return
    const submitted = revision.current
    const pending: QueuedEdit | null = edit && { itemId: edit.itemId, status: 'submitting' }
    if (pending) setQueuedEdit(pending)

    return (accepted: boolean) => {
      if (queuedEditRef.current !== pending) return false
      if (accepted && revision.current === submitted) return true
      // A consumed row no longer has a lease. Keep newer input editable until its own submission.
      if (edit) setQueuedEdit(accepted ? { itemId: edit.itemId, status: 'continued' } : edit)
      return false
    }
  }, [setQueuedEdit])

  return {
    temporaryDraft,
    setTemporaryDraft,
    queuedEdit,
    queuedEditRef,
    setQueuedEdit,
    shouldReleaseQueuedEdit,
    beginTemporarySubmission
  }
}
