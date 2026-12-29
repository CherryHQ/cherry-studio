import { vi } from 'vitest'

import { type DomainEvent, domainEventBus, type DomainTxResult } from '@data/db/domainEvents'

/**
 * Mock DbService for main process testing
 * Simulates the complete main process DbService functionality
 */

/**
 * A chainable mock drizzle query builder. Every chain method returns the same
 * builder; the synchronous terminals mirror better-sqlite3's drizzle dialect:
 * `.run()` → RunResult-shaped, `.all()` → `[]`, `.get()` → `undefined`. Tests that
 * need specific results override these via `vi.spyOn`/`mockReturnValue`.
 */
function makeQueryBuilderMock(): Record<string, ReturnType<typeof vi.fn<(...args: any[]) => any>>> {
  const builder: Record<string, ReturnType<typeof vi.fn<(...args: any[]) => any>>> = {}
  const chainMethods = [
    'from',
    'where',
    'set',
    'values',
    'limit',
    'offset',
    'orderBy',
    'groupBy',
    'having',
    'returning',
    'onConflictDoUpdate',
    'onConflictDoNothing',
    'leftJoin',
    'innerJoin',
    'rightJoin'
  ]
  for (const method of chainMethods) {
    builder[method] = vi.fn(() => builder)
  }
  builder.run = vi.fn(() => ({ changes: 0, lastInsertRowid: 0 }))
  builder.all = vi.fn(() => [])
  builder.get = vi.fn(() => undefined)
  return builder
}

// Default mock database with chainable, synchronous (better-sqlite3-shaped) stubs.
const defaultMockDb = {
  select: vi.fn(() => makeQueryBuilderMock()),
  insert: vi.fn(() => makeQueryBuilderMock()),
  update: vi.fn(() => makeQueryBuilderMock()),
  delete: vi.fn(() => makeQueryBuilderMock()),
  run: vi.fn(() => ({ changes: 0, lastInsertRowid: 0 })),
  transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(defaultMockDb))
}

/**
 * Mock DbService class
 */
export class MockMainDbService {
  private static instance: MockMainDbService
  private db: unknown = defaultMockDb
  private _isReady = true
  private domainTxDepth = 0
  private activeDomainTx: unknown = null
  private pendingDomainEvents: DomainEvent[] = []

  private constructor() {}

  public static getInstance(): MockMainDbService {
    if (!MockMainDbService.instance) {
      MockMainDbService.instance = new MockMainDbService()
    }
    return MockMainDbService.instance
  }

  public getDb = vi.fn(() => this.db)

  /**
   * Write transaction mock. Mirrors `DbService.withWriteTx`: when a real
   * better-sqlite3 connection is attached (via `setDb`, e.g. `setupTestDatabase()`),
   * delegates to its `.transaction()` for real transaction semantics (rollback on
   * throw, etc.); otherwise falls through to the plain (non-transactional) db stub.
   * Tests can replace this mock with `vi.spyOn(...)` to assert call order, etc.
   */
  public withWriteTx = vi.fn(<T>(fn: (tx: unknown) => T): T => {
    const db = this.db as { transaction?: (fn: (tx: unknown) => unknown, options?: unknown) => unknown }
    if (typeof db?.transaction === 'function') {
      return db.transaction(fn, { behavior: 'immediate' }) as T
    }
    return fn(this.db)
  })

  /**
   * Domain write transaction mock. Mirrors `DbService.withDomainTx`: guards
   * readiness, uses SQLite savepoints for nested calls, discards buffered
   * events on throw/rollback, and flushes FIFO via `domainEventBus` only when
   * the outermost transaction commits.
   */
  public withDomainTx = vi.fn(<T>(fn: (tx: unknown) => DomainTxResult<T>): T => {
    if (!this._isReady) {
      throw new Error('Database is not initialized, please call init() first!')
    }

    const savedEventCount = this.pendingDomainEvents.length
    const previousTx = this.activeDomainTx
    this.domainTxDepth += 1

    let outcome: DomainTxResult<T>
    try {
      const runInsideTx = (tx: unknown): DomainTxResult<T> => {
        this.activeDomainTx = tx
        return fn(tx)
      }
      const parentTx = previousTx as { transaction?: (cb: (tx: unknown) => unknown) => unknown } | null
      const db = this.db as { transaction?: (cb: (tx: unknown) => unknown, options?: unknown) => unknown }
      if (parentTx && typeof parentTx.transaction === 'function') {
        outcome = parentTx.transaction(runInsideTx) as DomainTxResult<T>
      } else if (typeof db?.transaction === 'function') {
        outcome = db.transaction(runInsideTx, { behavior: 'immediate' }) as DomainTxResult<T>
      } else {
        outcome = runInsideTx(previousTx ?? this.db)
      }

      if (outcome.events.length > 0) {
        this.pendingDomainEvents.push(...outcome.events)
      }
    } catch (error) {
      this.pendingDomainEvents.length = savedEventCount
      throw error
    } finally {
      this.activeDomainTx = previousTx
      this.domainTxDepth -= 1
    }

    if (this.domainTxDepth === 0 && this.pendingDomainEvents.length > 0) {
      const flushed = this.pendingDomainEvents.splice(0)
      domainEventBus.publish(flushed)
    }

    return outcome.result
  })

  /** Restore-facing APIs (see src/main/data/db/restore/README.md) — no-op spies. */
  public createSnapshot = vi.fn()

  public checkpointTruncate = vi.fn()

  public get isReady() {
    return this._isReady
  }
}

// Mock singleton instance
const mockInstance = MockMainDbService.getInstance()

/**
 * Export mock service
 */
export const MockMainDbServiceExport = {
  DbService: MockMainDbService,
  dbService: mockInstance
}

/**
 * Utility functions for testing
 */
export const MockMainDbServiceUtils = {
  /**
   * Reset all mock call counts and state
   */
  resetMocks: () => {
    mockInstance.getDb.mockClear()
    mockInstance.withWriteTx.mockClear()
    mockInstance.withDomainTx.mockClear()
    mockInstance.createSnapshot.mockClear()
    mockInstance.checkpointTruncate.mockClear()

    // Reset default db mocks
    Object.values(defaultMockDb).forEach((method) => {
      if (vi.isMockFunction(method)) {
        method.mockClear()
      }
    })

    // Restore default db
    mockInstance['db'] = defaultMockDb
    mockInstance['_isReady'] = true
    mockInstance['domainTxDepth'] = 0
    mockInstance['activeDomainTx'] = null
    mockInstance['pendingDomainEvents'] = []
  },

  /**
   * Replace the db instance with a custom mock
   */
  setDb: (customDb: unknown) => {
    mockInstance['db'] = customDb
  },

  /**
   * Get the default mock db for reuse or extension
   */
  getDefaultMockDb: () => defaultMockDb,

  /**
   * Set ready state for testing
   */
  setIsReady: (ready: boolean) => {
    mockInstance['_isReady'] = ready
  },

  /**
   * Get mock call counts for debugging
   */
  getMockCallCounts: () => ({
    getDb: mockInstance.getDb.mock.calls.length,
    withWriteTx: mockInstance.withWriteTx.mock.calls.length,
    withDomainTx: mockInstance.withDomainTx.mock.calls.length,
    createSnapshot: mockInstance.createSnapshot.mock.calls.length,
    checkpointTruncate: mockInstance.checkpointTruncate.mock.calls.length
  })
}
