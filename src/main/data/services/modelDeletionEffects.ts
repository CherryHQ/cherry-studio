import { and, inArray, isNotNull, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import type { DbType } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { getDataService } from '@data/services/dataServiceRegistry'
import { pinService } from '@data/services/PinService'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { RedactionPreferences } from '@shared/data/types/redaction'

const logger = loggerService.withContext('modelDeletionEffects')
const SQLITE_INARRAY_CHUNK = 500
const CLEARABLE_MODEL_PREFERENCE_KEYS = [
  'chat.context_settings.compress.model_id',
  'feature.paintings.default_model_id'
] as const

export type ClearableModelPreferenceKey = (typeof CLEARABLE_MODEL_PREFERENCE_KEYS)[number]

/** Resolve the set of UniqueModelIds currently set as user defaults (chat / quick-assistant / translate / compression). */
export function getUserDefaultModelIds(): Set<string> {
  const preferenceService = application.get('PreferenceService')
  const ids = [
    preferenceService.get('chat.default_model_id'),
    preferenceService.get('feature.quick_assistant.model_id'),
    preferenceService.get('feature.translate.model_id'),
    // A saved compression model that disappears leaves the setting pointing at nothing: the selector falls back
    // to "follow current model" while the runtime keeps resolving the stale id and skips compression.
    preferenceService.get('chat.context_settings.compress.model_id')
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
 * Local Agent defaults and session overrides both store gateway model IDs in JSON without foreign keys.
 * Clear both in the deletion transaction and return the sessions whose overrides changed.
 */
export function clearDeletedLocalAgentModelsTx(
  tx: Pick<DbType, 'update'>,
  uniqueModelIds: readonly string[]
): string[] {
  const sessionIds: string[] = []
  for (let i = 0; i < uniqueModelIds.length; i += SQLITE_INARRAY_CHUNK) {
    const chunk = uniqueModelIds.slice(i, i + SQLITE_INARRAY_CHUNK)
    agentProviderService.clearGatewayModelsTx(tx, chunk)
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

export interface ModelDeletionReferenceChanges {
  assistantIds: string[]
  clearedPreferenceKeys: Set<ClearableModelPreferenceKey>
}

export function createModelDeletionReferenceChanges(): ModelDeletionReferenceChanges {
  return {
    assistantIds: [],
    clearedPreferenceKeys: new Set()
  }
}

/** Collect changes across deletion batches and publish them only after the transaction commits. */
export function clearDeletedModelReferencesTx(
  tx: Pick<DbType, 'select' | 'update'>,
  uniqueModelIds: readonly string[],
  changes: ModelDeletionReferenceChanges
): void {
  if (uniqueModelIds.length === 0) return
  changes.assistantIds.push(...getDataService('AssistantService').clearCompressionModelOverridesTx(tx, uniqueModelIds))

  const clearedKeys = application
    .get('PreferenceService')
    .clearMatchingDefaultValuesTx(tx, CLEARABLE_MODEL_PREFERENCE_KEYS, uniqueModelIds)

  for (const key of clearedKeys) {
    changes.clearedPreferenceKeys.add(key)
  }
}

/** Publish model-deletion effects so model caches and affected session overrides refresh in every window. */
export function notifyModelsDeleted(
  uniqueModelIds: readonly string[],
  sessionIds: readonly string[],
  referenceChanges: ModelDeletionReferenceChanges
): void {
  if (uniqueModelIds.length === 0) return
  if (referenceChanges.clearedPreferenceKeys.size > 0) {
    const preferenceService = application.get('PreferenceService')
    for (const key of referenceChanges.clearedPreferenceKeys) {
      void Promise.resolve(preferenceService.syncCommittedValue?.(key, null)).catch((error) => {
        logger.warn('Failed to sync cleared model preference after model deletion', {
          key,
          error: error instanceof Error ? error.message : String(error)
        })
      })
    }
  }
  const uniqueSessionIds = [...new Set(sessionIds)]
  notifyDataApiDataChange([
    { endpoint: '/models', kind: 'membership', entityIds: [...uniqueModelIds] },
    ...(uniqueSessionIds.length > 0
      ? [{ endpoint: '/agent-sessions/:sessionId' as const, entityIds: uniqueSessionIds }]
      : [])
  ])
  notifyDataApiDataChange([{ endpoint: '/agents', kind: 'projection' }, { endpoint: '/agents/:agentId' }])
  getDataService('AssistantService').notifyReadModelChange(referenceChanges.assistantIds, 'projection')
}

export interface LifecycleDeletionEffects {
  pinsPurged: boolean
  purgedModelIds: string[]
  affectedSessionIds: string[]
  referenceChanges: ModelDeletionReferenceChanges
  redactionSettings?: RedactionPreferences
}

export function createLifecycleDeletionEffects(): LifecycleDeletionEffects {
  return {
    pinsPurged: false,
    purgedModelIds: [],
    affectedSessionIds: [],
    referenceChanges: createModelDeletionReferenceChanges()
  }
}

export function notifyLifecycleDeletionEffects(effects: LifecycleDeletionEffects): void {
  if (effects.redactionSettings) {
    void application
      .get('PreferenceService')
      .syncCommittedValue('feature.redaction.settings', effects.redactionSettings)
      .catch(() => logger.warn('Failed to sync redaction exemptions after provider deletion'))
  }
  if (effects.pinsPurged) pinService.notifyPurged()
  if (effects.purgedModelIds.length > 0) {
    notifyModelsDeleted(effects.purgedModelIds, effects.affectedSessionIds, effects.referenceChanges)
  }
}

/** Embedding models referenced by a knowledge base cannot be removed or trashed. */
export function findModelsUsedByKnowledgeBasesTx(
  tx: Pick<DbType, 'select'>,
  uniqueModelIds: readonly string[]
): string[] {
  const used: string[] = []
  for (let i = 0; i < uniqueModelIds.length; i += SQLITE_INARRAY_CHUNK) {
    const chunk = uniqueModelIds.slice(i, i + SQLITE_INARRAY_CHUNK)
    for (const row of tx
      .select({ id: knowledgeBaseTable.embeddingModelId })
      .from(knowledgeBaseTable)
      .where(inArray(knowledgeBaseTable.embeddingModelId, chunk))
      .all()) {
      if (row.id) used.push(row.id)
    }
  }
  return [...new Set(used)]
}

export function assertModelsNotUsedByKnowledgeBasesTx(
  tx: Pick<DbType, 'select'>,
  uniqueModelIds: readonly string[],
  operation: string
): void {
  if (findModelsUsedByKnowledgeBasesTx(tx, uniqueModelIds).length > 0) {
    throw DataApiErrorFactory.invalidOperation(operation, 'model is in use by a knowledge base')
  }
}
