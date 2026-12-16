import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { assistantTable } from '@data/db/schemas/assistant'
import { groupTable } from '@data/db/schemas/group'
import { topicTable } from '@data/db/schemas/topic'
import { groupService } from '@data/services/GroupService'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

const GROUP_ID_MISSING = '11111111-1111-4111-8111-111111111111'

describe('GroupService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
  })

  describe('create', () => {
    it('should create a group with an auto-assigned orderKey', async () => {
      const result = groupService.create({ entityType: 'topic', name: 'Research' })

      expect(result).toMatchObject({ entityType: 'topic', name: 'Research' })
      expect(typeof result.orderKey).toBe('string')
      expect(result.orderKey.length).toBeGreaterThan(0)

      const [row] = await dbh.db.select().from(groupTable).where(eq(groupTable.id, result.id))
      expect(row).toMatchObject({ name: 'Research', entityType: 'topic', orderKey: result.orderKey })
    })

    it('should create knowledge groups', async () => {
      const result = groupService.create({ entityType: 'knowledge', name: 'Knowledge Group' })

      expect(result).toMatchObject({ entityType: 'knowledge', name: 'Knowledge Group' })
    })
  })

  describe('listByEntityType', () => {
    it('should return groups ordered by orderKey, scoped to the requested entityType', async () => {
      const topicA = groupService.create({ entityType: 'topic', name: 'A' })
      const topicB = groupService.create({ entityType: 'topic', name: 'B' })
      groupService.create({ entityType: 'assistant', name: 'assistant-only' })

      const topics = groupService.listByEntityType('topic')
      expect(topics.map((g) => g.id)).toEqual([topicA.id, topicB.id])
    })

    it('should return an empty array when no groups exist for the entityType', () => {
      expect(groupService.listByEntityType('assistant')).toEqual([])
    })

    it('should list groups for the knowledge entityType', () => {
      const knowledgeGroup = groupService.create({ entityType: 'knowledge', name: 'Knowledge Group' })
      groupService.create({ entityType: 'topic', name: 'Topic Group' })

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
      const result = dbh.db.transaction((tx) => groupService.findOrCreateByNameTx(tx, 'assistant', 'work'))

      expect(result).toMatchObject({ entityType: 'assistant', name: 'work' })
      expect(groupService.listByEntityType('assistant')).toEqual([result])
    })

    it('reuses the first exact-name group in display order when duplicates already exist', () => {
      const first = groupService.create({ entityType: 'assistant', name: 'work' })
      groupService.create({ entityType: 'assistant', name: 'work' })
      groupService.create({ entityType: 'topic', name: 'work' })

      const result = dbh.db.transaction((tx) => groupService.findOrCreateByNameTx(tx, 'assistant', 'work'))

      expect(result.id).toBe(first.id)
      expect(groupService.listByEntityType('assistant')).toHaveLength(2)
    })
  })

  describe('update', () => {
    it('should update the name of an existing group', async () => {
      const created = groupService.create({ entityType: 'topic', name: 'Old' })

      const updated = groupService.update(created.id, { name: 'New' })

      expect(updated).toMatchObject({ id: created.id, name: 'New', entityType: 'topic' })
    })

    it('should return the current row for an empty update payload', async () => {
      const created = groupService.create({ entityType: 'topic', name: 'Unchanged' })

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
      const a = groupService.create({ entityType: 'topic', name: 'A' })
      const b = groupService.create({ entityType: 'topic', name: 'B' })
      const c = groupService.create({ entityType: 'topic', name: 'C' })

      groupService.reorder(c.id, { position: 'first' })

      const ids = groupService.listByEntityType('topic').map((g) => g.id)
      expect(ids).toEqual([c.id, a.id, b.id])
    })

    it('should move a group to before an anchor', async () => {
      const a = groupService.create({ entityType: 'topic', name: 'A' })
      const b = groupService.create({ entityType: 'topic', name: 'B' })
      const c = groupService.create({ entityType: 'topic', name: 'C' })

      groupService.reorder(c.id, { before: b.id })

      const ids = groupService.listByEntityType('topic').map((g) => g.id)
      expect(ids).toEqual([a.id, c.id, b.id])
    })

    it('should move a group to after an anchor', async () => {
      const a = groupService.create({ entityType: 'topic', name: 'A' })
      const b = groupService.create({ entityType: 'topic', name: 'B' })
      const c = groupService.create({ entityType: 'topic', name: 'C' })

      groupService.reorder(a.id, { after: b.id })

      const ids = groupService.listByEntityType('topic').map((g) => g.id)
      expect(ids).toEqual([b.id, a.id, c.id])
    })

    it("should move a group to the last position via { position: 'last' }", async () => {
      const a = groupService.create({ entityType: 'topic', name: 'A' })
      const b = groupService.create({ entityType: 'topic', name: 'B' })
      const c = groupService.create({ entityType: 'topic', name: 'C' })

      groupService.reorder(a.id, { position: 'last' })

      const ids = groupService.listByEntityType('topic').map((g) => g.id)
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
      const a = groupService.create({ entityType: 'topic', name: 'A' })
      const b = groupService.create({ entityType: 'topic', name: 'B' })
      const c = groupService.create({ entityType: 'topic', name: 'C' })
      const d = groupService.create({ entityType: 'topic', name: 'D' })

      groupService.reorderBatch([
        { id: d.id, anchor: { position: 'first' } },
        { id: a.id, anchor: { position: 'last' } }
      ])

      const ids = groupService.listByEntityType('topic').map((g) => g.id)
      expect(ids).toEqual([d.id, b.id, c.id, a.id])
    })

    it('should reject a batch spanning multiple entityTypes with VALIDATION_ERROR', () => {
      const topic = groupService.create({ entityType: 'topic', name: 'topic-group' })
      const assistant = groupService.create({ entityType: 'assistant', name: 'assistant-group' })

      let err: unknown
      try {
        groupService.reorderBatch([
          { id: topic.id, anchor: { position: 'first' } },
          { id: assistant.id, anchor: { position: 'first' } }
        ])
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.VALIDATION_ERROR })
    })

    it('should throw NOT_FOUND when any move id is unknown', () => {
      const a = groupService.create({ entityType: 'topic', name: 'A' })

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

  describe('assistant folder tree', () => {
    const add = (name: string, parentId?: string) => groupService.create({ entityType: 'assistant', name, parentId })

    it('moves a populated folder between parents, anchors sibling order, and reorders without losing membership', () => {
      const from = add('From')
      const to = add('To')
      const branch = add('Branch', from.id)
      const child = add('Leaf', branch.id)
      const sibling = add('Sibling', to.id)
      dbh.db
        .insert(assistantTable)
        .values({
          id: 'member',
          name: 'Member',
          emoji: '🌟',
          groupId: child.id,
          settings: DEFAULT_ASSISTANT_SETTINGS,
          orderKey: 'a0'
        })
        .run()
      const moved = groupService.moveAssistantGroup(branch.id, { parentId: to.id, anchor: { before: sibling.id } })
      expect(moved.parentId).toBe(to.id)
      const children = () => groupService.listByEntityType('assistant').filter(({ parentId }) => parentId === to.id)
      expect(children().map(({ id }) => id)).toEqual([branch.id, sibling.id])
      expect(groupService.getById(child.id).parentId).toBe(branch.id)
      expect(dbh.db.select().from(assistantTable).where(eq(assistantTable.id, 'member')).get()?.groupId).toBe(child.id)
      groupService.reorder(branch.id, { after: sibling.id })
      expect(children().map(({ id }) => id)).toEqual([sibling.id, branch.id])
      expect(groupService.moveAssistantGroup(branch.id, { parentId: null }).parentId).toBeNull()
    })

    it('rejects cross-type, absent, self, descendant, and cross-parent anchors without changing order or ancestry', () => {
      const root = add('Root')
      const branch = add('Branch', root.id)
      const leaf = add('Leaf', branch.id)
      const topic = groupService.create({ entityType: 'topic', name: 'Topic' })
      const before = groupService.listByEntityType('assistant')
      const rejects = (action: () => unknown) =>
        expect(action).toThrow(expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }))
      for (const parentId of [GROUP_ID_MISSING, topic.id, root.id, leaf.id]) {
        rejects(() => groupService.moveAssistantGroup(root.id, { parentId }))
      }
      rejects(() => groupService.reorder(root.id, { after: leaf.id }))
      rejects(() => groupService.create({ entityType: 'topic', name: 'Invalid', parentId: root.id }))
      rejects(() => groupService.moveAssistantGroup(branch.id, { parentId: null, anchor: { after: leaf.id } }))
      expect(groupService.listByEntityType('assistant')).toEqual(before)
    })

    it('promotes direct children and members on nested deletion while preserving conversation ownership and child order', () => {
      const root = add('Root')
      const branch = add('Branch', root.id)
      const first = add('First', branch.id)
      const second = add('Second', branch.id)
      const leaf = add('Leaf', first.id)
      dbh.db
        .insert(assistantTable)
        .values({
          id: 'member',
          name: 'Member',
          emoji: '🌟',
          groupId: branch.id,
          settings: DEFAULT_ASSISTANT_SETTINGS,
          orderKey: 'a0'
        })
        .run()
      dbh.db.insert(topicTable).values({ id: 'history', name: 'History', assistantId: 'member', orderKey: 'a0' }).run()
      notifyDataApiDataChangeMock.mockClear()
      groupService.delete(branch.id)
      expect(
        groupService
          .listByEntityType('assistant')
          .filter(({ parentId }) => parentId === root.id)
          .map(({ id }) => id)
      ).toEqual([first.id, second.id])
      expect(groupService.getById(leaf.id).parentId).toBe(first.id)
      expect(dbh.db.select().from(assistantTable).where(eq(assistantTable.id, 'member')).get()?.groupId).toBe(root.id)
      expect(dbh.db.select().from(topicTable).where(eq(topicTable.id, 'history')).get()?.assistantId).toBe('member')
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            endpoint: '/groups',
            entityIds: expect.arrayContaining([branch.id, first.id, second.id])
          }),
          expect.objectContaining({ endpoint: '/assistants', entityIds: ['member'] })
        ])
      )
    })

    it('does not attach legacy name-based imports to a nested folder', () => {
      const parent = add('Parent')
      const nested = add('Shared name', parent.id)
      const imported = dbh.db.transaction((tx) => groupService.findOrCreateByNameTx(tx, 'assistant', 'Shared name'))
      expect(imported.id).not.toBe(nested.id)
      expect(imported.parentId).toBeNull()
    })
  })

  describe('delete', () => {
    it('should clear the groupId of referenced assistants', async () => {
      const group = groupService.create({ entityType: 'assistant', name: 'Assistant Group' })
      await dbh.db.insert(assistantTable).values({
        id: 'assistant-1',
        name: 'Assistant',
        emoji: '🌟',
        groupId: group.id,
        settings: DEFAULT_ASSISTANT_SETTINGS,
        orderKey: 'a0'
      })

      groupService.delete(group.id)

      const [assistant] = await dbh.db
        .select({ groupId: assistantTable.groupId })
        .from(assistantTable)
        .where(eq(assistantTable.id, 'assistant-1'))
      expect(assistant.groupId).toBeNull()
    })

    it('should clear the groupId of referenced topics without deleting them', async () => {
      const group = groupService.create({ entityType: 'topic', name: 'Topic Group' })
      await dbh.db.insert(topicTable).values({
        id: 'topic-grouped-1',
        name: 'Grouped Topic',
        groupId: group.id,
        orderKey: 'a0'
      })

      groupService.delete(group.id)

      const [topic] = await dbh.db
        .select({ id: topicTable.id, groupId: topicTable.groupId })
        .from(topicTable)
        .where(eq(topicTable.id, 'topic-grouped-1'))
      expect(topic).toEqual({ id: 'topic-grouped-1', groupId: null })
      expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
        { endpoint: '/groups', kind: 'membership', entityIds: [group.id] },
        { endpoint: '/groups/:id', entityIds: [group.id] },
        { endpoint: '/topics', kind: 'projection', entityIds: ['topic-grouped-1'] },
        { endpoint: '/topics/:id', entityIds: ['topic-grouped-1'] }
      ])
    })

    it('publishes list projection without empty by-id effects when deleting an empty topic group', () => {
      const group = groupService.create({ entityType: 'topic', name: 'Empty Topic Group' })
      notifyDataApiDataChangeMock.mockClear()

      groupService.delete(group.id)

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        { endpoint: '/groups', kind: 'membership', entityIds: [group.id] },
        { endpoint: '/groups/:id', entityIds: [group.id] },
        { endpoint: '/topics', kind: 'projection' }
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
      const a = groupService.create({ entityType: 'topic', name: 'A' })
      const b = groupService.create({ entityType: 'topic', name: 'B' })
      const c = groupService.create({ entityType: 'topic', name: 'C' })

      groupService.delete(b.id)

      const remaining = groupService.listByEntityType('topic')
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
