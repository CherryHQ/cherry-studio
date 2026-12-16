import path from 'node:path'

import { replayMigration, setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import { UpdateModelSchema } from '@shared/data/api/schemas/models'

const key = generateOrderKeyBetween(null, null)
describe('persisted model reasoning intent', () => {
  const dbh = setupTestDatabase()
  beforeEach(() => {
    vi.mocked(application.getPath).mockImplementation((namespace, filename) =>
      path.join(
        process.cwd(),
        namespace === 'feature.provider_registry.data'
          ? 'packages/provider-registry/data'
          : '.context/missing-registry',
        filename ?? ''
      )
    )
    providerRegistryService.clearCache()
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'relay', name: 'Relay', orderKey: key, defaultChatEndpoint: 'openai-chat-completions' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'relay::gpt-6.1-sol',
        providerId: 'relay',
        modelId: 'gpt-6.1-sol',
        name: 'Luna',
        orderKey: key,
        capabilities: ['reasoning'],
        supportsStreaming: true
      })
      .run()
  })
  it('keeps disjoint stale-editor patches, survives reconciliation and restores defaults on reset', () => {
    modelService.update('relay', 'gpt-6.1-sol', { reasoningOverrides: { model: { levels: ['low', 'high', 'xhigh'] } } })
    modelService.update('relay', 'gpt-6.1-sol', { reasoningOverrides: { model: { effortMap: { max: 'xhigh' } } } })
    modelService.reconcileForProvider('relay', {
      toAdd: [
        {
          dto: {
            providerId: 'relay',
            modelId: 'another-model',
            name: 'Another',
            capabilities: [],
            supportsStreaming: true
          }
        }
      ],
      toRemove: []
    })
    providerRegistryService.clearCache()
    const restored = modelService.getByKey('relay', 'gpt-6.1-sol')
    expect(restored.reasoningOverrides?.model).toEqual({
      levels: ['low', 'high', 'xhigh'],
      effortMap: { max: 'xhigh' }
    })
    expect(restored.reasoning?.selectableEfforts).not.toContain('max')
    expect(
      modelService.update('relay', 'gpt-6.1-sol', { reasoningOverrides: null }).reasoning?.selectableEfforts
    ).toContain('max')
  })
  it('validates the merged latest row atomically and retains it after an invalid patch', () => {
    modelService.update('relay', 'gpt-6.1-sol', {
      reasoningOverrides: { model: { levels: ['low', 'high'], effortMap: { max: 'high' } } }
    })
    expect(() =>
      modelService.update('relay', 'gpt-6.1-sol', {
        name: 'Should roll back',
        reasoningOverrides: { model: { levels: ['low'] } }
      })
    ).toThrow()
    const row = modelService.getByKey('relay', 'gpt-6.1-sol')
    expect(row.name).toBe('Luna')
    expect(row.reasoningOverrides?.model?.levels).toEqual(['low', 'high'])
    const patch = UpdateModelSchema.parse({ reasoningOverrides: { model: { levels: ['low'], effortMap: null } } })
    expect(modelService.update('relay', 'gpt-6.1-sol', patch).reasoningOverrides?.model).toEqual({ levels: ['low'] })
  })
  it('appends the migration without changing populated models and initializes intent to null', () => {
    dbh.sqlite.exec('ALTER TABLE user_model DROP COLUMN reasoning_overrides')
    replayMigration(dbh, '0060_dazzling_quasimodo')
    const row = modelService.getByKey('relay', 'gpt-6.1-sol')
    expect(row.name).toBe('Luna')
    expect(row.reasoningOverrides).toBeNull()
    expect(row.capabilities).toContain('reasoning')
  })
})
