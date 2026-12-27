class ChatDraftPresenceManager {
  private readonly readersByTopic = new Map<string, Set<() => boolean>>()

  readonly register = (topicId: string, readPresence: () => boolean): (() => void) => {
    const readers = this.readersByTopic.get(topicId) ?? new Set<() => boolean>()
    readers.add(readPresence)
    this.readersByTopic.set(topicId, readers)
    return () => {
      readers.delete(readPresence)
      if (readers.size === 0 && this.readersByTopic.get(topicId) === readers) this.readersByTopic.delete(topicId)
    }
  }

  read(topicId: string): boolean | undefined {
    const readers = this.readersByTopic.get(topicId)
    return readers ? [...readers].some((readPresence) => readPresence()) : undefined
  }
}

export const chatDraftPresenceManager = new ChatDraftPresenceManager()
