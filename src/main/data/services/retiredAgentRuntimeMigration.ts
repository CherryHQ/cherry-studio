import { randomUUID } from 'node:crypto'

import { asc, eq, like, sql } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import type { DbOrTx, DbType } from '@data/db/types'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'

import { agentSessionContextService } from './AgentSessionContextService'
import type { RuntimeForkAnchor } from './agentSessionForkContract'
import {
  ensureAgentSessionRootTx,
  attachAgentSessionMessagePartsTx,
  hydrateAgentSessionMessageRowsTx
} from './agentSessionMessageTree'

const MIGRATION_KEY_PREFIX = 'agent-runtime-migration:'
const PI_FILE_SHELL_TOOLS = new Set(['read', 'edit', 'write', 'bash'])

export interface RetiredAgentSessionMigration {
  sessionId: string
  resumeToken: string
}

/** Queue before any reader validates AgentType; retain native tokens until fork recovery finishes. */
export function queueRetiredAgentRuntimeMigration(db: DbType): void {
  db.transaction(
    (tx) => {
      const agents = tx.select().from(agentTable).where(eq(agentTable.type, 'dsh')).all()
      for (const agent of agents) {
        const configuration = { ...agent.configuration }
        if (configuration.permission_mode === 'plan') configuration.permission_mode = 'default'
        const disabledTools = [
          ...new Set(
            agent.disabledTools.flatMap((name) => {
              if (name === BROWSER_TOOL_GROUP) return [name]
              const nativeName = name.toLowerCase()
              if (PI_FILE_SHELL_TOOLS.has(nativeName)) return [nativeName]
              if (nativeName === 'read_image') return ['read']
              if (nativeName === 'pwsh') return ['bash']
              return name.startsWith('mcp__') ? [`${LEGACY_DSH_TOOL_PREFIX}${name}`] : []
            })
          )
        ]
        for (const session of tx
          .select()
          .from(agentSessionTable)
          .where(eq(agentSessionTable.agentId, agent.id))
          .all()) {
          tx.insert(appStateTable)
            .values({
              key: `${MIGRATION_KEY_PREFIX}${session.id}`,
              value: { sessionId: session.id, resumeToken: randomUUID() } satisfies RetiredAgentSessionMigration
            })
            .onConflictDoNothing()
            .run()
        }
        tx.update(agentTable)
          .set({ type: 'pi', configuration, disabledTools, updatedAt: agent.updatedAt })
          .where(eq(agentTable.id, agent.id))
          .run()
      }
    },
    { behavior: 'immediate' }
  )
}

export function listRetiredAgentSessionMigrations(db: DbOrTx): RetiredAgentSessionMigration[] {
  return db
    .select()
    .from(appStateTable)
    .where(like(appStateTable.key, `${MIGRATION_KEY_PREFIX}%`))
    .all()
    .map((row) => row.value as RetiredAgentSessionMigration)
}

export function getRetiredAgentSessionMigration(
  db: DbOrTx,
  sessionId: string
): RetiredAgentSessionMigration | undefined {
  return db
    .select()
    .from(appStateTable)
    .where(eq(appStateTable.key, `${MIGRATION_KEY_PREFIX}${sessionId}`))
    .get()?.value as RetiredAgentSessionMigration | undefined
}

export function readRetiredAgentSessionHistory(db: DbOrTx, sessionId: string) {
  const session = db
    .select({ path: agentWorkspaceTable.path })
    .from(agentSessionTable)
    .innerJoin(agentWorkspaceTable, eq(agentSessionTable.workspaceId, agentWorkspaceTable.id))
    .where(eq(agentSessionTable.id, sessionId))
    .get()
  if (!session) return undefined
  const messages = hydrateAgentSessionMessageRowsTx(
    db,
    attachAgentSessionMessagePartsTx(
      db,
      db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, sessionId))
        .orderBy(asc(agentSessionMessageTable.createdAt), asc(agentSessionMessageTable.id))
        .all()
    )
  )
  return { workspacePath: session.path, messages }
}

export function commitRetiredAgentSessionMigration(
  tx: DbOrTx,
  migration: RetiredAgentSessionMigration,
  anchors: ReadonlyMap<string, RuntimeForkAnchor>,
  expectedHistory: ReturnType<typeof readRetiredAgentSessionHistory>,
  pendingMessageIds: ReadonlySet<string>
): void {
  if (getRetiredAgentSessionMigration(tx, migration.sessionId)?.resumeToken !== migration.resumeToken)
    throw new Error('Retired session migration changed')
  if (JSON.stringify(readRetiredAgentSessionHistory(tx, migration.sessionId)) !== JSON.stringify(expectedHistory))
    throw new Error('Retired session history changed during migration')
  let contextId: string | undefined
  if (expectedHistory) {
    const anchorMessageId = ensureAgentSessionRootTx(tx, migration.sessionId)
    const backend = agentSessionContextService.ensureBackendTx(tx, { version: 1, kind: 'pi' }, 'bound')
    const context = agentSessionContextService.reserveBranchTx(tx, {
      sessionId: migration.sessionId,
      backendId: backend.id,
      anchorMessageId,
      nativeThreadId: migration.resumeToken,
      status: 'pending'
    })
    agentSessionContextService.confirmBranchTx(
      tx,
      context.id,
      migration.sessionId,
      anchorMessageId,
      migration.resumeToken
    )
    contextId = context.id
  }
  for (const row of tx
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.sessionId, migration.sessionId))
    .all()) {
    const anchor = anchors.get(row.id)
    tx.update(agentSessionMessageTable)
      .set({
        ...(contextId && row.role !== 'root' ? { contextId } : {}),
        data: sql`json_remove(${agentSessionMessageTable.data}, '$.runtimeAnchor', '$.nativeSessionId')`,
        status: pendingMessageIds.has(row.id) ? 'pending' : row.status,
        runtimeResumeToken: migration.resumeToken,
        updatedAt: row.updatedAt
      })
      .where(eq(agentSessionMessageTable.id, row.id))
      .run()
    if (anchor && contextId) {
      agentSessionContextService.saveCheckpointTx(tx, contextId, row.id, anchor)
    } else if (anchor) {
      tx.update(agentSessionMessageTable)
        .set({
          data: sql`json_set(${agentSessionMessageTable.data}, '$.runtimeAnchor', json(${JSON.stringify(anchor)}))`
        })
        .where(eq(agentSessionMessageTable.id, row.id))
        .run()
    }
  }
  tx.delete(appStateTable)
    .where(eq(appStateTable.key, `${MIGRATION_KEY_PREFIX}${migration.sessionId}`))
    .run()
}
