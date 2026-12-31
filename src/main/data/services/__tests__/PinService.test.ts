import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { pinTable } from '@data/db/schemas/pin'
import { pinService } from '@data/services/PinService'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'

const PIN_ID_MISSING = '11111111-1111-4111-8111-111111111111'
const ENTITY_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ENTITY_ID_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const ENTITY_ID_3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const PREEXISTING_PIN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MODEL_ID = 'openai::gpt-4o'
const AGENT_ID = 'agent_1700000000000_abc123xyz'

describe('PinService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
  })

  describe('pin', () => {
    it('should insert a new row for a fresh (entityType, entityId) pair', async () => {
      const result = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      expect(result).toMatchObject({ entityType: 'session', entityId: ENTITY_ID_1 })
      expect(typeof result.orderKey).toBe('string')
      expect(result.orderKey.length).toBeGreaterThan(0)

      const [row] = await dbh.db.select().from(pinTable).where(eq(pinTable.id, result.id))
      expect(row).toMatchObject({ entityType: 'session', entityId: ENTITY_ID_1, orderKey: result.orderKey })
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/pins', kind: 'membership', entityIds: [result.id] },
        { endpoint: '/pins/:id', entityIds: [result.id] },
        { endpoint: '/agent-sessions', kind: 'membership', dimension: 'pinned', entityIds: [ENTITY_ID_1] }
      ])
    })

    it('should return the same row on a repeat call (serial idempotency)', async () => {
      const first = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      notifyDataApiDataChangeMock.mockClear()
      const second = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      expect(second.id).toBe(first.id)
      expect(second.orderKey).toBe(first.orderKey)

      const rows = await dbh.db.select().from(pinTable)
      expect(rows).toHaveLength(1)
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('should return the pre-existing row when (entityType, entityId) already present', async () => {
      // Seed a row directly to simulate "already pinned before this call runs".
      // Exercises the fast-path SELECT branch of the idempotent pin().
      await dbh.db.insert(pinTable).values({
        id: PREEXISTING_PIN_ID,
        entityType: 'session',
        entityId: ENTITY_ID_1,
        orderKey: 'a0',
        createdAt: 1_000,
        updatedAt: 1_000
      })

      const result = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      expect(result.id).toBe(PREEXISTING_PIN_ID)
      expect(result.orderKey).toBe('a0')

      const rows = await dbh.db.select().from(pinTable)
      expect(rows).toHaveLength(1)
    })

    it('should return distinct rows for different (entityType, entityId) pairs', async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const b = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const c = pinService.pin({ entityType: 'agent', entityId: ENTITY_ID_1 })

      const ids = new Set([a.id, b.id, c.id])
      expect(ids.size).toBe(3)
    })

    it('should accept UniqueModelId values for model pins', async () => {
      const result = pinService.pin({ entityType: 'model', entityId: MODEL_ID })

      expect(result).toMatchObject({ entityType: 'model', entityId: MODEL_ID })

      const rows = await dbh.db.select().from(pinTable).where(eq(pinTable.entityId, MODEL_ID))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ entityType: 'model', entityId: MODEL_ID })
    })

    it('should accept persisted non-UUID agent ids for agent pins', async () => {
      const result = pinService.pin({ entityType: 'agent', entityId: AGENT_ID })

      expect(result).toMatchObject({ entityType: 'agent', entityId: AGENT_ID })
    })

    it('should persist and remove a pin for the built-in Support Agent', () => {
      const result = pinService.pin({ entityType: 'agent', entityId: CHERRY_SUPPORT_AGENT_ID })

      expect(pinService.listByEntityType('agent')).toContainEqual(
        expect.objectContaining({ id: result.id, entityType: 'agent', entityId: CHERRY_SUPPORT_AGENT_ID })
      )

      pinService.unpin(result.id)
      expect(pinService.listByEntityType('agent')).not.toContainEqual(expect.objectContaining({ id: result.id }))
    })

    it('should publish agent session read-model effects for session pins', () => {
      const result = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/pins', kind: 'membership', entityIds: [result.id] },
        { endpoint: '/pins/:id', entityIds: [result.id] },
        { endpoint: '/agent-sessions', kind: 'membership', dimension: 'pinned', entityIds: [ENTITY_ID_1] }
      ])
    })
  })

  describe('unpin', () => {
    it('should hard delete the pin row and return void', async () => {
      const pin = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      notifyDataApiDataChangeMock.mockClear()

      expect(pinService.unpin(pin.id)).toBeUndefined()

      const rows = await dbh.db.select().from(pinTable).where(eq(pinTable.id, pin.id))
      expect(rows).toHaveLength(0)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/pins', kind: 'membership', entityIds: [pin.id] },
        { endpoint: '/pins/:id', entityIds: [pin.id] },
        { endpoint: '/agent-sessions', kind: 'membership', dimension: 'pinned', entityIds: [ENTITY_ID_1] }
      ])
    })

    it('should throw NOT_FOUND when the pin id is unknown', async () => {
      expect(() => pinService.unpin(PIN_ID_MISSING)).toThrow(DataApiError)
      let err: unknown
      try {
        pinService.unpin(PIN_ID_MISSING)
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('getById', () => {
    it('should return a fully mapped pin when found', async () => {
      const pin = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      const result = pinService.getById(pin.id)
      expect(result).toMatchObject({ id: pin.id, entityType: 'session', entityId: ENTITY_ID_1 })
    })

    it('should throw NOT_FOUND when the pin does not exist', async () => {
      let err: unknown
      try {
        pinService.getById(PIN_ID_MISSING)
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('listByEntityType', () => {
    it('should return pins ordered by orderKey, scoped to the requested entityType', async () => {
      const sessionA = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const sessionB = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      pinService.pin({ entityType: 'agent', entityId: ENTITY_ID_1 })

      const sessions = pinService.listByEntityType('session')
      expect(sessions.map((p) => p.id)).toEqual([sessionA.id, sessionB.id])
    })

    it('should return an empty array when no pins exist for the entityType', async () => {
      expect(pinService.listByEntityType('agent')).toEqual([])
    })
  })

  describe('reorder', () => {
    it('persists and broadcasts model order, preserving it across unpin and append', () => {
      const pin = (entityId: string) => pinService.pin({ entityType: 'model', entityId })
      const read = () => pinService.listByEntityType('model').map((row) => row.entityId)
      const a = pin(MODEL_ID)
      const b = pin('anthropic::claude')
      const c = pin('google::gemini')
      notifyDataApiDataChangeMock.mockClear()
      pinService.reorder(c.id, { before: a.id })
      expect(read()).toEqual([c.entityId, a.entityId, b.entityId])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/pins', kind: 'order', dimension: 'orderKey', entityIds: [c.id] },
        { endpoint: '/pins/:id', entityIds: [c.id] }
      ])
      pinService.unpin(a.id)
      expect(read()).toEqual([c.entityId, b.entityId])
      pin(a.entityId)
      expect(read()).toEqual([c.entityId, b.entityId, a.entityId])
    })

    it("should move a pin to the first position via { position: 'first' }", async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const b = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const c = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_3 })
      notifyDataApiDataChangeMock.mockClear()

      pinService.reorder(c.id, { position: 'first' })

      const ids = pinService.listByEntityType('session').map((p) => p.id)
      expect(ids).toEqual([c.id, a.id, b.id])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/pins', kind: 'order', dimension: 'orderKey', entityIds: [c.id] },
        { endpoint: '/pins/:id', entityIds: [c.id] },
        { endpoint: '/agent-sessions', kind: 'order', dimension: 'pinned', entityIds: [ENTITY_ID_3] }
      ])
    })

    it('should move a pin to before an anchor', async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const b = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const c = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_3 })

      pinService.reorder(c.id, { before: b.id })

      const ids = pinService.listByEntityType('session').map((p) => p.id)
      expect(ids).toEqual([a.id, c.id, b.id])
    })

    it('should throw NOT_FOUND when the target id does not exist', async () => {
      let err: unknown
      try {
        pinService.reorder(PIN_ID_MISSING, { position: 'first' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('reorderBatch', () => {
    it('should apply multi-move atomically within one entityType', async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const b = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const c = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_3 })
      const d = pinService.pin({ entityType: 'session', entityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4' })

      pinService.reorderBatch([
        { id: d.id, anchor: { position: 'first' } },
        { id: a.id, anchor: { position: 'last' } }
      ])

      const ids = pinService.listByEntityType('session').map((p) => p.id)
      expect(ids).toEqual([d.id, b.id, c.id, a.id])
    })

    it('should reject a batch spanning multiple entityTypes with VALIDATION_ERROR', async () => {
      const session = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const agent = pinService.pin({ entityType: 'agent', entityId: ENTITY_ID_1 })

      let err: unknown
      try {
        pinService.reorderBatch([
          { id: session.id, anchor: { position: 'first' } },
          { id: agent.id, anchor: { position: 'first' } }
        ])
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.VALIDATION_ERROR })
    })

    it('should throw NOT_FOUND when any move id is unknown', async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      let err: unknown
      try {
        pinService.reorderBatch([
          { id: a.id, anchor: { position: 'last' } },
          { id: PIN_ID_MISSING, anchor: { position: 'first' } }
        ])
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('purgeForEntityTx', () => {
    it('should delete only pins targeting the specified (entityType, entityId)', async () => {
      const target = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const siblingSameType = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const sameIdOtherType = pinService.pin({ entityType: 'agent', entityId: ENTITY_ID_1 })

      pinService.purgeForEntityTx(dbh.db, 'session', ENTITY_ID_1)

      const rows = await dbh.db.select().from(pinTable)
      const remainingIds = rows.map((r) => r.id).sort()
      expect(remainingIds).toEqual([siblingSameType.id, sameIdOtherType.id].sort())
      expect(rows.find((r) => r.id === target.id)).toBeUndefined()
    })

    it('should not mutate neighbor orderKeys within the same entityType', async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const b = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const c = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_3 })

      pinService.purgeForEntityTx(dbh.db, 'session', b.entityId)

      const remaining = pinService.listByEntityType('session')
      expect(remaining.map((p) => p.id)).toEqual([a.id, c.id])
      expect(remaining[0].orderKey).toBe(a.orderKey)
      expect(remaining[1].orderKey).toBe(c.orderKey)
    })

    it('should be a no-op when no matching pin exists', async () => {
      const existing = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      expect(pinService.purgeForEntityTx(dbh.db, 'agent', ENTITY_ID_1)).toBeUndefined()

      const rows = await dbh.db.select().from(pinTable)
      expect(rows.map((r) => r.id)).toEqual([existing.id])
    })
  })

  it('publishes a conservative pin membership effect for caller-owned purge transactions', () => {
    pinService.notifyPurged()

    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([{ endpoint: '/pins', kind: 'membership' }])
  })

  describe('purgeForEntitiesTx', () => {
    it('should be a no-op when entityIds is empty', async () => {
      const seeded = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })

      expect(pinService.purgeForEntitiesTx(dbh.db, 'session', [])).toBeUndefined()

      const rows = await dbh.db.select().from(pinTable)
      expect(rows.map((r) => r.id)).toEqual([seeded.id])
    })

    it('should be equivalent to purgeForEntityTx for a single id', async () => {
      const target = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const sibling = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })

      pinService.purgeForEntitiesTx(dbh.db, 'session', [target.entityId])

      const rows = await dbh.db.select().from(pinTable)
      expect(rows.map((r) => r.id)).toEqual([sibling.id])
    })

    it('should bulk-delete only the listed ids and leave other entityTypes alone', async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const b = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const c = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_3 })
      const sameIdOtherType = pinService.pin({ entityType: 'agent', entityId: ENTITY_ID_1 })

      pinService.purgeForEntitiesTx(dbh.db, 'session', [a.entityId, b.entityId])

      const rows = await dbh.db.select().from(pinTable)
      const remainingIds = rows.map((r) => r.id).sort()
      expect(remainingIds).toEqual([c.id, sameIdOtherType.id].sort())
    })

    it('should not mutate neighbor orderKeys for survivors within the same entityType', async () => {
      const a = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      const b = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })
      const c = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_3 })

      pinService.purgeForEntitiesTx(dbh.db, 'session', [b.entityId])

      const remaining = pinService.listByEntityType('session')
      expect(remaining.map((p) => p.id)).toEqual([a.id, c.id])
      expect(remaining[0].orderKey).toBe(a.orderKey)
      expect(remaining[1].orderKey).toBe(c.orderKey)
    })
  })

  describe('onPinsChanged', () => {
    it('emits membership and order events for pin, unpin, reorder, and reorderBatch without firing on idempotent repeat pins', () => {
      const events: Array<{ kind: 'membership' | 'order'; entityType: string; entityIds: readonly string[] }> = []
      const sub = pinService.onPinsChanged((event) => events.push(event))

      try {
        const first = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
        // Repeat pin is idempotent and must not fire another event.
        pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
        const second = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_2 })

        pinService.reorder(second.id, { before: first.id })
        pinService.reorderBatch([{ id: first.id, anchor: { before: second.id } }])
        pinService.unpin(first.id)

        expect(events).toEqual([
          { kind: 'membership', entityType: 'session', entityIds: [ENTITY_ID_1] },
          { kind: 'membership', entityType: 'session', entityIds: [ENTITY_ID_2] },
          { kind: 'order', entityType: 'session', entityIds: [ENTITY_ID_2] },
          { kind: 'order', entityType: 'session', entityIds: [ENTITY_ID_1] },
          { kind: 'membership', entityType: 'session', entityIds: [ENTITY_ID_1] }
        ])
      } finally {
        sub.dispose()
      }
    })
  })

  describe('unpinByEntity, batch lookup, and onPinChanged', () => {
    it('unpins idempotently by (entityType, entityId) and emits read-model and onPinChanged events', () => {
      const events: Array<{ entityType: string; entityId: string; pinned: boolean }> = []
      const sub = pinService.onPinChanged((event) => events.push(event))
      try {
        const created = pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
        // Repeat pin is idempotent and must not emit a duplicate event.
        pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
        expect(events).toEqual([{ entityType: 'session', entityId: ENTITY_ID_1, pinned: true }])

        notifyDataApiDataChangeMock.mockClear()
        expect(pinService.unpinByEntity('session', ENTITY_ID_1)).toBe(true)
        expect(pinService.isPinned('session', ENTITY_ID_1)).toBe(false)
        expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
          { endpoint: '/pins', kind: 'membership', entityIds: [created.id] },
          { endpoint: '/pins/:id', entityIds: [created.id] },
          { endpoint: '/agent-sessions', kind: 'membership', dimension: 'pinned', entityIds: [ENTITY_ID_1] }
        ])
        expect(events).toEqual([
          { entityType: 'session', entityId: ENTITY_ID_1, pinned: true },
          { entityType: 'session', entityId: ENTITY_ID_1, pinned: false }
        ])

        notifyDataApiDataChangeMock.mockClear()
        expect(pinService.unpinByEntity('session', ENTITY_ID_1)).toBe(false)
        expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
        expect(events).toHaveLength(2)
      } finally {
        sub.dispose()
      }
    })

    it('batch-checks pinned entity IDs scoped by entityType', () => {
      pinService.pin({ entityType: 'session', entityId: ENTITY_ID_1 })
      pinService.pin({ entityType: 'session', entityId: ENTITY_ID_3 })
      pinService.pin({ entityType: 'agent', entityId: ENTITY_ID_2 })

      expect(pinService.getPinnedEntityIds('session', [])).toEqual(new Set())
      expect(pinService.getPinnedEntityIds('session', [ENTITY_ID_1, ENTITY_ID_2, ENTITY_ID_3, ENTITY_ID_1])).toEqual(
        new Set([ENTITY_ID_1, ENTITY_ID_3])
      )
      expect(pinService.isPinned('session', ENTITY_ID_1)).toBe(true)
      expect(pinService.isPinned('session', ENTITY_ID_2)).toBe(false)
    })
  })
})
