import { and, eq } from 'drizzle-orm'

import { agentSessionContextTable as contexts } from '@data/db/schemas/agentSessionContext'
import { listRetiredAgentSessionMigrations } from '@data/services/retiredAgentRuntimeMigration'

import type { DbType, ISeeder } from '../../types'

export class AgentSessionContextSeeder implements ISeeder {
  readonly name = 'agentSessionContext'
  readonly version = '1'
  readonly description = 'Record pending retired runtime identities for later native verification'
  readonly executionPolicy = 'run-on-change' as const

  run(db: DbType): void {
    db.transaction(
      (tx) => {
        for (const migration of listRetiredAgentSessionMigrations(tx)) {
          const id = migration.resumeToken
          if (typeof id !== 'string' || !id.trim()) continue
          const existing = tx
            .select({ id: contexts.id })
            .from(contexts)
            .where(
              and(
                eq(contexts.sessionId, migration.sessionId),
                eq(contexts.runtimeKind, 'pi'),
                eq(contexts.nativeThreadId, id)
              )
            )
            .get()
          if (!existing) {
            tx.insert(contexts)
              .values({ sessionId: migration.sessionId, runtimeKind: 'pi', nativeThreadId: id, status: 'reclaimable' })
              .run()
          }
        }
      },
      { behavior: 'immediate' }
    )
  }
}
