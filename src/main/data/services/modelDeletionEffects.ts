import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'

import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type { DbType } from '@data/db/types'
import { AgentSubagentDelegationSchema, normalizeSubagentDelegation } from '@shared/ai/agentSubagentDelegation'

const SQLITE_INARRAY_CHUNK = 500

/**
 * Sessions whose override points at one of `uniqueModelIds`. Read before the delete: `ON DELETE SET NULL`
 * clears `agent_session.model` silently, so mounted conversations must be told to refetch.
 */
export function selectSessionsUsingModelsTx(tx: Pick<DbType, 'select'>, uniqueModelIds: readonly string[]): string[] {
  const sessionIds: string[] = []
  for (let i = 0; i < uniqueModelIds.length; i += SQLITE_INARRAY_CHUNK) {
    const chunk = uniqueModelIds.slice(i, i + SQLITE_INARRAY_CHUNK)
    for (const row of tx
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(inArray(agentSessionTable.model, chunk))
      .all()) {
      sessionIds.push(row.id)
    }
  }
  return sessionIds
}

/**
 * Clear per-session Local Agent Cherry Gateway overrides pointing at deleted models.
 * `local_model` is a JSON column without a foreign key, so deletion would otherwise strand sessions.
 */
export function clearSessionsUsingLocalModelsTx(
  tx: Pick<DbType, 'update'>,
  uniqueModelIds: readonly string[]
): string[] {
  const sessionIds: string[] = []
  for (let i = 0; i < uniqueModelIds.length; i += SQLITE_INARRAY_CHUNK) {
    const chunk = uniqueModelIds.slice(i, i + SQLITE_INARRAY_CHUNK)
    for (const row of tx
      .update(agentSessionTable)
      .set({ localModel: null })
      .where(
        and(
          isNotNull(agentSessionTable.localModel),
          sql`json_valid(${agentSessionTable.localModel})`,
          sql`json_extract(${agentSessionTable.localModel}, '$.kind') = 'cherry'`,
          inArray(sql`json_extract(${agentSessionTable.localModel}, '$.modelId')`, chunk)
        )
      )
      .returning({ id: agentSessionTable.id })
      .all()) {
      sessionIds.push(row.id)
    }
  }
  return sessionIds
}

/**
 * Strip deleted Cherry model overrides from per-session `subagent_delegation` configs.
 * Both built-in `member.model` and Local Agent `member.localModel` (`kind === 'cherry'`)
 * live in JSON without foreign keys and would otherwise fail child session creation.
 */
export function clearSessionsUsingSubagentDelegationModelsTx(
  tx: Pick<DbType, 'select' | 'update'>,
  uniqueModelIds: readonly string[]
): string[] {
  if (uniqueModelIds.length === 0) return []
  const deletedSet = new Set(uniqueModelIds)
  const rows = tx
    .select({
      id: agentSessionTable.id,
      agentId: agentSessionTable.agentId,
      subagentDelegation: agentSessionTable.subagentDelegation
    })
    .from(agentSessionTable)
    .where(
      and(isNotNull(agentSessionTable.subagentDelegation), sql`json_valid(${agentSessionTable.subagentDelegation})`)
    )
    .all()

  const affectedSessionIds: string[] = []
  for (const row of rows) {
    const parsed = AgentSubagentDelegationSchema.safeParse(row.subagentDelegation)
    if (!parsed.success) continue
    let changed = false
    const members = parsed.data.members.map((member) => {
      let nextMember = member
      if (nextMember.model && deletedSet.has(nextMember.model)) {
        const { model: _removed, ...rest } = nextMember
        nextMember = rest
        changed = true
      }
      if (nextMember.localModel?.kind === 'cherry' && deletedSet.has(nextMember.localModel.modelId)) {
        const { localModel: _removed, ...rest } = nextMember
        nextMember = rest
        changed = true
      }
      return nextMember
    })
    if (!changed) continue
    const normalized = normalizeSubagentDelegation({ ...parsed.data, members }, row.agentId ?? undefined)
    tx.update(agentSessionTable)
      .set({ subagentDelegation: normalized ?? null })
      .where(eq(agentSessionTable.id, row.id))
      .run()
    affectedSessionIds.push(row.id)
  }
  return affectedSessionIds
}

/** Publish model-deletion effects so model caches and affected session overrides refresh in every window. */
export function notifyModelsDeleted(uniqueModelIds: readonly string[], sessionIds: readonly string[]): void {
  if (uniqueModelIds.length === 0) return
  const uniqueSessionIds = [...new Set(sessionIds)]
  notifyDataApiDataChange([
    { endpoint: '/models', kind: 'membership', entityIds: [...uniqueModelIds] },
    ...(uniqueSessionIds.length > 0
      ? [{ endpoint: '/agent-sessions/:sessionId' as const, entityIds: uniqueSessionIds }]
      : [])
  ])
  notifyDataApiDataChange([{ endpoint: '/agents', kind: 'projection' }, { endpoint: '/agents/:agentId' }])
}
