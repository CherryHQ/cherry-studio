import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { groupTable } from '@data/db/schemas/group'
import { groupService } from '@data/services/GroupService'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'

const GROUP_ID_MISSING = '11111111-1111-4111-8111-111111111111'

describe('GroupService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
  })

  describe('create', () => {
    it('should create a group with an auto-assigned orderKey', async () => {
      const result = groupService.create({ entityType: 'session', name: 'Research' })

      expect(result).toMatchObject({ entityType: 'session', name: 'Research' })
      expect(typeof result.orderKey).toBe('string')
      expect(result.orderKey.length).toBeGreaterThan(0)

      const [row] = await dbh.db.select().from(groupTable).where(eq(groupTable.id, result.id))
      expect(row).toMatchObject({ name: 'Research', entityType: 'session', orderKey: result.orderKey })
    })

    it('should create knowledge groups', async () => {
      const result = groupService.create({ entityType: 'knowledge', name: 'Knowledge Group' })

      expect(result).toMatchObject({ entityType: 'knowledge', name: 'Knowledge Group' })
    })
  })

  describe('listByEntityType', () => {
    it('should return groups ordered by orderKey, scoped to the requested entityType', async () => {
      const sessionA = groupService.create({ entityType: 'session', name: 'A' })
      const sessionB = groupService.create({ entityType: 'session', name: 'B' })
      groupService.create({ entityType: 'agent', name: 'agent-only' })

      const sessions = groupService.listByEntityType('session')
      expect(sessions.map((g) => g.id)).toEqual([sessionA.id, sessionB.id])
    })

    it('should return an empty array when no groups exist for the entityType', () => {
      expect(groupService.listByEntityType('agent')).toEqual([])
    })

    it('should list groups for the knowledge entityType', () => {
      const knowledgeGroup = groupService.create({ entityType: 'knowledge', name: 'Knowledge Group' })
      groupService.create({ entityType: 'session', name: 'Session Group' })

      expect(groupService.listByEntityType('knowledge')).toEqual([knowledgeGroup])
    })
  })

  describe('getById', () => {
    it('should throw NOT_FOUND when the group does not exist', () => {
      let err: unknown
      try {
        groupService.getById(GROUP_ID_MISSING)
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(DataApiError)
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('findByIdTx', () => {
    it('should return a group through a caller transaction', async () => {
      const created = groupService.create({ entityType: 'knowledge', name: 'Knowledge Group' })

      const result = dbh.db.transaction((tx) => groupService.findByIdTx(tx, created.id))

      expect(result).toEqual(created)
    })

    it('should return null when the group does not exist', () => {
      expect(groupService.findByIdTx(dbh.db, GROUP_ID_MISSING)).toBeNull()
    })
  })

  describe('findOrCreateByNameTx', () => {
    it('creates a missing group inside the caller transaction', () => {
      const result = dbh.db.transaction((tx) => groupService.findOrCreateByNameTx(tx, 'agent', 'work'))

      expect(result).toMatchObject({ entityType: 'agent', name: 'work' })
      expect(groupService.listByEntityType('agent')).toEqual([result])
    })

    it('reuses the first exact-name group in display order when duplicates already exist', () => {
      const first = groupService.create({ entityType: 'agent', name: 'work' })
      groupService.create({ entityType: 'agent', name: 'work' })
      groupService.create({ entityType: 'session', name: 'work' })

      const result = dbh.db.transaction((tx) => groupService.findOrCreateByNameTx(tx, 'agent', 'work'))

      expect(result.id).toBe(first.id)
      expect(groupService.listByEntityType('agent')).toHaveLength(2)
    })
  })

  describe('update', () => {
    it('should update the name of an existing group', async () => {
      const created = groupService.create({ entityType: 'session', name: 'Old' })

      const updated = groupService.update(created.id, { name: 'New' })

      expect(updated).toMatchObject({ id: created.id, name: 'New', entityType: 'session' })
    })

    it('should return the current row for an empty update payload', async () => {
      const created = groupService.create({ entityType: 'session', name: 'Unchanged' })

      const result = groupService.update(created.id, {})

      expect(result).toMatchObject({ id: created.id, name: 'Unchanged' })
    })

    it('should throw NOT_FOUND when the group does not exist', () => {
      let err: unknown
      try {
        groupService.update(GROUP_ID_MISSING, { name: 'x' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('reorder', () => {
    it("should move a group to the first position via { position: 'first' }", async () => {
      const a = groupService.create({ entityType: 'session', name: 'A' })
      const b = groupService.create({ entityType: 'session', name: 'B' })
      const c = groupService.create({ entityType: 'session', name: 'C' })

      groupService.reorder(c.id, { position: 'first' })

      const ids = groupService.listByEntityType('session').map((g) => g.id)
      expect(ids).toEqual([c.id, a.id, b.id])
    })

    it('should move a group to before an anchor', async () => {
      const a = groupService.create({ entityType: 'session', name: 'A' })
      const b = groupService.create({ entityType: 'session', name: 'B' })
      const c = groupService.create({ entityType: 'session', name: 'C' })

      groupService.reorder(c.id, { before: b.id })

      const ids = groupService.listByEntityType('session').map((g) => g.id)
      expect(ids).toEqual([a.id, c.id, b.id])
    })

    it('should move a group to after an anchor', async () => {
      const a = groupService.create({ entityType: 'session', name: 'A' })
      const b = groupService.create({ entityType: 'session', name: 'B' })
      const c = groupService.create({ entityType: 'session', name: 'C' })

      groupService.reorder(a.id, { after: b.id })

      const ids = groupService.listByEntityType('session').map((g) => g.id)
      expect(ids).toEqual([b.id, a.id, c.id])
    })

    it("should move a group to the last position via { position: 'last' }", async () => {
      const a = groupService.create({ entityType: 'session', name: 'A' })
      const b = groupService.create({ entityType: 'session', name: 'B' })
      const c = groupService.create({ entityType: 'session', name: 'C' })

      groupService.reorder(a.id, { position: 'last' })

      const ids = groupService.listByEntityType('session').map((g) => g.id)
      expect(ids).toEqual([b.id, c.id, a.id])
    })

    it('should throw NOT_FOUND when the target id does not exist', () => {
      let err: unknown
      try {
        groupService.reorder(GROUP_ID_MISSING, { position: 'first' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('reorderBatch', () => {
    it('should apply multi-move atomically within one entityType', async () => {
      const a = groupService.create({ entityType: 'session', name: 'A' })
      const b = groupService.create({ entityType: 'session', name: 'B' })
      const c = groupService.create({ entityType: 'session', name: 'C' })
      const d = groupService.create({ entityType: 'session', name: 'D' })

      groupService.reorderBatch([
        { id: d.id, anchor: { position: 'first' } },
        { id: a.id, anchor: { position: 'last' } }
      ])

      const ids = groupService.listByEntityType('session').map((g) => g.id)
      expect(ids).toEqual([d.id, b.id, c.id, a.id])
    })

    it('should reject a batch spanning multiple entityTypes with VALIDATION_ERROR', () => {
      const session = groupService.create({ entityType: 'session', name: 'session-group' })
      const agent = groupService.create({ entityType: 'agent', name: 'agent-group' })

      let err: unknown
      try {
        groupService.reorderBatch([
          { id: session.id, anchor: { position: 'first' } },
          { id: agent.id, anchor: { position: 'first' } }
        ])
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.VALIDATION_ERROR })
    })

    it('should throw NOT_FOUND when any move id is unknown', () => {
      const a = groupService.create({ entityType: 'session', name: 'A' })

      let err: unknown
      try {
        groupService.reorderBatch([
          { id: a.id, anchor: { position: 'last' } },
          { id: GROUP_ID_MISSING, anchor: { position: 'first' } }
        ])
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('delete', () => {
    it('should clear the groupId of referenced agents', async () => {
      const group = groupService.create({ entityType: 'agent', name: 'Agent Group' })
      await dbh.db.insert(agentTable).values({
        id: 'agent-1',
        type: 'default',
        name: 'Agent',
        instructions: '',
        groupId: group.id,
        orderKey: 'a0'
      })

      groupService.delete(group.id)

      const [agent] = await dbh.db
        .select({ groupId: agentTable.groupId })
        .from(agentTable)
        .where(eq(agentTable.id, 'agent-1'))
      expect(agent.groupId).toBeNull()
    })

    it('publishes list projection without empty by-id effects when deleting an empty session group', () => {
      const group = groupService.create({ entityType: 'session', name: 'Empty Session Group' })
      notifyDataApiDataChangeMock.mockClear()

      groupService.delete(group.id)

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/groups', kind: 'membership', entityIds: [group.id] },
        { endpoint: '/groups/:id', entityIds: [group.id] },
        { endpoint: '/agent-sessions', kind: 'projection' }
      ])
    })

    it('should clear the groupId of referenced agent sessions without deleting them', async () => {
      const group = groupService.create({ entityType: 'session', name: 'Session Group' })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'ws-group-delete',
        path: '/tmp/ws-group-delete',
        name: 'WS',
        orderKey: 'a0'
      })
      await dbh.db.insert(agentSessionTable).values({
        id: 'session-grouped-1',
        workspaceId: 'ws-group-delete',
        name: 'Grouped Session',
        groupId: group.id,
        orderKey: 'a0'
      })

      groupService.delete(group.id)

      const [session] = await dbh.db
        .select({ id: agentSessionTable.id, groupId: agentSessionTable.groupId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, 'session-grouped-1'))
      expect(session).toEqual({ id: 'session-grouped-1', groupId: null })
      expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
        { endpoint: '/groups', kind: 'membership', entityIds: [group.id] },
        { endpoint: '/groups/:id', entityIds: [group.id] },
        { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['session-grouped-1'] },
        { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-grouped-1'] }
      ])
    })

    it('should not change orderKeys of sibling groups after a deletion', async () => {
      const a = groupService.create({ entityType: 'session', name: 'A' })
      const b = groupService.create({ entityType: 'session', name: 'B' })
      const c = groupService.create({ entityType: 'session', name: 'C' })

      groupService.delete(b.id)

      const remaining = groupService.listByEntityType('session')
      expect(remaining.map((g) => g.id)).toEqual([a.id, c.id])
      expect(remaining[0].orderKey).toBe(a.orderKey)
      expect(remaining[1].orderKey).toBe(c.orderKey)
    })

    it('should throw NOT_FOUND when the group does not exist', () => {
      let err: unknown
      try {
        groupService.delete(GROUP_ID_MISSING)
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })
})
