import { useCallback, useSyncExternalStore } from 'react'

import type { PrDiffSide } from '../server/rpcContract'

export interface PendingReviewComment {
  readonly id: string
  readonly path: string
  readonly line: number
  readonly side: PrDiffSide
  readonly startLine?: number
  readonly startSide?: PrDiffSide
  readonly body: string
}

interface PrReviewDraft {
  readonly comments: readonly PendingReviewComment[]
  readonly summary: string
}

const STORAGE_KEY = 'cherry.plugin.github.reviewDrafts.v1'
const MAX_PERSISTED_PRS = 20
const EMPTY_DRAFT: PrReviewDraft = { comments: [], summary: '' }

type DraftMap = Record<string, PrReviewDraft>

function readStorage(): DraftMap {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as DraftMap) : {}
  } catch {
    return {}
  }
}

function writeStorage(map: DraftMap): void {
  try {
    const entries = Object.entries(map).filter(([, d]) => d.comments.length > 0 || d.summary.trim().length > 0)
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries.slice(-MAX_PERSISTED_PRS))))
  } catch {
    // Ignore blocked storage; drafts stay in memory.
  }
}

let drafts: DraftMap | null = null
const listeners = new Set<() => void>()

function current(): DraftMap {
  if (drafts === null) drafts = typeof window === 'undefined' ? {} : readStorage()
  return drafts
}

function update(prKey: string, change: (draft: PrReviewDraft) => PrReviewDraft): void {
  const map = current()
  const { [prKey]: previous = EMPTY_DRAFT, ...rest } = map
  // Re-inserting moves the PR to the end so the newest drafts survive the persistence cap.
  drafts = { ...rest, [prKey]: change(previous) }
  writeStorage(drafts)
  for (const listener of listeners) listener()
}

let nextId = 0

/** Line comments and the summary the reader is building before submitting one review. */
export const reviewDraftStore = {
  get(prKey: string): PrReviewDraft {
    return current()[prKey] ?? EMPTY_DRAFT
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
  clear(prKey: string): void {
    update(prKey, () => EMPTY_DRAFT)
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
