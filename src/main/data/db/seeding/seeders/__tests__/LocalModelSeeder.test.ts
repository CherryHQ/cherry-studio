import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { appStateTable } from '@data/db/schemas/appState'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { LocalModelSeeder } from '@data/db/seeding/seeders/LocalModelSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import {
  HARRIER_EMBEDDING_MODEL_ID,
  HARRIER_EMBEDDING_MODEL_NAME,
  HARRIER_EMBEDDING_UNIQUE_MODEL_ID,
  LOCAL_EMBEDDING_MODEL_ID,
  LOCAL_EMBEDDING_PROVIDER_ID,
  LOCAL_EMBEDDING_UNIQUE_MODEL_ID
} from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

describe('LocalModelSeeder', () => {
  const dbh = setupTestDatabase()

  function readProvider() {
    return dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, LOCAL_EMBEDDING_PROVIDER_ID))
      .limit(1)
      .then((rows) => rows[0])
  }

  function readModel(id: string = LOCAL_EMBEDDING_UNIQUE_MODEL_ID) {
    return dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.id, id))
      .limit(1)
      .then((rows) => rows[0])
  }

  it('seeds the enabled local embedding provider and both visible builtin models', async () => {
    new LocalModelSeeder().run(dbh.db)

    expect(await readProvider()).toMatchObject({
      providerId: LOCAL_EMBEDDING_PROVIDER_ID,
      presetProviderId: LOCAL_EMBEDDING_PROVIDER_ID
    })

    const model = await readModel()
    expect(model).toMatchObject({
      id: LOCAL_EMBEDDING_UNIQUE_MODEL_ID,
      providerId: LOCAL_EMBEDDING_PROVIDER_ID,
      modelId: LOCAL_EMBEDDING_MODEL_ID,
      supportsStreaming: false
    })
    expect(model?.capabilities).toContain(MODEL_CAPABILITY.EMBEDDING)

    const harrier = await readModel(HARRIER_EMBEDDING_UNIQUE_MODEL_ID)
    expect(harrier).toMatchObject({
      id: HARRIER_EMBEDDING_UNIQUE_MODEL_ID,
      providerId: LOCAL_EMBEDDING_PROVIDER_ID,
      modelId: HARRIER_EMBEDDING_MODEL_ID,
      name: HARRIER_EMBEDDING_MODEL_NAME,
      isEnabled: true,
      isHidden: false,
      supportsStreaming: false
    })
    expect(harrier?.capabilities).toContain(MODEL_CAPABILITY.EMBEDDING)
  })

  it('is idempotent, preserves provider values, and refreshes the built-in model name', async () => {
    const seeder = new LocalModelSeeder()
    seeder.run(dbh.db)
    await dbh.db
      .update(userProviderTable)
      .set({ name: 'Existing Local Provider' })
      .where(eq(userProviderTable.providerId, LOCAL_EMBEDDING_PROVIDER_ID))
    await dbh.db
      .update(userModelTable)
      .set({ name: 'Existing Local Model' })
      .where(eq(userModelTable.id, LOCAL_EMBEDDING_UNIQUE_MODEL_ID))

    seeder.run(dbh.db)

    expect((await readProvider())?.name).toBe('Existing Local Provider')
    const models = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.providerId, LOCAL_EMBEDDING_PROVIDER_ID))
    expect(models).toHaveLength(2)
  })

  it('backfills the Harrier model through SeedRunner when the journal predates it', async () => {
    const seeder = new LocalModelSeeder()
    new SeedRunner(dbh.db).runAll([seeder])
    // Simulate a pre-Harrier install: only the Qwen row exists and the journal
    // still carries the version from before the Harrier row was added.
    await dbh.db.delete(userModelTable).where(eq(userModelTable.id, HARRIER_EMBEDDING_UNIQUE_MODEL_ID))
    await dbh.db
      .update(appStateTable)
      .set({ value: { version: 'pre-harrier' } })
      .where(eq(appStateTable.key, `seed:${seeder.name}`))

    new SeedRunner(dbh.db).runAll([seeder])

    const harrier = await readModel(HARRIER_EMBEDDING_UNIQUE_MODEL_ID)
    expect(harrier).toMatchObject({
      modelId: HARRIER_EMBEDDING_MODEL_ID,
      name: HARRIER_EMBEDDING_MODEL_NAME,
      isEnabled: true,
      isHidden: false
    })
    expect(
      dbh.db
        .select()
        .from(appStateTable)
        .where(eq(appStateTable.key, `seed:${seeder.name}`))
        .get()?.value
    ).toEqual({ version: seeder.version })

    // With the journal current, a second pass does not duplicate the rows.
    new SeedRunner(dbh.db).runAll([seeder])
    const models = await dbh.db
      .select()
      .from(userModelTable)
      .where(eq(userModelTable.providerId, LOCAL_EMBEDDING_PROVIDER_ID))
    expect(models).toHaveLength(2)
  })

  it('seeds the chat provider without creating uninstalled model rows', () => {
    new LocalModelSeeder().run(dbh.db)
    expect(
      dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, LOCAL_LLM_PROVIDER_ID)).get()
    ).toBeDefined()
    expect(
      dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, LOCAL_LLM_PROVIDER_ID)).all()
    ).toEqual([])
  })
})
