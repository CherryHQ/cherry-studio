import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import '../AgentSessionMessageService'
import { agentSessionService as sessions } from '../AgentSessionService'
import { agentWorkspaceService } from '../AgentWorkspaceService'

// AC9: a system workspace several root sessions reference survives every deletion path until its last reference.
describe('shared system workspaces', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-1', type: 'claude-code', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
  })

  /** A bound conversation and a run session that references its system workspace. */
  function seedSharedPair(): { bound: AgentSessionEntity; run: AgentSessionEntity } {
    const bound = sessions.create({ agentId: 'agent-1', name: 'Bound', workspace: { type: 'system' } })
    const run = sessions.create({ agentId: 'agent-1', name: 'Run', workspace: { type: 'system' } }, 'background')
    dbh.db
      .update(agentSessionTable)
      .set({ workspaceId: bound.workspaceId })
      .where(eq(agentSessionTable.id, run.id))
      .run()
    dbh.db.delete(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, run.workspaceId)).run()
    return { bound, run: sessions.getById(run.id) }
  }

  function workspaceExists(id: string): boolean {
    return dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, id)).all().length > 0
  }

  function sessionIds(): string[] {
    return dbh.db
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .all()
      .map((row) => row.id)
      .sort()
  }

  function trash(ids: string[]): string[][] {
    const hook = vi.fn()
    sessions.deleteByIdsWithImpact(ids, { onArchivedSystemWorkspacesTx: hook })
    return hook.mock.calls.map(([, archived]) => archived)
  }

  // Catches the workspace row cascade deleting the bound conversation along with a deleted run session.
  it('keeps the shared workspace and the other session when either is permanently deleted', () => {
    const { bound, run } = seedSharedPair()

    const first = sessions.deleteByIdsWithImpact([run.id], { permanent: true, targetState: 'active' })

    expect(first).toMatchObject({ deletedIds: [run.id], purgedSystemWorkspacePaths: [] })
    expect(sessionIds()).toEqual([bound.id])
    expect(workspaceExists(bound.workspaceId)).toBe(true)

    const last = sessions.deleteByIdsWithImpact([bound.id], { permanent: true, targetState: 'active' })

    expect(last).toMatchObject({ deletedIds: [bound.id], purgedSystemWorkspacePaths: [bound.workspace.path] })
    expect(workspaceExists(bound.workspaceId)).toBe(false)
  })

  it('keeps a running session and its workspace when the bound conversation is deleted first', () => {
    const { bound, run } = seedSharedPair()

    expect(sessions.deleteByIdsWithImpact([bound.id], { permanent: true, targetState: 'active' })).toMatchObject({
      deletedIds: [bound.id],
      purgedSystemWorkspacePaths: []
    })
    expect(sessionIds()).toEqual([run.id])

    expect(
      sessions.deleteByIdsWithImpact([run.id], { permanent: true, targetState: 'active' }).purgedSystemWorkspacePaths
    ).toEqual([bound.workspace.path])
  })

  it('checks for a live peer in the same query as the locked session lookup', () => {
    const { bound, run } = seedSharedPair()
    const prepare = vi.spyOn(dbh.sqlite, 'prepare')
    try {
      expect(sessions.listSystemWorkspaceSessions([bound.id])).toMatchObject([{ sharedWithLiveSession: true }])
      expect(prepare).toHaveBeenCalledTimes(1)
    } finally {
      prepare.mockRestore()
    }
    trash([run.id])
    expect(sessions.listSystemWorkspaceSessions([bound.id])).toMatchObject([{ sharedWithLiveSession: false }])
  })

  // Catches an archive packing a directory a live run is working in, or packing a shared one twice.
  it('packs a shared workspace only once no live session references it', () => {
    const { bound, run } = seedSharedPair()

    expect(trash([bound.id])).toEqual([])
    expect(sessions.listSystemWorkspaceSessions([bound.id])).toMatchObject([{ sharedWithLiveSession: true }])

    expect(trash([run.id])).toEqual([[[bound.id, run.id].sort()[0]]])
    expect(sessions.listSystemWorkspaceSessions([bound.id, run.id])).toMatchObject([
      { sharedWithLiveSession: false },
      { sharedWithLiveSession: false }
    ])
  })

  it('packs a shared workspace once when every session on it is archived together', () => {
    const { bound, run } = seedSharedPair()

    expect(trash([bound.id, run.id])).toEqual([[[bound.id, run.id].sort()[0]]])
  })

  // Catches a workspace left unpacked after its last live reference is permanently deleted.
  it('hands the workspace to an archived session for packing when the last live reference is deleted', () => {
    const { bound, run } = seedSharedPair()
    trash([bound.id])
    const hook = vi.fn()

    sessions.deleteByIdsWithImpact([run.id], {
      permanent: true,
      targetState: 'active',
      onArchivedSystemWorkspacesTx: hook
    })

    expect(hook.mock.calls.map(([, archived]) => archived)).toEqual([[bound.id]])
    expect(workspaceExists(bound.workspaceId)).toBe(true)
  })

  it('keeps a shared workspace through retention purge until its last reference expires', () => {
    const { bound, run } = seedSharedPair()
    trash([run.id])
    const tx = application.get('DbService')

    const firstPaths: string[] = []
    tx.withWriteTx((t) =>
      sessions.purgeExpiredByIdsTx(t, [run.id], Number.MAX_SAFE_INTEGER, { purgedSystemWorkspacePaths: firstPaths })
    )
    expect(firstPaths).toEqual([])
    expect(sessionIds()).toEqual([bound.id])

    trash([bound.id])
    const lastPaths: string[] = []
    tx.withWriteTx((t) =>
      sessions.purgeExpiredByIdsTx(t, [bound.id], Number.MAX_SAFE_INTEGER, { purgedSystemWorkspacePaths: lastPaths })
    )
    expect(lastPaths).toEqual([bound.workspace.path])
    expect(workspaceExists(bound.workspaceId)).toBe(false)
  })

  // Catches the release being skipped along with the optional path report.
  it('releases the last expired reference without a path report', () => {
    const { bound, run } = seedSharedPair()
    trash([run.id, bound.id])
    application
      .get('DbService')
      .withWriteTx((t) => sessions.purgeExpiredByIdsTx(t, [run.id, bound.id], Number.MAX_SAFE_INTEGER))
    expect(workspaceExists(bound.workspaceId)).toBe(false)
  })

  it('reports a shared workspace once when an Agent deletion removes every session on it', () => {
    const { bound } = seedSharedPair()

    const impact = application
      .get('DbService')
      .withWriteTx((tx) => sessions.prepareForAgentDeletionTx(tx, 'agent-1', { deleteSessions: true }))

    expect(impact.purgedSystemWorkspacePaths).toEqual([bound.workspace.path])
    expect(sessionIds()).toEqual([])
  })

  it('keeps the shared workspace when an empty session moves to a user workspace', () => {
    const { bound, run } = seedSharedPair()
    const user = agentWorkspaceService.findOrCreateByPath('/tmp/shared-system-workspace-user')

    sessions.setWorkspace(run.id, { type: 'user', workspaceId: user.id })

    expect(workspaceExists(bound.workspaceId)).toBe(true)
    expect(sessions.getById(bound.id).workspaceId).toBe(bound.workspaceId)
  })

  it('purges root background sessions while keeping retained conversations and their child archives when deleting an agent', () => {
    const { bound, run } = seedSharedPair()
    const standalone = sessions.create(
      { agentId: 'agent-1', name: 'Standalone', workspace: { type: 'system' } },
      'background'
    )
    const childArchiveId = application
      .get('DbService')
      .withWriteTx((tx) => sessions.createChildArchiveTx(tx, bound.id, 'Child'))

    const impact = application
      .get('DbService')
      .withWriteTx((tx) => sessions.prepareForAgentDeletionTx(tx, 'agent-1', { deleteSessions: false }))

    expect(impact.purgedSessionIds).toEqual(expect.arrayContaining([run.id, standalone.id]))
    expect(impact.retainedSessionIds).toEqual(expect.arrayContaining([bound.id, childArchiveId]))
    expect(impact.purgedSystemWorkspacePaths).toEqual([standalone.workspace.path])
    expect(sessionIds()).toEqual([bound.id, childArchiveId].sort())
    expect(workspaceExists(standalone.workspaceId)).toBe(false)
    expect(workspaceExists(bound.workspaceId)).toBe(true)

    const last = sessions.deleteByIdsWithImpact([bound.id], { permanent: true, targetState: 'active' })
    expect(last.purgedSystemWorkspacePaths).toEqual([bound.workspace.path])
    expect(workspaceExists(bound.workspaceId)).toBe(false)
  })
})
