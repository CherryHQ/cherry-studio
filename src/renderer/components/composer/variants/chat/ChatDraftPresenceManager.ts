type ChatDraftPresenceEntry = {
  readDraftPresence: () => boolean
  readUnsavedEdit?: () => boolean
}

class ChatDraftPresenceManager {
  private readonly readersByTopic = new Map<string, Set<ChatDraftPresenceEntry>>()
  private readonly listenersByTopic = new Map<string, Set<() => void>>()

  readonly register = (topicId: string, readPresence: () => boolean, readUnsavedEdit?: () => boolean): (() => void) => {
    const readers = this.readersByTopic.get(topicId) ?? new Set<ChatDraftPresenceEntry>()
    const entry: ChatDraftPresenceEntry = { readDraftPresence: readPresence, readUnsavedEdit }
    readers.add(entry)
    this.readersByTopic.set(topicId, readers)
    this.notify(topicId)
    return () => {
      if (!readers.delete(entry)) return
      if (readers.size === 0 && this.readersByTopic.get(topicId) === readers) this.readersByTopic.delete(topicId)
      this.notify(topicId)
    }
  }

  readonly subscribe = (topicId: string, listener: () => void): (() => void) => {
    const listeners = this.listenersByTopic.get(topicId) ?? new Set<() => void>()
    listeners.add(listener)
    this.listenersByTopic.set(topicId, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && this.listenersByTopic.get(topicId) === listeners) {
        this.listenersByTopic.delete(topicId)
      }
    }
  }

  readonly notify = (topicId: string): void => {
    const listeners = this.listenersByTopic.get(topicId)
    if (!listeners) return
    for (const listener of [...listeners]) {
      listener()
    }
  }

  read(topicId: string): boolean | undefined {
    const readers = this.readersByTopic.get(topicId)
    return readers ? [...readers].some((entry) => entry.readDraftPresence()) : undefined
  }

  readonly hasUnsavedEdit = (topicId: string): boolean => {
    const readers = this.readersByTopic.get(topicId)
    return Boolean(readers && [...readers].some((entry) => entry.readUnsavedEdit?.()))
  }

  readonly hasListeners = (topicId: string): boolean => (this.listenersByTopic.get(topicId)?.size ?? 0) > 0
}

export const chatDraftPresenceManager = new ChatDraftPresenceManager()
