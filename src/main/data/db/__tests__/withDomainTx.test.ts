/**
 * Tests for `DbService.withDomainTx`, `DomainEventBus`, and `MockMainDbService.withDomainTx`.
 *
 * Verifies observable post-commit domain event contracts against real
 * better-sqlite3 transactions (`setupTestDatabase()`):
 *   - readiness guard rejects calls before `init()` without touching DB or bus;
 *   - committed writes flush events FIFO only after the outermost tx commits;
 *   - listener callbacks observe already-committed SQLite rows;
 *   - throws roll back SQLite writes and discard queued events;
 *   - nested `withDomainTx` coalesces events FIFO until outermost commit,
 *     rolls back inner savepoints cleanly on caught inner errors, and discards
 *     inner events when the outer transaction throws;
 *   - throwing listeners are isolated (no rollback, sibling listeners still run);
 *   - re-entrant `withDomainTx` from a post-commit listener executes cleanly;
 *   - async callbacks are rejected synchronously by better-sqlite3.
 */

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as DbServiceModule from '@data/db/DbService'
import { type DomainEvent, DomainEventBus, domainEventBus } from '@data/db/domainEvents'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import type { DbType } from '@data/db/types'

vi.mock('@application', async () => {
  const mod = await import('@test-mocks/main/application')
  return mod.mockApplicationFactory()
})

const { DbService: ProductionDbService } = await vi.importActual<typeof DbServiceModule>('@data/db/DbService')

/**
 * Create a lightweight production `DbService` instance wired to a real
 * better-sqlite3 Drizzle DB without running filesystem startup/migrations.
 */
function createProductionDbServiceHarness(db: DbType, isReady: boolean): DbServiceModule.DbService {
  const instance = Object.assign(Object.create(ProductionDbService.prototype) as object, {
    db,
    domainTxDepth: 0,
    activeDomainTx: null,
    pendingDomainEvents: [] as DomainEvent[]
  }) as unknown as DbServiceModule.DbService
  Object.defineProperty(instance, 'isReady', { get: () => isReady, configurable: true })
  return instance
}

function makeWorkspaceRow(id: string, orderKey: string) {
  return {
    id,
    name: `Workspace ${id}`,
    path: `/tmp/cherry-domain-tx/${id}`,
    type: 'user' as const,
    orderKey
  }
}

describe('DomainEventBus — unit', () => {
  afterEach(() => {
    domainEventBus.clearForTests()
  })

  it('delivers events FIFO to wildcard, typed, and batch subscribers and respects unsubscribe', () => {
    const bus = new DomainEventBus()
    const order: string[] = []
    const batches: DomainEvent[][] = []

    const unsubWildcard = bus.subscribe((event) => order.push(`wild:${event.type}`))
    const unsubTyped = bus.on('workspace.created', (event) => order.push(`created:${event.workspaceId}`))
    const unsubBatch = bus.subscribeBatch((events) => batches.push([...events]))

    const e1: DomainEvent = { type: 'workspace.created', workspaceId: 'ws-1' }
    const e2: DomainEvent = { type: 'workspace.reordered', workspaceIds: ['ws-1'] }
    bus.publish([e1, e2])

    expect(order).toEqual(['wild:workspace.created', 'created:ws-1', 'wild:workspace.reordered'])
    expect(batches).toEqual([[e1, e2]])

    unsubWildcard()
    unsubTyped()
    unsubBatch()

    bus.publish([e1])
    expect(order).toHaveLength(3)
    expect(batches).toHaveLength(1)
  })

  it('isolates throwing wildcard, typed, and batch listeners so siblings still run', () => {
    const bus = new DomainEventBus()
    const received: string[] = []

    bus.subscribe(() => {
      throw new Error('wildcard boom')
    })
    bus.subscribe((event) => received.push(`wild2:${event.type}`))
    bus.on('workspace.deleted', () => {
      throw new Error('typed boom')
    })
    bus.on('workspace.deleted', (event) => received.push(`typed2:${event.workspaceId}`))
    bus.subscribeBatch(() => {
      throw new Error('batch boom')
    })
    bus.subscribeBatch((events) => received.push(`batch2:${events.length}`))

    expect(() => bus.publish([{ type: 'workspace.deleted', workspaceId: 'ws-del' }])).not.toThrow()
    expect(received).toEqual(['wild2:workspace.deleted', 'typed2:ws-del', 'batch2:1'])
  })
})

describe('DbService.withDomainTx integration — real better-sqlite3', () => {
  const dbh = setupTestDatabase()

  afterEach(() => {
    domainEventBus.clearForTests()
    MockMainDbServiceUtils.setIsReady(true)
  })

  it('rejects before init() without running the callback or publishing events', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, false)
    const listener = vi.fn()
    domainEventBus.subscribe(listener)
    const callback = vi.fn()

    expect(() => dbService.withDomainTx(callback)).toThrow(/not initialized/i)
    expect(callback).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
  })

  it('commits writes and flushes events FIFO strictly after commit', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, true)
    const observed: Array<{ event: DomainEvent; persistedCount: number }> = []

    domainEventBus.subscribe((event) => {
      const rows = dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, 'ws-commit')).all()
      observed.push({ event, persistedCount: rows.length })
    })

    const createdId = dbService.withDomainTx((tx) => {
      tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-commit', 'a0')).run()
      // Listener must not fire while the transaction is still open.
      expect(observed).toHaveLength(0)
      return {
        result: 'ws-commit',
        events: [
          { type: 'workspace.created', workspaceId: 'ws-commit' },
          { type: 'workspace.reordered', workspaceIds: ['ws-commit'] }
        ]
      }
    })

    expect(createdId).toBe('ws-commit')
    expect(observed).toEqual([
      { event: { type: 'workspace.created', workspaceId: 'ws-commit' }, persistedCount: 1 },
      { event: { type: 'workspace.reordered', workspaceIds: ['ws-commit'] }, persistedCount: 1 }
    ])
  })

  it('rolls back SQLite writes and discards events when the callback throws', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, true)
    const listener = vi.fn()
    domainEventBus.subscribe(listener)
    const boom = new Error('write failed')

    expect(() =>
      dbService.withDomainTx((tx) => {
        tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-rollback', 'a0')).run()
        throw boom
      })
    ).toThrow(boom)

    const rows = dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, 'ws-rollback')).all()
    expect(rows).toHaveLength(0)
    expect(listener).not.toHaveBeenCalled()
  })

  it('buffers nested withDomainTx events and flushes FIFO only after outermost commit', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, true)
    const received: DomainEvent[] = []
    domainEventBus.subscribe((event) => received.push(event))

    const result = dbService.withDomainTx((tx) => {
      tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-outer', 'a0')).run()

      dbService.withDomainTx((innerTx) => {
        innerTx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-inner', 'a1')).run()
        return {
          result: undefined,
          events: [{ type: 'workspace.created', workspaceId: 'ws-inner' }]
        }
      })

      // Inner commit must defer publication until the outer transaction commits.
      expect(received).toHaveLength(0)
      return {
        result: 'done',
        events: [{ type: 'workspace.created', workspaceId: 'ws-outer' }]
      }
    })

    expect(result).toBe('done')
    expect(received).toEqual([
      { type: 'workspace.created', workspaceId: 'ws-inner' },
      { type: 'workspace.created', workspaceId: 'ws-outer' }
    ])
    const rows = dbh.db.select().from(agentWorkspaceTable).all()
    expect(rows.map((r) => r.id).sort()).toEqual(['ws-inner', 'ws-outer'])
  })

  it('discards inner events and rolls back inner writes when the outer transaction throws', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, true)
    const listener = vi.fn()
    domainEventBus.subscribe(listener)

    expect(() =>
      dbService.withDomainTx((tx) => {
        tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-outer-fail', 'a0')).run()
        dbService.withDomainTx((innerTx) => {
          innerTx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-inner-discard', 'a1')).run()
          return {
            result: undefined,
            events: [{ type: 'workspace.created', workspaceId: 'ws-inner-discard' }]
          }
        })
        throw new Error('outer aborted')
      })
    ).toThrow('outer aborted')

    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(0)
    expect(listener).not.toHaveBeenCalled()
  })

  it('rolls back only the inner savepoint and inner events when outer catches an inner throw', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, true)
    const received: DomainEvent[] = []
    domainEventBus.subscribe((event) => received.push(event))

    dbService.withDomainTx((tx) => {
      tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-outer-survives', 'a0')).run()
      try {
        dbService.withDomainTx((innerTx) => {
          innerTx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-inner-rolled-back', 'a1')).run()
          throw new Error('inner failed')
        })
      } catch {
        // Recover cleanly inside the outer transaction.
      }
      return {
        result: undefined,
        events: [{ type: 'workspace.created', workspaceId: 'ws-outer-survives' }]
      }
    })

    expect(
      dbh.db
        .select()
        .from(agentWorkspaceTable)
        .all()
        .map((row) => row.id)
    ).toEqual(['ws-outer-survives'])
    expect(received).toEqual([{ type: 'workspace.created', workspaceId: 'ws-outer-survives' }])
  })

  it('isolates listener exceptions and allows re-entrant withDomainTx from a listener', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, true)
    const received: string[] = []

    domainEventBus.subscribe((event) => {
      if (event.type === 'workspace.created' && event.workspaceId === 'ws-first') {
        throw new Error('bad listener')
      }
    })
    domainEventBus.subscribe((event) => {
      if (event.type !== 'workspace.created') return
      received.push(event.workspaceId)
      if (event.workspaceId === 'ws-first') {
        dbService.withDomainTx((tx) => {
          tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-reentrant', 'a1')).run()
          return {
            result: undefined,
            events: [{ type: 'workspace.created', workspaceId: 'ws-reentrant' }]
          }
        })
      }
    })

    const value = dbService.withDomainTx((tx) => {
      tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-first', 'a0')).run()
      return {
        result: 42,
        events: [{ type: 'workspace.created', workspaceId: 'ws-first' }]
      }
    })

    expect(value).toBe(42)
    expect(received).toEqual(['ws-first', 'ws-reentrant'])
    expect(
      dbh.db
        .select()
        .from(agentWorkspaceTable)
        .all()
        .map((row) => row.id)
        .sort()
    ).toEqual(['ws-first', 'ws-reentrant'])
  })

  it('rejects an async callback synchronously without publishing events', () => {
    const dbService = createProductionDbServiceHarness(dbh.db, true)
    const listener = vi.fn()
    domainEventBus.subscribe(listener)

    expect(() =>
      dbService.withDomainTx((async () => ({
        result: 'nope',
        events: [{ type: 'workspace.created', workspaceId: 'ws-async' }]
      })) as never)
    ).toThrow(/cannot return a promise/i)
    expect(listener).not.toHaveBeenCalled()
  })

  it('MockMainDbService mirrors readiness, nesting, rollback discard, and post-commit flush', () => {
    const mockDbService = application.get('DbService')
    const received: DomainEvent[] = []
    domainEventBus.subscribe((event) => received.push(event))

    MockMainDbServiceUtils.setIsReady(false)
    expect(() =>
      mockDbService.withDomainTx(() => ({
        result: 'blocked',
        events: [{ type: 'workspace.created', workspaceId: 'ws-not-ready' }]
      }))
    ).toThrow(/not initialized/i)
    expect(received).toHaveLength(0)

    MockMainDbServiceUtils.setIsReady(true)

    expect(() =>
      mockDbService.withDomainTx((tx) => {
        tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-mock-rollback', 'a0')).run()
        mockDbService.withDomainTx((innerTx) => {
          innerTx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-mock-inner-rollback', 'a1')).run()
          return {
            result: undefined,
            events: [{ type: 'workspace.created', workspaceId: 'ws-mock-inner-rollback' }]
          }
        })
        throw new Error('mock outer fail')
      })
    ).toThrow('mock outer fail')
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(0)
    expect(received).toHaveLength(0)

    mockDbService.withDomainTx((tx) => {
      tx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-mock-outer', 'a0')).run()
      mockDbService.withDomainTx((innerTx) => {
        innerTx.insert(agentWorkspaceTable).values(makeWorkspaceRow('ws-mock-inner', 'a1')).run()
        return {
          result: undefined,
          events: [{ type: 'workspace.created', workspaceId: 'ws-mock-inner' }]
        }
      })
      expect(received).toHaveLength(0)
      return {
        result: undefined,
        events: [{ type: 'workspace.created', workspaceId: 'ws-mock-outer' }]
      }
    })

    expect(received).toEqual([
      { type: 'workspace.created', workspaceId: 'ws-mock-inner' },
      { type: 'workspace.created', workspaceId: 'ws-mock-outer' }
    ])
  })
})
