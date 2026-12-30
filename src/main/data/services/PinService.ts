/**
 * Pin Service - handles polymorphic pin CRUD and scoped reorder operations
 *
 * Pins are a non-destructive "promote to top" marker for any entity type
 * listed in the shared `EntityType` enum. Ordering within an entityType bucket
 * is preserved via a fractional-indexing `orderKey`.
 *
 * USAGE GUIDANCE:
 * - `listByEntityType` is the canonical read path; `entityType` is always required.
 * - `pin` is idempotent AND concurrent-safe: repeat calls for the same
 *   (entityType, entityId) resolve to the same row, even under parallel writes.
 * - `unpin` is a hard delete. There is no soft-delete / audit column.
 * - `reorder` / `reorderBatch` delegate to `applyScopedMoves`, which performs
 *   scope inference and enforces "batch stays within one entityType".
 * - `purgeForEntityTx` MUST be called from consumer services' delete paths
 *   (mirrors `tagService.purgeForEntityTx`). The `pin` table has no FK to
 *   consumer tables by design; application-level purge is the contract.
 * - For cascading deletes where a parent owns N entities of the same type,
 *   prefer `purgeForEntitiesTx` over a loop of `purgeForEntityTx`. The bulk
 *   variant emits a single aggregated log line and a single SQL round trip.
 */

import { and, asc, eq, inArray } from 'drizzle-orm'
import { chunk } from 'es-toolkit'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { type PinRow, pinTable } from '@data/db/schemas/pin'
import { classifySqliteError } from '@data/db/sqliteErrors'
import type { DbOrTx, DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { Emitter, type Event } from '@main/core/lifecycle'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { CreatePinDto } from '@shared/data/api/schemas/pins'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { EntityType } from '@shared/data/types/entityType'
import type { Pin } from '@shared/data/types/pin'

import { applyScopedMoves, insertWithOrderKey } from './utils/orderKey'
import { timestampToISO } from './utils/rowMappers'

export type PinEntityType = EntityType
export type PinChangeEvent = {
  entityType: PinEntityType
  entityId: string
  pinned: boolean
}

const logger = loggerService.withContext('DataApi:PinService')
const SQLITE_INARRAY_CHUNK = 500

function rowToPin(row: PinRow): Pin {
  return {
    id: row.id,
    entityType: row.entityType as EntityType,
    entityId: row.entityId,
    orderKey: row.orderKey,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

function notifyPinReadModelChange(pins: readonly Pin[], kind: 'membership' | 'order'): void {
  if (pins.length === 0) return

  const pinIds = [...new Set(pins.map((pin) => pin.id))]
  const effects: DataApiDataChangeEffect[] = [
    kind === 'membership'
      ? { endpoint: '/pins', kind: 'membership', entityIds: pinIds }
      : { endpoint: '/pins', kind: 'order', dimension: 'orderKey', entityIds: pinIds },
    { endpoint: '/pins/:id', entityIds: pinIds }
  ]

  for (const entityType of ['topic', 'session'] as const) {
    const entityIds = [...new Set(pins.filter((pin) => pin.entityType === entityType).map((pin) => pin.entityId))]
    if (entityIds.length === 0) continue

    const endpoint = entityType === 'topic' ? '/topics' : '/agent-sessions'
    effects.push(
      kind === 'membership'
        ? { endpoint, kind: 'membership', dimension: 'pinned', entityIds }
        : { endpoint, kind: 'order', dimension: 'pinned', entityIds }
    )
  }

  notifyDataApiDataChange(effects)
}

export type PinChangedEvent = {
  kind: 'membership' | 'order'
  entityType: EntityType
  entityIds: readonly string[]
}

export class PinService {
  private readonly pinsChanged = new Emitter<PinChangedEvent>()
  readonly onPinsChanged: Event<PinChangedEvent> = this.pinsChanged.event
  private readonly pinChanged = new Emitter<PinChangeEvent>()
  readonly onPinChanged: Event<PinChangeEvent> = this.pinChanged.event

  private get db() {
    return application.get('DbService').getDb()
  }

  private notifyPinsChanged(pins: readonly Pin[], kind: 'membership' | 'order'): void {
    notifyPinReadModelChange(pins, kind)
    if (pins.length === 0) return

    const byType = new Map<EntityType, string[]>()
    for (const pin of pins) {
      let ids = byType.get(pin.entityType)
      if (!ids) {
        ids = []
        byType.set(pin.entityType, ids)
      }
      if (!ids.includes(pin.entityId)) ids.push(pin.entityId)
    }
    for (const [entityType, entityIds] of byType) {
      this.pinsChanged.fire({ kind, entityType, entityIds })
    }
  }

  /**
   * List pins for a given entityType, ordered by orderKey ASC.
   */
  listByEntityType(entityType: EntityType): Pin[] {
    const rows = this.db
      .select()
      .from(pinTable)
      .where(eq(pinTable.entityType, entityType))
      .orderBy(asc(pinTable.orderKey))
      .all()
    return rows.map(rowToPin)
  }

  /**
   * Batch lookup of pinned entity IDs within one entityType.
   */
  getPinnedEntityIds(entityType: EntityType, entityIds: readonly string[]): Set<string> {
    const uniqueIds = [...new Set(entityIds)]
    if (uniqueIds.length === 0) return new Set()
    const pinned = new Set<string>()
    for (const idChunk of chunk(uniqueIds, SQLITE_INARRAY_CHUNK)) {
      const rows = this.db
        .select({ entityId: pinTable.entityId })
        .from(pinTable)
        .where(and(eq(pinTable.entityType, entityType), inArray(pinTable.entityId, idChunk)))
        .all()
      for (const row of rows) pinned.add(row.entityId)
    }
    return pinned
  }

  /**
   * Check whether a single (entityType, entityId) is pinned.
   */
  isPinned(entityType: EntityType, entityId: string): boolean {
    const [row] = this.db
      .select({ id: pinTable.id })
      .from(pinTable)
      .where(and(eq(pinTable.entityType, entityType), eq(pinTable.entityId, entityId)))
      .limit(1)
      .all()
    return Boolean(row)
  }

  /**
   * Get a pin by ID.
   */
  getById(id: string): Pin {
    const [row] = this.db.select().from(pinTable).where(eq(pinTable.id, id)).limit(1).all()

    if (!row) {
      throw DataApiErrorFactory.notFound('Pin', id)
    }

    return rowToPin(row)
  }

  /**
   * Idempotent, concurrent-safe pin. Two sequential calls with the same
   * (entityType, entityId) return the same row; two concurrent calls also
   * converge to one row without leaking a UNIQUE violation to the caller.
   *
   * Strategy: fast-path SELECT first; if nothing is there, INSERT with scoped
   * orderKey. Under concurrency the INSERT may race a peer's INSERT and hit
   * the UNIQUE(entityType, entityId) index — in that case classify the error
   * as `unique` and re-SELECT to return the winner's row. Any non-UNIQUE
   * error is re-thrown unchanged.
   *
   * See sqliteErrors.ts "Discipline: do not replace pre-validation" — the
   * fast-path SELECT IS the pre-validation here; the UNIQUE catch is purely
   * the TOCTOU concurrency fallback.
   */
  pin(dto: CreatePinDto): Pin {
    const result = this.db.transaction((tx) => this.pinTx(tx, dto))
    if (result.created) this.notifyPinChange(result.pin, true)
    return result.pin
  }

  pinTx(tx: DbOrTx, dto: CreatePinDto): { pin: Pin; created: boolean } {
    const [existing] = tx
      .select()
      .from(pinTable)
      .where(and(eq(pinTable.entityType, dto.entityType), eq(pinTable.entityId, dto.entityId)))
      .limit(1)
      .all()
    if (existing) return { pin: rowToPin(existing), created: false }

    try {
      const inserted = insertWithOrderKey(
        tx,
        pinTable,
        { entityType: dto.entityType, entityId: dto.entityId },
        {
          pkColumn: pinTable.id,
          scope: eq(pinTable.entityType, dto.entityType)
        }
      )
      const mapped = rowToPin(inserted as PinRow)
      logger.info('Created pin', {
        id: mapped.id,
        entityType: mapped.entityType,
        entityId: mapped.entityId
      })
      return { pin: mapped, created: true }
    } catch (e) {
      if (classifySqliteError(e)?.kind !== 'unique') throw e

      const [winner] = tx
        .select()
        .from(pinTable)
        .where(and(eq(pinTable.entityType, dto.entityType), eq(pinTable.entityId, dto.entityId)))
        .limit(1)
        .all()
      if (!winner) throw e
      return { pin: rowToPin(winner), created: false }
    }
  }

  /**
   * Unpin by pin id. Hard delete.
   */
  unpin(id: string): void {
    const [row] = this.db.delete(pinTable).where(eq(pinTable.id, id)).returning().all()

    if (!row) {
      throw DataApiErrorFactory.notFound('Pin', id)
    }

    this.notifyPinChange(rowToPin(row), false)
    logger.info('Deleted pin', { id })
  }

  /**
   * Idempotent unpin by (entityType, entityId). Returns true if a pin was removed.
   */
  unpinByEntity(entityType: EntityType, entityId: string): boolean {
    const removed = this.unpinByEntityTx(this.db, entityType, entityId)
    if (!removed) return false
    this.notifyPinChange(removed, false)
    return true
  }

  unpinByEntityTx(tx: Pick<DbType, 'delete'>, entityType: EntityType, entityId: string): Pin | undefined {
    const [row] = tx
      .delete(pinTable)
      .where(and(eq(pinTable.entityType, entityType), eq(pinTable.entityId, entityId)))
      .returning()
      .all()
    if (!row) return undefined
    logger.info('Deleted pin by entity', { id: row.id, entityType, entityId })
    return rowToPin(row)
  }

  /** Publish after a caller-owned transaction pins or unpins via `pinTx` / `unpinByEntityTx`. */
  notifyPinChange(pin: Pin, pinned: boolean): void {
    this.notifyPinsChanged([pin], 'membership')
    this.pinChanged.fire({ entityType: pin.entityType, entityId: pin.entityId, pinned })
  }

  /**
   * Move a single pin relative to an anchor. Scope (entityType) is inferred
   * from the target row — callers do not pass scope.
   */
  reorder(id: string, anchor: OrderRequest): void {
    const pins = this.db.transaction((tx) => {
      applyScopedMoves(tx, pinTable, [{ id, anchor }], {
        pkColumn: pinTable.id,
        scopeColumn: pinTable.entityType
      })
      return tx.select().from(pinTable).where(eq(pinTable.id, id)).all().map(rowToPin)
    })
    this.notifyPinsChanged(pins, 'order')
  }

  /**
   * Apply a batch of moves atomically. `applyScopedMoves` rejects batches that
   * span multiple entityTypes with a VALIDATION_ERROR.
   */
  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    const ids = [...new Set(moves.map((move) => move.id))]
    const pins = this.db.transaction((tx) => {
      applyScopedMoves(tx, pinTable, moves, {
        pkColumn: pinTable.id,
        scopeColumn: pinTable.entityType
      })
      return tx.select().from(pinTable).where(inArray(pinTable.id, ids)).all().map(rowToPin)
    })
    this.notifyPinsChanged(pins, 'order')
  }

  /** Publish after a caller-owned transaction purges pins through the Tx helpers below. */
  notifyPurged(): void {
    notifyDataApiDataChange([{ endpoint: '/pins', kind: 'membership' }])
  }

  /**
   * Remove all pin rows targeting a given (entityType, entityId).
   * Must be called by consumer services (TopicService, AssistantService, ...)
   * when deleting the underlying entity, since `pin` has no FK to entity
   * tables.
   *
   * Because pin is hard-deleted row-by-row (no bulk orderKey rewrite), the
   * remaining rows' orderKeys are not mutated — neighbors retain their
   * existing keys and relative ordering.
   *
   * Signature is tx-first (mainstream ORM convention) — mirrors
   * `tagService.purgeForEntityTx`.
   */
  purgeForEntityTx(tx: Pick<DbType, 'delete'>, entityType: EntityType, entityId: string): void {
    tx.delete(pinTable)
      .where(and(eq(pinTable.entityType, entityType), eq(pinTable.entityId, entityId)))
      .run()

    logger.info('Purged pins for entity', { entityType, entityId })
  }

  /**
   * Bulk variant of `purgeForEntityTx` for callers that already hold a list of
   * entity ids (e.g. cascading deletes from a parent that owns many entities
   * of the same type). Empty input is a no-op. Emits a single aggregated log
   * line so a large cascade does not produce per-id log entries.
   */
  purgeForEntitiesTx(tx: Pick<DbType, 'delete'>, entityType: EntityType, entityIds: string[]): void {
    if (entityIds.length === 0) return
    for (const idChunk of chunk(entityIds, SQLITE_INARRAY_CHUNK)) {
      tx.delete(pinTable)
        .where(and(eq(pinTable.entityType, entityType), inArray(pinTable.entityId, idChunk)))
        .run()
    }

    logger.info('Purged pins for entities', { entityType, count: entityIds.length })
  }
}

export const pinService = new PinService()
