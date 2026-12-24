const changeListeners = new Map<string, Set<() => void>>()

/** Notifies mounted diff review panels subscribed to `workspacePath` after local VCS mutations. */
export function notifyVcsChangesUpdated(workspacePath: string): void {
  const listeners = changeListeners.get(workspacePath)
  if (!listeners) return
  for (const listener of [...listeners]) {
    listener()
  }
}

export function subscribeVcsChangesUpdated(workspacePath: string, listener: () => void): () => void {
  let listeners = changeListeners.get(workspacePath)
  if (!listeners) {
    listeners = new Set()
    changeListeners.set(workspacePath, listeners)
  }
  listeners.add(listener)

  return () => {
    const current = changeListeners.get(workspacePath)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) {
      changeListeners.delete(workspacePath)
    }
  }
}
