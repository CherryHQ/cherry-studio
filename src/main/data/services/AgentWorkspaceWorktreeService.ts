import { asc, eq, isNull } from 'drizzle-orm'

import { application } from '@application'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { type AgentWorkspaceWorktreeRow, agentWorkspaceWorktreeTable } from '@data/db/schemas/agentWorkspaceWorktree'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentWorkspaceWorktreeEntity } from '@shared/data/api/schemas/agentWorkspaces'

export interface CreateAgentWorkspaceWorktreeInput {
  workspaceId: string
  parentWorkspaceId: string | null
  repoCommonDir: string
  branch: string
  baseRef: string
  branchCreatedByCherry?: boolean
  includeFiles?: string[]
}

export type ActiveAgentWorkspaceWorktree = AgentWorkspaceWorktreeEntity & {
  workspacePath: string
}

export function rowToAgentWorkspaceWorktree(row: AgentWorkspaceWorktreeRow): AgentWorkspaceWorktreeEntity {
  return {
    workspaceId: row.workspaceId,
    parentWorkspaceId: row.parentWorkspaceId,
    repoCommonDir: row.repoCommonDir,
    branch: row.branch,
    baseRef: row.baseRef,
    branchCreatedByCherry: row.branchCreatedByCherry,
    includeFiles: row.includeFiles ?? [],
    removedAt: row.removedAt !== null ? timestampToISO(row.removedAt) : null,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

export class AgentWorkspaceWorktreeService {
  createTx(tx: DbOrTx, input: CreateAgentWorkspaceWorktreeInput): AgentWorkspaceWorktreeEntity {
    const [row] = withSqliteErrors(
      () =>
        tx
          .insert(agentWorkspaceWorktreeTable)
          .values({
            workspaceId: input.workspaceId,
            parentWorkspaceId: input.parentWorkspaceId,
            repoCommonDir: input.repoCommonDir,
            branch: input.branch,
            baseRef: input.baseRef,
            branchCreatedByCherry: input.branchCreatedByCherry ?? true,
            includeFiles: input.includeFiles ?? []
          })
          .returning()
          .all(),
      {
        ...defaultHandlersFor('WorkspaceWorktree', input.workspaceId),
        unique: () =>
          DataApiErrorFactory.conflict(`Worktree metadata already exists for ${input.workspaceId}`, 'WorkspaceWorktree')
      }
    )
    return rowToAgentWorkspaceWorktree(row)
  }

  getByWorkspaceId(workspaceId: string): AgentWorkspaceWorktreeEntity | null {
    const db = application.get('DbService').getDb()
    return this.getByWorkspaceIdTx(db, workspaceId)
  }

  getByWorkspaceIdTx(tx: DbOrTx, workspaceId: string): AgentWorkspaceWorktreeEntity | null {
    const [row] = tx
      .select()
      .from(agentWorkspaceWorktreeTable)
      .where(eq(agentWorkspaceWorktreeTable.workspaceId, workspaceId))
      .limit(1)
      .all()
    return row ? rowToAgentWorkspaceWorktree(row) : null
  }

  listActive(): ActiveAgentWorkspaceWorktree[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select({
        worktree: agentWorkspaceWorktreeTable,
        workspacePath: agentWorkspaceTable.path
      })
      .from(agentWorkspaceWorktreeTable)
      .innerJoin(agentWorkspaceTable, eq(agentWorkspaceWorktreeTable.workspaceId, agentWorkspaceTable.id))
      .where(isNull(agentWorkspaceWorktreeTable.removedAt))
      .orderBy(asc(agentWorkspaceWorktreeTable.createdAt), asc(agentWorkspaceWorktreeTable.workspaceId))
      .all()

    return rows.map((row) => ({
      ...rowToAgentWorkspaceWorktree(row.worktree),
      workspacePath: row.workspacePath
    }))
  }

  listByParentWorkspaceId(parentWorkspaceId: string): AgentWorkspaceWorktreeEntity[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select()
      .from(agentWorkspaceWorktreeTable)
      .where(eq(agentWorkspaceWorktreeTable.parentWorkspaceId, parentWorkspaceId))
      .orderBy(asc(agentWorkspaceWorktreeTable.createdAt), asc(agentWorkspaceWorktreeTable.workspaceId))
      .all()
    return rows.map(rowToAgentWorkspaceWorktree)
  }

  markRemoved(workspaceId: string, removedAt = Date.now()): AgentWorkspaceWorktreeEntity | null {
    return application.get('DbService').withWriteTx((tx) => this.markRemovedTx(tx, workspaceId, removedAt))
  }

  updateBranch(
    workspaceId: string,
    branch: string,
    branchCreatedByCherry: boolean
  ): AgentWorkspaceWorktreeEntity | null {
    return application.get('DbService').withWriteTx((tx) => {
      const [updated] = tx
        .update(agentWorkspaceWorktreeTable)
        .set({ branch, branchCreatedByCherry })
        .where(eq(agentWorkspaceWorktreeTable.workspaceId, workspaceId))
        .returning()
        .all()
      return updated ? rowToAgentWorkspaceWorktree(updated) : null
    })
  }

  markRemovedTx(tx: DbOrTx, workspaceId: string, removedAt = Date.now()): AgentWorkspaceWorktreeEntity | null {
    const [updated] = tx
      .update(agentWorkspaceWorktreeTable)
      .set({ removedAt })
      .where(eq(agentWorkspaceWorktreeTable.workspaceId, workspaceId))
      .returning()
      .all()
    return updated ? rowToAgentWorkspaceWorktree(updated) : null
  }

  cleanupIfUnreferenced(workspaceId: string, expectedPath?: string): boolean {
    return application.get('DbService').withWriteTx((tx) => this.cleanupIfUnreferencedTx(tx, workspaceId, expectedPath))
  }

  /**
   * Delete the underlying `agent_workspace` row only after the disk copy has
   * already been marked removed (`removedAt !== null`) and no session, channel,
   * or schedule references it — preventing `agent_session.workspaceId` cascade deletion.
   */
  cleanupIfUnreferencedTx(tx: DbOrTx, workspaceId: string, expectedPath?: string): boolean {
    const metadata = this.getByWorkspaceIdTx(tx, workspaceId)
    if (!metadata || metadata.removedAt === null) return false
    return agentWorkspaceService.deleteIfUnreferencedTx(tx, workspaceId, expectedPath)
  }
}

export const agentWorkspaceWorktreeService = new AgentWorkspaceWorktreeService()
