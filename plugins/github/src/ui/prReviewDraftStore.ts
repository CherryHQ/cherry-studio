import { useCallback, useSyncExternalStore } from 'react'

import type { PrDiffSide } from '../server/rpcContract'

export interface PendingReviewComment {
  readonly id: string
  readonly path: string
  readonly line: number
  readonly side: PrDiffSide
  readonly startLine?: number
  readonly startSide?: PrDiffSide
  readonly commitOid: string
  readonly body: string
}

interface PrReviewDraft {
  readonly comments: readonly PendingReviewComment[]
  readonly summary: string
}

const EMPTY_DRAFT: PrReviewDraft = { comments: [], summary: '' }

type DraftMap = Record<string, PrReviewDraft>

let drafts: DraftMap = {}
const listeners = new Set<() => void>()

function notifyListeners(): void {
  for (const listener of listeners) listener()
}

function update(prKey: string, change: (draft: PrReviewDraft) => PrReviewDraft): void {
  const { [prKey]: previous = EMPTY_DRAFT, ...rest } = drafts
  const next = change(previous)
  if (next.comments.length === 0 && next.summary.trim().length === 0) {
    drafts = rest
  } else {
    drafts = { ...rest, [prKey]: next }
  }
  notifyListeners()
}

let nextId = 0

/** In-memory line comments and summary drafts bound to their originating head commit OID. */
export const reviewDraftStore = {
  get(prKey: string): PrReviewDraft {
    return drafts[prKey] ?? EMPTY_DRAFT
  },
  addComment(prKey: string, comment: Omit<PendingReviewComment, 'id'>): void {
    nextId += 1
    update(prKey, (d) => ({ ...d, comments: [...d.comments, { ...comment, id: `draft-${Date.now()}-${nextId}` }] }))
  },
  removeComment(prKey: string, id: string): void {
    update(prKey, (d) => ({ ...d, comments: d.comments.filter((c) => c.id !== id) }))
  },
  setSummary(prKey: string, summary: string): void {
    update(prKey, (d) => ({ ...d, summary }))
  },
  clearSubmitted(prKey: string, submitted: PrReviewDraft): void {
    const submittedIds = new Set(submitted.comments.map((comment) => comment.id))
    update(prKey, (draft) => ({
      summary: draft.summary === submitted.summary ? '' : draft.summary,
      comments: draft.comments.filter((comment) => !submittedIds.has(comment.id))
    }))
  },
  clear(prKey: string): void {
    update(prKey, () => EMPTY_DRAFT)
  },
  clearAll(): void {
    drafts = {}
    notifyListeners()
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
}

export function useReviewDraft(prKey: string): PrReviewDraft {
  const getSnapshot = useCallback(() => reviewDraftStore.get(prKey), [prKey])
  return useSyncExternalStore(reviewDraftStore.subscribe, getSnapshot, getSnapshot)
}
