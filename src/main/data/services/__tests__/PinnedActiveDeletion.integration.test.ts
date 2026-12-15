import '@data/services/AgentSessionMessageService'
import { insertAgentSessionMessages, seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { pinTable } from '@data/db/schemas/pin'
import { agentService } from '@data/services/AgentService'
import { attachAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { ErrorCode } from '@shared/data/api/errors'

const ACTIVE_MESSAGE = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d201'
const OTHER_MESSAGE = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d202'
const ARCHIVED_MESSAGE = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d203'

describe('pinned active permanent deletion', () => {
  const dbh = setupTestDatabase()

  function seedConversations(): void {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent',
        type: 'claude-code',
        name: 'Agent',
        instructions: '',
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({
        id: 'workspace',
        type: 'user',
        name: 'Workspace',
        path: '/tmp/pinned-active-deletion',
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values([
        { id: 'active-session', agentId: 'agent', workspaceId: 'workspace', name: 'Active session', orderKey: 'a0' },
        { id: 'other-session', agentId: 'agent', workspaceId: 'workspace', name: 'Other session', orderKey: 'a1' },
        {
          id: 'archived-session',
          agentId: 'agent',
          workspaceId: 'workspace',
          name: 'Archived session',
          orderKey: 'a2',
          deletedAt: 123
        },
        { id: 'unrelated-session', workspaceId: 'workspace', name: 'Unrelated session', orderKey: 'a3' }
      ])
      .run()
    insertAgentSessionMessages(dbh.db, [
      {
        id: ACTIVE_MESSAGE,
        sessionId: 'active-session',
        parentId: seedSessionRoot(dbh.db, 'active-session'),
        role: 'user',
        data: { parts: [{ type: 'text', text: 'active session body' }] },
        status: 'success'
      },
      {
        id: OTHER_MESSAGE,
        sessionId: 'other-session',
        parentId: seedSessionRoot(dbh.db, 'other-session'),
        role: 'user',
        data: { parts: [{ type: 'text', text: 'other session body' }] },
        status: 'success'
      },
      {
        id: ARCHIVED_MESSAGE,
        sessionId: 'archived-session',
        parentId: seedSessionRoot(dbh.db, 'archived-session'),
        role: 'user',
        data: { parts: [{ type: 'text', text: 'archived session body' }] },
        status: 'success'
      }
    ])
  }

  function pin(entityType: 'agent' | 'session', entityId: string): void {
    dbh.db
      .insert(pinTable)
      .values({ entityType, entityId, orderKey: `pin-${entityId}` })
      .run()
  }

  function sessionIds(): string[] {
    return dbh.db
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .all()
      .map((row) => row.id)
      .sort()
  }

  it('rejects a session pinned after selection and leaves the session, message, and pin', () => {
    seedConversations()
    expect(agentSessionService.getById('active-session').id).toBe('active-session')
    pin('session', 'active-session')

    expect(() =>
      agentSessionService.deleteByIdsWithImpact(['active-session'], { permanent: true, targetState: 'active' })
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.INVALID_OPERATION,
        details: { operation: 'delete pinned session', reason: 'active-session' }
      })
    )

    expect(sessionIds()).toEqual(['active-session', 'archived-session', 'other-session', 'unrelated-session'])
    expect(
      attachAgentSessionMessagePartsTx(
        dbh.db,
        dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, ACTIVE_MESSAGE)).all()
      )[0]?.data
    ).toMatchObject({ parts: [{ type: 'text', text: 'active session body' }] })
    expect(dbh.db.select({ entityId: pinTable.entityId }).from(pinTable).all()).toEqual([
      { entityId: 'active-session' }
    ])
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(1)
  })

  it('rejects a mixed active session batch without deleting the unpinned session', () => {
    seedConversations()
    pin('session', 'active-session')

    expect(() =>
      agentSessionService.deleteByIdsWithImpact(['other-session', 'active-session'], {
        permanent: true,
        targetState: 'active'
      })
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.INVALID_OPERATION,
        details: { operation: 'delete pinned session', reason: 'active-session' }
      })
    )

    expect(sessionIds()).toHaveLength(4)
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, OTHER_MESSAGE)).get()?.id
    ).toBe(OTHER_MESSAGE)
  })

  it('permanently deletes an unpinned active session and ignores a pin on a non-active id', () => {
    seedConversations()
    pin('session', 'archived-session')
    pin('session', 'missing-session')
    pin('agent', 'active-session')

    expect(
      agentSessionService.deleteByIdsWithImpact(['active-session', 'missing-session', 'archived-session'], {
        permanent: true,
        targetState: 'active'
      }).deletedIds
    ).toEqual(['active-session'])

    expect(sessionIds()).toEqual(['archived-session', 'other-session', 'unrelated-session'])
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, 'active-session'))
        .all()
    ).toEqual([])
    expect(
      attachAgentSessionMessagePartsTx(
        dbh.db,
        dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, ARCHIVED_MESSAGE)).all()
      )[0]?.data
    ).toMatchObject({ parts: [{ type: 'text', text: 'archived session body' }] })
    expect(
      dbh.db
        .select({ entityId: pinTable.entityId })
        .from(pinTable)
        .all()
        .map((row) => row.entityId)
        .sort()
    ).toEqual(['active-session', 'archived-session', 'missing-session'])
  })

  it('purges a pinned session that is already in the recycle bin', () => {
    seedConversations()
    pin('session', 'archived-session')
    pin('session', 'active-session')

    expect(
      agentSessionService.deleteByIdsWithImpact(['archived-session', 'active-session'], { permanent: true }).deletedIds
    ).toEqual(['archived-session'])

    expect(agentSessionService.getById('active-session').deletedAt).toBeUndefined()
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, 'archived-session'))
        .all()
    ).toEqual([])
    expect(dbh.db.select({ entityId: pinTable.entityId }).from(pinTable).all()).toEqual([
      { entityId: 'active-session' }
    ])
  })

  it('deletes pinned active and archived sessions when agent deletion explicitly deletes children', () => {
    seedConversations()
    pin('session', 'active-session')
    pin('session', 'archived-session')
    pin('session', 'other-session')

    const impact = application.get('DbService').withWriteTx((tx) =>
      agentService.deleteAgentStateTx(tx, 'agent', {
        deleteSessions: true,
        permanent: true,
        targetState: 'active'
      })
    )

    expect(impact.deleted).toBe(true)
    expect(impact.deletedSessionIds?.sort()).toEqual(['active-session', 'archived-session', 'other-session'])
    expect(sessionIds()).toEqual(['unrelated-session'])
    expect(dbh.db.select().from(agentTable).all()).toEqual([])
    expect(dbh.db.select().from(agentSessionMessageTable).all()).toEqual([])
    expect(dbh.db.select().from(pinTable).all()).toEqual([])
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(1)
  })
})
