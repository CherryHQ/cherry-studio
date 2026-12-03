import { setupTestDatabase } from '@test-helpers/db'

import '@data/services/AgentTaskService'

import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceWorktreeTable } from '@data/db/schemas/agentWorkspaceWorktree'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { agentWorkspaceWorktreeService } from '@data/services/AgentWorkspaceWorktreeService'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

describe('AgentWorkspaceWorktreeService', () => {
  const dbh = setupTestDatabase()

  function createSessionForWorkspace(sessionId: string, workspaceId: string): void {
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: sessionId,
        name: `Session ${sessionId}`,
        workspaceId,
        orderKey: 'a0'
      })
      .run()
  }

  it('creates worktree workspaces hidden from user listing and default getById', () => {
    const parent = agentWorkspaceService.findOrCreateByPath('/tmp/repo-main')

    const { worktreeWorkspace, metadata } = dbh.db.transaction((tx) => {
      const worktreeWorkspace = agentWorkspaceService.createWorktreeWorkspaceTx(tx, {
        path: '/tmp/worktrees/repo-main/feat-a-1234',
        name: 'feat/a'
      })
      const metadata = agentWorkspaceWorktreeService.createTx(tx, {
        workspaceId: worktreeWorkspace.id,
        parentWorkspaceId: parent.id,
        repoCommonDir: '/tmp/repo-main/.git',
        branch: 'feat/a',
        baseRef: 'main'
      })
      return { worktreeWorkspace, metadata }
    })

    expect(worktreeWorkspace.type).toBe(AGENT_WORKSPACE_TYPE.WORKTREE)
    expect(metadata.parentWorkspaceId).toBe(parent.id)
    expect(metadata.removedAt).toBeNull()

    expect(agentWorkspaceService.list().map((w) => w.id)).toEqual([parent.id])
    expect(() => agentWorkspaceService.getById(worktreeWorkspace.id)).toThrow()
    expect(agentWorkspaceService.getById(worktreeWorkspace.id, { includeWorktree: true }).id).toBe(worktreeWorkspace.id)
    expect(agentWorkspaceWorktreeService.listByParentWorkspaceId(parent.id).map((w) => w.workspaceId)).toEqual([
      worktreeWorkspace.id
    ])
  })

  it('sets parentWorkspaceId to null when the parent user workspace is deleted', () => {
    const parent = agentWorkspaceService.findOrCreateByPath('/tmp/repo-parent')

    const worktreeWorkspace = dbh.db.transaction((tx) => {
      const wt = agentWorkspaceService.createWorktreeWorkspaceTx(tx, {
        path: '/tmp/worktrees/repo-parent/feat-orphan'
      })
      agentWorkspaceWorktreeService.createTx(tx, {
        workspaceId: wt.id,
        parentWorkspaceId: parent.id,
        repoCommonDir: '/tmp/repo-parent/.git',
        branch: 'feat/orphan',
        baseRef: 'main'
      })
      createSessionForWorkspace('session-wt-orphan', wt.id)
      return wt
    })

    dbh.db.transaction((tx) => {
      agentWorkspaceService.deleteByIdTx(tx, parent.id)
    })

    const updatedMeta = agentWorkspaceWorktreeService.getByWorkspaceId(worktreeWorkspace.id)
    expect(updatedMeta).not.toBeNull()
    expect(updatedMeta?.parentWorkspaceId).toBeNull()

    const [sessionRow] = dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, 'session-wt-orphan'))
      .all()
    expect(sessionRow?.workspaceId).toBe(worktreeWorkspace.id)
  })

  it('retains workspace and session rows on markRemoved and cleans up only when unreferenced', () => {
    const worktreeWorkspace = dbh.db.transaction((tx) => {
      const wt = agentWorkspaceService.createWorktreeWorkspaceTx(tx, {
        path: '/tmp/worktrees/repo/feat-clean'
      })
      agentWorkspaceWorktreeService.createTx(tx, {
        workspaceId: wt.id,
        parentWorkspaceId: null,
        repoCommonDir: '/tmp/repo/.git',
        branch: 'feat/clean',
        baseRef: 'main',
        branchCreatedByCherry: false
      })
      createSessionForWorkspace('session-wt-clean', wt.id)
      return wt
    })

    expect(agentWorkspaceWorktreeService.listActive().map((w) => w.workspaceId)).toEqual([worktreeWorkspace.id])
    // Cannot clean up workspace row while disk copy is still active (removedAt === null).
    expect(agentWorkspaceWorktreeService.cleanupIfUnreferenced(worktreeWorkspace.id)).toBe(false)

    const removed = agentWorkspaceWorktreeService.markRemoved(worktreeWorkspace.id, 1_700_000_000_000)
    expect(removed?.removedAt).toBe(new Date(1_700_000_000_000).toISOString())
    expect(agentWorkspaceWorktreeService.listActive()).toEqual([])

    // Session still references the workspace, so workspace + metadata + session must survive.
    expect(agentWorkspaceWorktreeService.cleanupIfUnreferenced(worktreeWorkspace.id)).toBe(false)
    expect(agentWorkspaceService.getById(worktreeWorkspace.id, { includeWorktree: true }).id).toBe(worktreeWorkspace.id)

    // Once the session is deleted, cleanupIfUnreferenced removes the workspace and cascades metadata.
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, 'session-wt-clean')).run()
    expect(agentWorkspaceWorktreeService.cleanupIfUnreferenced(worktreeWorkspace.id, worktreeWorkspace.path)).toBe(true)

    const [remainingMeta] = dbh.db
      .select()
      .from(agentWorkspaceWorktreeTable)
      .where(eq(agentWorkspaceWorktreeTable.workspaceId, worktreeWorkspace.id))
      .all()
    expect(remainingMeta).toBeUndefined()
  })
})
