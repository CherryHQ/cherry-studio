import { useSyncExternalStore } from 'react'

const counts = new Map<string, number>()
const listeners = new Set<() => void>()
let settlingBulkDeletedIds: ReadonlySet<string> | null = null

export function runWithSettlingLocalBulkDeletes<T>(deletedIds: ReadonlySet<string>, fn: () => T): T {
  const previous = settlingBulkDeletedIds
  settlingBulkDeletedIds = deletedIds
  try {
    return fn()
  } finally {
    settlingBulkDeletedIds = previous
  }
}

export function isSessionDeletedBySettlingBulkDelete(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && settlingBulkDeletedIds?.has(sessionId))
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify(): void {
  listeners.forEach((listener) => listener())
}

export function acquirePendingLocalSessionDeletes(sessionIds: readonly string[]): () => void {
  const ids = [...new Set(sessionIds.filter(Boolean))]
  if (ids.length === 0) return () => {}

  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
  notify()

  let released = false
  return () => {
    if (released) return
    released = true
    for (const id of ids) {
      const count = counts.get(id)!
      if (count === 1) counts.delete(id)
      else counts.set(id, count - 1)
    }
    notify()
  }
}

export function isSessionLocalDeletePending(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && (counts.get(sessionId) ?? 0) > 0)
}

export function useIsSessionLocalDeletePending(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isSessionLocalDeletePending(sessionId),
    () => false
  )
}
