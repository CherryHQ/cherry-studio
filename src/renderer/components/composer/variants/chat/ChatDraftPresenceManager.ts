class ChatDraftPresenceManager {
  private readonly readersByTopic = new Map<string, Set<() => boolean>>()
  private readonly listenersByTopic = new Map<string, Set<() => void>>()

  readonly register = (topicId: string, readPresence: () => boolean): (() => void) => {
    const readers = this.readersByTopic.get(topicId) ?? new Set<() => boolean>()
    readers.add(readPresence)
    this.readersByTopic.set(topicId, readers)
    this.notify(topicId)
    return () => {
      if (!readers.delete(readPresence)) return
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
    return readers ? [...readers].some((readPresence) => readPresence()) : undefined
  }
}

export const chatDraftPresenceManager = new ChatDraftPresenceManager()
