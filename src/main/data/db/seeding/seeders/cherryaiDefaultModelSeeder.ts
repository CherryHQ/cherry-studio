import { and, eq, inArray } from 'drizzle-orm'

import { ENDPOINT_TYPE } from '@cherrystudio/provider-registry'
import { appStateTable } from '@data/db/schemas/appState'
import { preferenceTable } from '@data/db/schemas/preference'
import type { InsertUserModelRow } from '@data/db/schemas/userModel'
import { userModelTable } from '@data/db/schemas/userModel'
import type { InsertUserProviderRow } from '@data/db/schemas/userProvider'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { insertManyWithOrderKey } from '@data/services/utils/orderKey'
import { loggerService } from '@logger'
import {
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_API_BASE_URL,
  CHERRYAI_DEFAULT_MODEL_CONTEXT_WINDOW,
  CHERRYAI_DEFAULT_MODEL_GROUP,
  CHERRYAI_DEFAULT_MODEL_ID,
  CHERRYAI_DEFAULT_MODEL_NAME,
  CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
  CHERRYAI_PROVIDER_ID,
  CHERRYAI_PROVIDER_NAME
} from '@shared/data/presets/cherryai'
import type { ModelCapability } from '@shared/data/types/model'

import type { DbOrTx, DbType, ISeeder } from '../../types'
import { hashObject } from '../hashObject'
import { SEED_KEY_PREFIX } from '../SeedRunner'

const logger = loggerService.withContext('CherryAiDefaultModelSeeder')

// Bump when the repair logic changes so existing installs re-run it once.
const SEEDER_REVISION = 2
const SEEDER_NAME = 'cherryaiDefaultModel'
const MODEL_PREFERENCE_ORIGIN_PREFIX = `${SEED_KEY_PREFIX}${SEEDER_NAME}.preference.`
const MANAGED_CHERRY_PROVIDER_IDS = [CHERRYAI_PROVIDER_ID, CHERRY_CLOUD_PROVIDER_ID]

const DEFAULT_MODEL_PREFERENCE_SCOPE = 'default' as const
export const DEFAULT_MODEL_PREFERENCE_KEYS = [
  'chat.default_model_id',
  'feature.quick_assistant.model_id',
  'feature.translate.model_id'
] as const

type TxLike = Pick<DbType, 'select' | 'insert' | 'update'>
type ManagedCherryProviderRow = Omit<InsertUserProviderRow, 'orderKey'>
type CherryAiDefaultModelRow = Omit<InsertUserModelRow, 'orderKey'>
type DefaultModelPreferenceRow = {
  scope: typeof DEFAULT_MODEL_PREFERENCE_SCOPE
  key: (typeof DEFAULT_MODEL_PREFERENCE_KEYS)[number]
  value: typeof CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
}

function createCherryAiProviderRow(): ManagedCherryProviderRow {
  return {
    providerId: CHERRYAI_PROVIDER_ID,
    presetProviderId: CHERRYAI_PROVIDER_ID,
    name: CHERRYAI_PROVIDER_NAME,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: CHERRYAI_API_BASE_URL
      }
    },
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    authConfig: null,
    providerSettings: null,
    isEnabled: true
  }
}

function createCherryCloudProviderRow(): ManagedCherryProviderRow {
  return {
    providerId: CHERRY_CLOUD_PROVIDER_ID,
    presetProviderId: CHERRYAI_PROVIDER_ID,
    name: CHERRYAI_PROVIDER_NAME,
    endpointConfigs: null,
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    authConfig: null,
    providerSettings: null,
    isEnabled: true
  }
}

function createCherryAiDefaultModelRow(): CherryAiDefaultModelRow {
  return {
    id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
    providerId: CHERRYAI_PROVIDER_ID,
    modelId: CHERRYAI_DEFAULT_MODEL_ID,
    presetModelId: null,
    name: CHERRYAI_DEFAULT_MODEL_NAME,
    description: null,
    group: CHERRYAI_DEFAULT_MODEL_GROUP,
    capabilities: [] as ModelCapability[],
    inputModalities: null,
    outputModalities: null,
    endpointTypes: null,
    contextWindow: CHERRYAI_DEFAULT_MODEL_CONTEXT_WINDOW,
    maxInputTokens: null,
    maxOutputTokens: null,
    supportsStreaming: true,
    reasoning: null,
    parameters: null,
    pricing: null,
    isEnabled: true,
    isHidden: false,
    isDeprecated: false,
    notes: null
  }
}

// Users cannot toggle managed providers, so a disabled row is corruption; it silently empties the model selector.
function enableManagedCherryProvidersTx(tx: TxLike): void {
  const disabled = tx
    .select({ providerId: userProviderTable.providerId })
    .from(userProviderTable)
    .where(
      and(inArray(userProviderTable.providerId, MANAGED_CHERRY_PROVIDER_IDS), eq(userProviderTable.isEnabled, false))
    )
    .all()
    .map((row) => row.providerId)
  if (disabled.length === 0) return

  tx.update(userProviderTable).set({ isEnabled: true }).where(inArray(userProviderTable.providerId, disabled)).run()
  logger.warn('Self-healed disabled managed Cherry providers', { providerIds: disabled })
}

// Exported solely for v1->v2 migration reuse; make private when migration support is dropped.
export function ensureCherryAiDefaultProviderAndModelTx(tx: DbOrTx): void {
  const insertedProviderCount = providerService.batchUpsertTx(tx, [createCherryAiProviderRow()])
  if (insertedProviderCount > 0) {
    logger.warn('Self-healed missing CherryAI default provider', { providerId: CHERRYAI_PROVIDER_ID })
  }

  const insertedCloudProviderCount = providerService.batchUpsertTx(tx, [createCherryCloudProviderRow()])
  if (insertedCloudProviderCount > 0) {
    logger.warn('Self-healed missing Cherry Cloud provider', { providerId: CHERRY_CLOUD_PROVIDER_ID })
  }

  enableManagedCherryProvidersTx(tx)

  const [existing] = tx
    .select({ id: userModelTable.id, contextWindow: userModelTable.contextWindow })
    .from(userModelTable)
    .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
    .limit(1)
    .all()

  if (existing) {
    // Rows seeded before the window was known disable compaction and overflow recovery for this model.
    if (existing.contextWindow == null) {
      tx.update(userModelTable)
        .set({ contextWindow: CHERRYAI_DEFAULT_MODEL_CONTEXT_WINDOW })
        .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
        .run()
    }
    return
  }

  logger.warn('Self-healed missing CherryAI default model', { modelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID })
  insertManyWithOrderKey(tx, userModelTable, [createCherryAiDefaultModelRow()], {
    pkColumn: userModelTable.id,
    scope: eq(userModelTable.providerId, CHERRYAI_PROVIDER_ID)
  })
}

function createDefaultModelPreferenceRows(): DefaultModelPreferenceRow[] {
  return DEFAULT_MODEL_PREFERENCE_KEYS.map((key) => ({
    scope: DEFAULT_MODEL_PREFERENCE_SCOPE,
    key,
    value: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
  }))
}

function ensureDefaultModelPreferencesTx(tx: TxLike): void {
  for (const { scope, key, value } of createDefaultModelPreferenceRows()) {
    const [existing] = tx
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, scope), eq(preferenceTable.key, key)))
      .limit(1)
      .all()

    if (!existing) {
      logger.warn('Self-healed missing default model preference', { key, value })
      const seededAt = Date.now()
      tx.insert(preferenceTable)
        .values({
          scope,
          key,
          value,
          createdAt: seededAt,
          updatedAt: seededAt
        })
        .run()
      // oxlint-disable-next-line syntax/no-restricted-syntax -- Replace only the origin of the row just inserted.
      tx.insert(appStateTable)
        .values({ key: MODEL_PREFERENCE_ORIGIN_PREFIX + key, value: seededAt })
        .onConflictDoUpdate({ target: appStateTable.key, set: { value: seededAt } })
        .run()
    }
  }
}

export function readSeededCherryAiDefaultModelKeys(tx: TxLike) {
  const defaults = tx
    .select()
    .from(preferenceTable)
    .where(
      and(
        eq(preferenceTable.scope, DEFAULT_MODEL_PREFERENCE_SCOPE),
        inArray(preferenceTable.key, DEFAULT_MODEL_PREFERENCE_KEYS)
      )
    )
    .all()
  const legacyKey = SEED_KEY_PREFIX + SEEDER_NAME
  const origins = new Map(
    tx
      .select({ key: appStateTable.key, value: appStateTable.value, createdAt: appStateTable.createdAt })
      .from(appStateTable)
      .where(
        inArray(appStateTable.key, [
          legacyKey,
          ...DEFAULT_MODEL_PREFERENCE_KEYS.map((key) => MODEL_PREFERENCE_ORIGIN_PREFIX + key)
        ])
      )
      .all()
      .map((row) => [row.key, row])
  )
  // For older profiles, recognize only a row that matches the original seed journal timestamp.
  return new Set(
    defaults.flatMap(({ key, value, createdAt, updatedAt }) => {
      if (value !== CHERRYAI_DEFAULT_UNIQUE_MODEL_ID || createdAt !== updatedAt) return []
      const origin = origins.get(MODEL_PREFERENCE_ORIGIN_PREFIX + key)
      const seededAt = origin ? origin.value : origins.get(legacyKey)?.createdAt
      return updatedAt === seededAt ? [key] : []
    })
  )
}

function ensureCherryAiDefaultModelSetupTx(tx: DbOrTx): void {
  ensureCherryAiDefaultProviderAndModelTx(tx)
  ensureDefaultModelPreferencesTx(tx)
}

export class CherryAiDefaultModelSeeder implements ISeeder {
  readonly name = SEEDER_NAME
  readonly description = 'Ensure CherryAI providers, default model, and default model preferences'
  readonly version: string

  constructor() {
    this.version = hashObject({
      revision: SEEDER_REVISION,
      provider: createCherryAiProviderRow(),
      cloudProvider: createCherryCloudProviderRow(),
      model: createCherryAiDefaultModelRow(),
      preferences: createDefaultModelPreferenceRows()
    })
  }

  run(db: DbType): void {
    db.transaction((tx) => ensureCherryAiDefaultModelSetupTx(tx))
  }
}
