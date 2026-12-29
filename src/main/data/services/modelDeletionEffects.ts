import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { preferenceTable } from '@data/db/schemas/preference'
import type { DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { AgentSubagentDelegationSchema, normalizeSubagentDelegation } from '@shared/ai/agentSubagentDelegation'

const logger = loggerService.withContext('modelDeletionEffects')
const SQLITE_INARRAY_CHUNK = 500
const COMPRESS_MODEL_PREFERENCE_KEY = 'chat.context_settings.compress.model_id' as const

/** Resolve the set of UniqueModelIds currently set as user defaults (chat / quick-assistant / translate). */
export function getUserDefaultModelIds(): Set<string> {
  const preferenceService = application.get('PreferenceService')
  const ids = [
    preferenceService.get('chat.default_model_id'),
    preferenceService.get('feature.quick_assistant.model_id'),
    preferenceService.get('feature.translate.model_id')
  ].filter((id): id is string => typeof id === 'string' && id.length > 0)
  return new Set(ids)
}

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

/**
 * Clear the global compression model preference inside the deletion transaction if it points at
 * one of the deleted models. Otherwise General Settings logs a 404 on load and runtime compression
 * silently stops instead of falling back to the current chat model.
 */
export function clearDeletedCompressionModelPreferenceTx(
  tx: Pick<DbType, 'select' | 'update'>,
  uniqueModelIds: readonly string[]
): boolean {
  if (uniqueModelIds.length === 0) return false
  const row = tx
    .select({ value: preferenceTable.value })
    .from(preferenceTable)
    .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, COMPRESS_MODEL_PREFERENCE_KEY)))
    .get()

  if (typeof row?.value !== 'string' || !uniqueModelIds.includes(row.value)) {
    return false
  }

  tx.update(preferenceTable)
    .set({ value: null })
    .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, COMPRESS_MODEL_PREFERENCE_KEY)))
    .run()

  return true
}

/** Publish model-deletion effects so model caches and affected session overrides refresh in every window. */
export function notifyModelsDeleted(
  uniqueModelIds: readonly string[],
  sessionIds: readonly string[],
  options?: { clearedCompressModelPreference?: boolean }
): void {
  if (uniqueModelIds.length === 0) return
  if (options?.clearedCompressModelPreference) {
    const preferenceService = application.get('PreferenceService')
    void Promise.resolve(preferenceService.syncCommittedValue?.(COMPRESS_MODEL_PREFERENCE_KEY, null)).catch((error) => {
      logger.warn('Failed to sync cleared compression model preference after model deletion', {
        error: error instanceof Error ? error.message : String(error)
      })
    })
  }
  const uniqueSessionIds = [...new Set(sessionIds)]
  notifyDataApiDataChange([
    { endpoint: '/models', kind: 'membership', entityIds: [...uniqueModelIds] },
    ...(uniqueSessionIds.length > 0
      ? [{ endpoint: '/agent-sessions/:sessionId' as const, entityIds: uniqueSessionIds }]
      : [])
  ])
  notifyDataApiDataChange([{ endpoint: '/agents', kind: 'projection' }, { endpoint: '/agents/:agentId' }])
}
