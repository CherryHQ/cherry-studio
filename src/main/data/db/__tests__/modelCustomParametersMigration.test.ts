import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import { userProviderTable } from '@data/db/schemas/userProvider'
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
    dbh.db
      .insert(userProviderTable)
      .values(providerIds.map((providerId, index) => ({ providerId, name: providerId, orderKey: `a${index}` })))
      .run()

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
      { id: 'ast-1', name: 'First', modelId: modelA, parameters: [shared, first] },
      { id: 'ast-2', name: 'Second', modelId: modelA, parameters: [{ ...shared, value: 1 }, shared, second] },
      { id: 'ast-3', name: 'Separate', modelId: modelB, parameters: [separate] },
      { id: 'ast-4', name: 'Unbound', modelId: null, parameters: [shared] },
      { id: 'ast-5', name: 'Managed', modelId: managedModel, parameters: [shared] }
    ]
    const insertAssistant = dbh.sqlite.prepare(
      `INSERT INTO assistant (id, name, model_id, order_key, emoji, prompt, description, settings, created_at, updated_at)
       VALUES (?, ?, ?, ?, '🌟', '', '', ?, 1, 1)`
    )
    assistants.forEach(({ id, name, modelId, parameters }, index) => {
      insertAssistant.run(
        id,
        name,
        modelId,
        `a${index}`,
        JSON.stringify({ ...DEFAULT_ASSISTANT_SETTINGS, customParameters: parameters, enableWebSearch: true })
      )
    })

    const migrations = resolve('migrations/sqlite-drizzle')
    applyMigrations(dbh.db, migrations)
    expect(modelService.getByKey('provider-a', 'model').customParameters).toEqual([shared])
    expect(modelService.getByKey('provider-b', 'model').customParameters).toEqual([separate])
    expect(modelService.getByKey('cherryai-subscription', 'model').customParameters).toBeUndefined()
    const upgraded = dbh.db.select().from(agentTable).all()
    expect(upgraded.map(({ name }) => name).sort()).toEqual(assistants.map(({ name }) => name).sort())
    for (const { configuration, disabledTools } of upgraded) {
      expect(configuration as Record<string, unknown> | null).not.toHaveProperty('customParameters')
      expect(disabledTools ?? []).not.toContain('builtin_web_search')
    }
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])

    modelService.update('provider-a', 'model', { customParameters: [] })
    applyMigrations(dbh.db, migrations)
    expect(modelService.getByKey('provider-a', 'model').customParameters).toEqual([])
  })
})
