import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { preferenceTable } from '@data/db/schemas/preference'
import type { DbType } from '@data/db/types'
import { getDataService } from '@data/services/dataServiceRegistry'
import { loggerService } from '@logger'
import { parseUniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type { RedactionSettings } from '@shared/data/types/redaction'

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

export interface CompressionModelChanges {
  assistantIds: string[]
  clearedCompressModelPreference?: boolean
}

/** Collect changes across deletion batches and publish them only after the transaction commits. */
export function clearDeletedCompressionModelsTx(
  tx: Pick<DbType, 'select' | 'update'>,
  uniqueModelIds: readonly string[],
  changes: CompressionModelChanges
): void {
  if (uniqueModelIds.length === 0) return
  changes.assistantIds.push(...getDataService('AssistantService').clearCompressionModelOverridesTx(tx, uniqueModelIds))

  const row = tx
    .select({ value: preferenceTable.value })
    .from(preferenceTable)
    .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, COMPRESS_MODEL_PREFERENCE_KEY)))
    .get()

  if (typeof row?.value !== 'string' || !uniqueModelIds.includes(row.value)) {
    return
  }

  tx.update(preferenceTable)
    .set({ value: null })
    .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, COMPRESS_MODEL_PREFERENCE_KEY)))
    .run()

  changes.clearedCompressModelPreference = true
}

/**
 * A replacement provider can reuse the ID, even for models removed before this deletion.
 * Revoke its saved exemptions by ownership, independent of the remaining model rows.
 */
export function clearDeletedProviderExemptionsTx(
  tx: Pick<DbType, 'select' | 'update'>,
  providerId: string
): RedactionSettings | undefined {
  const where = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'feature.redaction.settings'))
  const row = tx.select({ value: preferenceTable.value }).from(preferenceTable).where(where).get()
  const settings = row?.value as RedactionSettings | undefined
  if (!settings || !Array.isArray(settings.exemptProviderIds) || !Array.isArray(settings.exemptModelIds)) return

  const exemptProviderIds = settings.exemptProviderIds.filter((id) => id !== providerId)
  const exemptModelIds = settings.exemptModelIds.filter((id) => {
    const parsed = UniqueModelIdSchema.safeParse(id)
    return !parsed.success || parseUniqueModelId(parsed.data).providerId !== providerId
  })
  if (
    exemptProviderIds.length === settings.exemptProviderIds.length &&
    exemptModelIds.length === settings.exemptModelIds.length
  ) {
    return
  }

  const updated = { ...settings, exemptProviderIds, exemptModelIds }
  tx.update(preferenceTable).set({ value: updated }).where(where).run()
  return updated
}

/** Publish model-deletion effects so model caches and affected session overrides refresh in every window. */
export function notifyModelsDeleted(
  uniqueModelIds: readonly string[],
  sessionIds: readonly string[],
  compressionChanges: CompressionModelChanges
): void {
  if (uniqueModelIds.length === 0) return
  if (compressionChanges.clearedCompressModelPreference) {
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
  getDataService('AssistantService').notifyReadModelChange(compressionChanges.assistantIds, 'projection')
}
