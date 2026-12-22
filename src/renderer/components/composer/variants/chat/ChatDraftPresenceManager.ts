class ChatDraftPresenceManager {
  private readonly readersByTopic = new Map<string, Set<() => boolean>>()
  private readonly cachedTopics = new Set<string>()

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

  trackCachedTopic(topicId: string, hasContent: boolean): void {
    if (!topicId) return
    if (hasContent) {
      this.cachedTopics.add(topicId)
    } else {
      this.cachedTopics.delete(topicId)
    }
  }

  listTopicIds(): string[] {
    return [...new Set([...this.readersByTopic.keys(), ...this.cachedTopics])]
  }
}

export const chatDraftPresenceManager = new ChatDraftPresenceManager()
