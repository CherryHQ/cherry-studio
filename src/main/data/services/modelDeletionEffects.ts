import { and, inArray, isNotNull, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type { DbType } from '@data/db/types'
import { loggerService } from '@logger'

const logger = loggerService.withContext('modelDeletionEffects')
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
 * Clear the global compression model preference if it points at one of the deleted models.
 * Otherwise General Settings logs a 404 on load and runtime compression silently stops
 * instead of falling back to the current chat model.
 */
function clearDeletedCompressionModelPreference(uniqueModelIds: readonly string[]): void {
  const preferenceService = application.get('PreferenceService')
  const savedCompressModelId = preferenceService.get('chat.context_settings.compress.model_id')
  if (typeof savedCompressModelId !== 'string') return

  const normalizedId = savedCompressModelId.trim()
  if (!normalizedId || !uniqueModelIds.includes(normalizedId)) return

  void Promise.resolve(preferenceService.set('chat.context_settings.compress.model_id', null)).catch((error) => {
    logger.warn('Failed to clear stale compression model preference after model deletion', {
      savedCompressModelId: normalizedId,
      error: error instanceof Error ? error.message : String(error)
    })
  })
}

/** Publish model-deletion effects so model caches and affected session overrides refresh in every window. */
export function notifyModelsDeleted(uniqueModelIds: readonly string[], sessionIds: readonly string[]): void {
  if (uniqueModelIds.length === 0) return
  clearDeletedCompressionModelPreference(uniqueModelIds)
  const uniqueSessionIds = [...new Set(sessionIds)]
  notifyDataApiDataChange([
    { endpoint: '/models', kind: 'membership', entityIds: [...uniqueModelIds] },
    ...(uniqueSessionIds.length > 0
      ? [{ endpoint: '/agent-sessions/:sessionId' as const, entityIds: uniqueSessionIds }]
      : [])
  ])
  notifyDataApiDataChange([{ endpoint: '/agents', kind: 'projection' }, { endpoint: '/agents/:agentId' }])
}
