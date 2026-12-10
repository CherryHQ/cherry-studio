import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { pinTable } from '@data/db/schemas/pin'
import { preferenceTable } from '@data/db/schemas/preference'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import {
  CherryAiDefaultModelSeeder,
  DEFAULT_MODEL_PREFERENCE_KEYS
} from '@data/db/seeding/seeders/cherryaiDefaultModelSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { modelService } from '@data/services/ModelService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import {
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_API_BASE_URL,
  CHERRYAI_DEFAULT_MODEL_ID,
  CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
  CHERRYAI_PROVIDER_ID
} from '@shared/data/presets/cherryai'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

describe('CherryAiDefaultModelSeeder', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    mockMainLoggerService.warn.mockClear()
  })

  async function readPreferenceValue(key: string) {
    const [preference] = await dbh.db
      .select()
      .from(preferenceTable)
      .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, key)))
      .limit(1)
    return preference?.value
  }

  it('seeds branded CherryAI providers, Qwen model, and missing default model preferences', async () => {
    new CherryAiDefaultModelSeeder().run(dbh.db)

    const [provider] = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, CHERRYAI_PROVIDER_ID))
      .limit(1)
    const [model] = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
      .limit(1)
    const [cloudProvider] = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, CHERRY_CLOUD_PROVIDER_ID))
      .limit(1)

    expect(provider).toMatchObject({
      providerId: CHERRYAI_PROVIDER_ID,
      presetProviderId: CHERRYAI_PROVIDER_ID
    })
    expect(provider?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl).toBe(CHERRYAI_API_BASE_URL)
    expect(cloudProvider).toMatchObject({
      providerId: CHERRY_CLOUD_PROVIDER_ID,
      presetProviderId: CHERRYAI_PROVIDER_ID,
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    })
    expect(model).toMatchObject({
      id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
      providerId: CHERRYAI_PROVIDER_ID,
      modelId: CHERRYAI_DEFAULT_MODEL_ID,
      contextWindow: 131_072
    })
  })

  it('does not overwrite existing non-empty default model preferences', async () => {
    await dbh.db.insert(preferenceTable).values([
      {
        scope: 'default',
        key: 'chat.default_model_id',
        value: 'openai::gpt-4o'
      },
      {
        scope: 'default',
        key: 'feature.quick_assistant.model_id',
        value: 'anthropic::claude-3-haiku'
      },
      {
        scope: 'default',
        key: 'feature.translate.model_id',
        value: 'google::gemini-2.5-flash'
      }
    ])

    new CherryAiDefaultModelSeeder().run(dbh.db)

    expect(await readPreferenceValue('chat.default_model_id')).toBe('openai::gpt-4o')
    expect(await readPreferenceValue('feature.quick_assistant.model_id')).toBe('anthropic::claude-3-haiku')
    expect(await readPreferenceValue('feature.translate.model_id')).toBe('google::gemini-2.5-flash')
  })

  it('preserves existing null default model preferences', async () => {
    await dbh.db.insert(preferenceTable).values(
      DEFAULT_MODEL_PREFERENCE_KEYS.map((key) => ({
        scope: 'default',
        key,
        value: null
      }))
    )

    new CherryAiDefaultModelSeeder().run(dbh.db)

    for (const key of DEFAULT_MODEL_PREFERENCE_KEYS) {
      expect(await readPreferenceValue(key)).toBeNull()
    }
  })

  it('preserves existing empty default model preferences', async () => {
    await dbh.db.insert(preferenceTable).values(
      DEFAULT_MODEL_PREFERENCE_KEYS.map((key) => ({
        scope: 'default',
        key,
        value: ''
      }))
    )

    new CherryAiDefaultModelSeeder().run(dbh.db)

    for (const key of DEFAULT_MODEL_PREFERENCE_KEYS) {
      expect(await readPreferenceValue(key)).toBe('')
    }
  })

  it('preserves an existing CherryAI provider row', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: CHERRYAI_PROVIDER_ID,
      presetProviderId: CHERRYAI_PROVIDER_ID,
      name: 'Renamed CherryAI',
      orderKey: generateOrderKeyBetween(null, null)
    })

    new CherryAiDefaultModelSeeder().run(dbh.db)

    const [provider] = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, CHERRYAI_PROVIDER_ID))
      .limit(1)
    const [model] = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, CHERRYAI_DEFAULT_UNIQUE_MODEL_ID))
      .limit(1)

    expect(provider?.name).toBe('Renamed CherryAI')
    expect(model?.id).toBe(CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
  })
})

describe('CherryAiDefaultModelSeeder on a populated pre-upgrade database', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0052_silky_nighthawk' })
  const journalKey = 'seed:cherryaiDefaultModel'
  const oldVersion = '53f35bc973d306f2b5f6e63a22c1e2ed49bf5cbd1cd72ac0721a782297faf71c'

  it.each([
    { contextWindow: null, expectedWindow: 131_072 },
    { contextWindow: 65_536, expectedWindow: 65_536 }
  ])(
    'upgrades a model with contextWindow $contextWindow while preserving user state',
    ({ contextWindow, expectedWindow }) => {
      const { db, sqlite } = dbh
      db.insert(appStateTable)
        .values([
          { key: 'seedRunner:bootstrapCompleted', value: { completedAt: 1 } },
          { key: journalKey, value: { version: oldVersion } }
        ])
        .run()
      const provider = db
        .insert(userProviderTable)
        .values({
          providerId: CHERRYAI_PROVIDER_ID,
          presetProviderId: CHERRYAI_PROVIDER_ID,
          name: 'Renamed CherryAI',
          orderKey: 'a0'
        })
        .returning()
        .get()
      const model = db
        .insert(userModelTable)
        .values({
          id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
          providerId: CHERRYAI_PROVIDER_ID,
          modelId: CHERRYAI_DEFAULT_MODEL_ID,
          name: 'My Qwen',
          capabilities: [],
          supportsStreaming: true,
          contextWindow,
          notes: 'Keep these notes',
          orderKey: 'a0',
          createdAt: 1,
          updatedAt: 1
        })
        .returning()
        .get()
      const assistant = db
        .insert(assistantTable)
        .values({
          name: 'My assistant',
          emoji: '🌟',
          modelId: model.id,
          settings: DEFAULT_ASSISTANT_SETTINGS,
          orderKey: 'a0'
        })
        .returning()
        .get()
      const pin = db
        .insert(pinTable)
        .values({
          entityType: 'model',
          entityId: model.id,
          orderKey: 'a0'
        })
        .returning()
        .get()
      const preferences = db
        .insert(preferenceTable)
        .values([
          { key: 'chat.default_model_id', value: 'openai::gpt-4o' },
          { key: 'feature.quick_assistant.model_id', value: null },
          { key: 'feature.translate.model_id', value: '' }
        ])
        .returning()
        .all()

      applyMigrations(db, resolve('migrations/sqlite-drizzle'))
      const runner = new SeedRunner(db)
      const seeder = new CherryAiDefaultModelSeeder()
      runner.runAll([seeder])

      const upgraded = db.select().from(userModelTable).where(eq(userModelTable.id, model.id)).get()
      const journal = db.select().from(appStateTable).where(eq(appStateTable.key, journalKey)).get()
      expect.soft(upgraded?.contextWindow).toBe(expectedWindow)
      expect.soft(modelService.getByKey('cherryai', 'qwen').contextWindow).toBe(expectedWindow)
      expect.soft(journal?.value).toEqual({ version: seeder.version })
      expect.soft(journal?.value).not.toEqual({ version: oldVersion })
      expect(
        db.select().from(userProviderTable).where(eq(userProviderTable.providerId, provider.providerId)).get()
      ).toEqual(provider)
      expect(db.select().from(assistantTable).all()).toEqual([assistant])
      expect(db.select().from(pinTable).all()).toEqual([pin])
      expect(db.select().from(preferenceTable).all()).toEqual(preferences)
      expect(sqlite.pragma('foreign_key_check')).toEqual([])
      if (contextWindow === null) {
        expect.soft(upgraded?.updatedAt).toBeGreaterThan(model.updatedAt)
        expect.soft(upgraded).toEqual({ ...model, contextWindow: expectedWindow, updatedAt: upgraded?.updatedAt })
      } else {
        expect(upgraded).toEqual(model)
      }

      const writes = () => sqlite.prepare('SELECT total_changes() AS count').get()
      const beforeRestart = writes()
      new SeedRunner(db).runAll([new CherryAiDefaultModelSeeder()])
      expect(writes()).toEqual(beforeRestart)
    }
  )
})
