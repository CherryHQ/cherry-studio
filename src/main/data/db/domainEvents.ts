import { loggerService } from '@logger'

const logger = loggerService.withContext('DomainEventBus')

export type WorkspaceCreatedEvent = {
  readonly type: 'workspace.created'
  readonly workspaceId: string
}

export type WorkspaceUpdatedEvent = {
  readonly type: 'workspace.updated'
  readonly workspaceId: string
  readonly affectedSessionIds: readonly string[]
}

export type WorkspaceDeletedEvent = {
  readonly type: 'workspace.deleted'
  readonly workspaceId: string
}

export type WorkspaceReorderedEvent = {
  readonly type: 'workspace.reordered'
  readonly workspaceIds: readonly string[]
}

/**
 * Discriminated union of committed main-process domain facts.
 * Published strictly after the outermost SQLite transaction commits.
 */
export type DomainEvent =
  | WorkspaceCreatedEvent
  | WorkspaceUpdatedEvent
  | WorkspaceDeletedEvent
  | WorkspaceReorderedEvent

export interface DomainTxResult<T> {
  readonly result: T
  readonly events: readonly DomainEvent[]
  /** Optional explanation when a mutating transaction intentionally emits no events. */
  readonly silentReason?: string
}

export type DomainEventListener<E extends DomainEvent = DomainEvent> = (event: E) => void
export type DomainEventBatchListener = (events: readonly DomainEvent[]) => void

/**
 * In-process pub/sub bus for post-commit domain events.
 * Listener errors are isolated and logged so committed writes are never rolled back
 * and sibling subscribers still receive the batch.
 */
export class DomainEventBus {
  private readonly listeners = new Set<DomainEventListener>()
  private readonly typedListeners = new Map<DomainEvent['type'], Set<DomainEventListener>>()
  private readonly batchListeners = new Set<DomainEventBatchListener>()

  subscribe(listener: DomainEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  on<T extends DomainEvent['type']>(
    type: T,
    listener: DomainEventListener<Extract<DomainEvent, { type: T }>>
  ): () => void {
    let set = this.typedListeners.get(type)
    if (!set) {
      set = new Set<DomainEventListener>()
      this.typedListeners.set(type, set)
    }
    const wrapped = listener as DomainEventListener
    set.add(wrapped)
    return () => {
      set.delete(wrapped)
      if (set.size === 0) {
        this.typedListeners.delete(type)
      }
    }
  }

  subscribeBatch(listener: DomainEventBatchListener): () => void {
    this.batchListeners.add(listener)
    return () => {
      this.batchListeners.delete(listener)
    }
  }

  publish(events: readonly DomainEvent[]): void {
    if (events.length === 0) return

    const batchSnapshot = [...this.batchListeners]
    for (const event of events) {
      const wildcardSnapshot = [...this.listeners]
      for (const listener of wildcardSnapshot) {
        this.invokeSafely(listener, event)
      }
      const typedSet = this.typedListeners.get(event.type)
      if (typedSet) {
        for (const listener of [...typedSet]) {
          this.invokeSafely(listener, event)
        }
      }
    }

    for (const listener of batchSnapshot) {
      try {
        listener(events)
      } catch (error) {
        logger.warn('domain event batch listener failed', error as Error)
      }
    }
  }

  clearForTests(): void {
    this.listeners.clear()
    this.typedListeners.clear()
    this.batchListeners.clear()
  }

  private invokeSafely(listener: DomainEventListener, event: DomainEvent): void {
    try {
      listener(event)
    } catch (error) {
      logger.warn(`domain event listener failed for ${event.type}`, error as Error)
    }
  }
}

export const domainEventBus = new DomainEventBus()
