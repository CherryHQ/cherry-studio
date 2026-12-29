import type { Disposable } from '@main/core/lifecycle'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

import { notifyDataApiDataChange } from './dataApiDataChange'
import { type DomainEvent, type DomainEventBus, domainEventBus } from './db/domainEvents'

/**
 * Exhaustively project a single committed DomainEvent into DataApi read-model
 * invalidation effects. Adding a new DomainEvent variant causes a compile error
 * here until its read-model projection is defined.
 */
export function projectDomainEventToDataApiEffects(event: DomainEvent): DataApiDataChangeEffect[] {
  switch (event.type) {
    case 'workspace.created':
      return [{ endpoint: '/agent-workspaces', kind: 'membership', entityIds: [event.workspaceId] }]

    case 'workspace.updated': {
      const affectedSessionIds = [...event.affectedSessionIds]
      return [
        { endpoint: '/agent-workspaces', kind: 'projection', entityIds: [event.workspaceId] },
        { endpoint: '/agent-workspaces/:workspaceId', entityIds: [event.workspaceId] },
        {
          endpoint: '/agent-sessions',
          kind: 'projection',
          ...(affectedSessionIds.length > 0 ? { entityIds: affectedSessionIds } : {})
        },
        ...(affectedSessionIds.length > 0
          ? [{ endpoint: '/agent-sessions/:sessionId' as const, entityIds: affectedSessionIds }]
          : [])
      ]
    }

    case 'workspace.deleted':
      return [
        { endpoint: '/agent-workspaces', kind: 'membership', entityIds: [event.workspaceId] },
        { endpoint: '/agent-workspaces/:workspaceId', entityIds: [event.workspaceId] }
      ]

    case 'workspace.reordered':
      if (event.workspaceIds.length === 0) return []
      return [
        {
          endpoint: '/agent-workspaces',
          kind: 'order',
          dimension: 'orderKey',
          entityIds: [...event.workspaceIds]
        }
      ]

    default: {
      const _exhaustive: never = event
      return _exhaustive
    }
  }
}

/**
 * Project a post-commit batch of domain events into DataApi data-change effects
 * preserving FIFO event order.
 */
export function projectDomainEventsToDataApiEffects(events: readonly DomainEvent[]): DataApiDataChangeEffect[] {
  if (events.length === 0) return []
  const effects: DataApiDataChangeEffect[] = []
  for (const event of events) {
    effects.push(...projectDomainEventToDataApiEffects(event))
  }
  return effects
}

/**
 * Subscribe the DataApi read-model projector to `DomainEventBus`.
 * Registered by `DataApiService` on startup so migrated aggregate services do not
 * duplicate manual `notifyDataApiDataChange(...)` calls.
 */
export function installDataApiDomainEventProjector(bus: DomainEventBus = domainEventBus): Disposable {
  let disposed = false
  const unsubscribe = bus.subscribeBatch((events) => {
    const effects = projectDomainEventsToDataApiEffects(events)
    if (effects.length > 0) {
      notifyDataApiDataChange(effects)
    }
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
    }
  }
}
