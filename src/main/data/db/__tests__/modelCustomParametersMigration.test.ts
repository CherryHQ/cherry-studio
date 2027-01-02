import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { assistantTable } from '@data/db/schemas/assistant'
import { modelService } from '@data/services/ModelService'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { createUniqueModelId, type CustomParameter } from '@shared/data/types/model'

describe('model custom parameters migrate-forward', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0050_model_custom_parameters' })

  it('promotes agreed values per provider model and clears legacy fields after migrating agreed values', () => {
    const modelA = createUniqueModelId('provider-a', 'model')
    const modelB = createUniqueModelId('provider-b', 'model')
    const managedModel = createUniqueModelId('cherryai-subscription', 'model')
    const providerIds = ['provider-a', 'provider-b', 'cherryai-subscription']
    // Raw SQL, not the drizzle table: this database is migrated only up to 0050, so the table has no
    // columns added later (endpoint_revisions, for one) and a schema-shaped insert would fail here.
    const insertProvider = dbh.sqlite.prepare(`INSERT INTO user_provider
      (provider_id, name, is_enabled, order_key, created_at, updated_at)
      VALUES (?, ?, 0, ?, 1, 1)`)
    providerIds.forEach((providerId, index) => insertProvider.run(providerId, providerId, `a${index}`))

    const insertModel = dbh.sqlite.prepare(`INSERT INTO user_model
      (id, provider_id, model_id, name, capabilities, supports_streaming, order_key, created_at, updated_at)
      VALUES (?, ?, 'model', 'Test model', '[]', 1, 'a0', 1, 1)`)
    insertModel.run(modelA, 'provider-a')
    insertModel.run(modelB, 'provider-b')
    insertModel.run(managedModel, 'cherryai-subscription')
    const shared: CustomParameter = { name: 'seed', type: 'number', value: 7 }
    const first: CustomParameter = { name: 'stop', type: 'string', value: 'first' }
    const second: CustomParameter = { name: 'stop', type: 'string', value: 'second' }
    const separate: CustomParameter = { name: 'stop', type: 'string', value: 'unrelated provider' }
    const assistants = [
      { name: 'First', modelId: modelA, parameters: [shared, first] },
      { name: 'Second', modelId: modelA, parameters: [{ ...shared, value: 1 }, shared, second] },
      { name: 'Separate', modelId: modelB, parameters: [separate] },
      { name: 'Unbound', modelId: null, parameters: [shared] },
      { name: 'Managed', modelId: managedModel, parameters: [shared] }
    ]
    dbh.db
      .insert(assistantTable)
      .values(
        assistants.map(({ name, modelId, parameters }, index) => ({
          name,
          modelId,
          orderKey: `a${index}`,
          emoji: '🌟',
          settings: { ...DEFAULT_ASSISTANT_SETTINGS, customParameters: parameters, enableWebSearch: true }
        }))
      )
      .run()

    const migrations = resolve('migrations/sqlite-drizzle')
    applyMigrations(dbh.db, migrations)
    expect(modelService.getByKey('provider-a', 'model').customParameters).toEqual([shared])
    expect(modelService.getByKey('provider-b', 'model').customParameters).toEqual([separate])
    expect(modelService.getByKey('cherryai-subscription', 'model').customParameters).toBeUndefined()
    const upgraded = dbh.db.select().from(assistantTable).all()
    expect(upgraded.map(({ name }) => name).sort()).toEqual(assistants.map(({ name }) => name).sort())
    for (const { settings } of upgraded) {
      expect(settings.enableWebSearch).toBe(true)
      expect(settings).not.toHaveProperty('customParameters')
    }
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])

    modelService.update('provider-a', 'model', { customParameters: [] })
    applyMigrations(dbh.db, migrations)
    expect(modelService.getByKey('provider-a', 'model').customParameters).toEqual([])
  })
})
