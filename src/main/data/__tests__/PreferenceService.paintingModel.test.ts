import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { and, eq } from 'drizzle-orm'
import { afterEach, expect, it, vi } from 'vitest'

import { modelHandlers } from '@data/api/handlers/models'
import { providerHandlers } from '@data/api/handlers/providers'
import { preferenceTable } from '@data/db/schemas/preference'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { generateOrderKeySequence } from '@data/services/utils/orderKey'
import { BaseService } from '@main/core/lifecycle'
import { MODEL_CAPABILITY, type UniqueModelId } from '@shared/data/types/model'

import { PreferenceService } from '../PreferenceService'

vi.unmock('@main/data/PreferenceService')

const dbh = setupTestDatabase()
const paintingKey = 'feature.paintings.default_model_id'
const paintingId = 'custom-painting::image-model'
const unrelatedId = 'custom-painting::spare-model'
const missingId = 'custom-painting::removed-model'
const savedDefaults = {
  'chat.default_model_id': 'custom-text::chat',
  'feature.quick_assistant.model_id': 'custom-text::quick',
  'feature.translate.model_id': 'custom-text::translate'
} as const

afterEach(() => MockApplicationUtils.resetServices())

function seed(
  savedPaintingId: string,
  {
    presetModelId = null,
    presetProviderId = null
  }: { presetModelId?: string | null; presetProviderId?: string | null } = {}
) {
  const [textOrder, paintingOrder] = generateOrderKeySequence(2)
  dbh.db
    .insert(userProviderTable)
    .values([
      { providerId: 'custom-text', name: 'My text provider', isEnabled: true, orderKey: textOrder },
      { providerId: 'custom-painting', name: 'My painting provider', presetProviderId, orderKey: paintingOrder }
    ])
    .run()

  const textOrderKeys = generateOrderKeySequence(3)
  const textModels = ['chat', 'quick', 'translate'].map((modelId, index) => ({
    id: `custom-text::${modelId}`,
    providerId: 'custom-text',
    modelId,
    name: modelId,
    capabilities: [],
    supportsStreaming: true,
    orderKey: textOrderKeys[index]
  }))
  dbh.db
    .insert(userModelTable)
    .values([
      ...textModels,
      {
        id: paintingId,
        providerId: 'custom-painting',
        modelId: 'image-model',
        name: 'My image model',
        presetModelId,
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        supportsStreaming: false,
        orderKey: textOrder
      },
      {
        id: unrelatedId,
        providerId: 'custom-painting',
        modelId: 'spare-model',
        name: 'My spare model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: paintingOrder
      }
    ])
    .run()

  dbh.db
    .insert(preferenceTable)
    .values(
      Object.entries({ ...savedDefaults, [paintingKey]: savedPaintingId }).map(([key, value]) => ({
        scope: 'default',
        key,
        value
      }))
    )
    .run()
}

async function initializePreferences() {
  BaseService.resetInstances()
  const service = new PreferenceService()
  MockApplicationUtils.setService('PreferenceService', service)
  await service._doInit()
  return service
}

function readSavedPreference(key: string) {
  return dbh.db
    .select({ value: preferenceTable.value })
    .from(preferenceTable)
    .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, key)))
    .get()?.value
}

function expectPaintingPreference(service: PreferenceService, value: string | null) {
  expect(service.get(paintingKey)).toBe(value)
  expect(readSavedPreference(paintingKey)).toBe(value)
}

function deleteModel(uniqueModelId: UniqueModelId) {
  return modelHandlers['/models/:uniqueModelId*'].DELETE({ params: { uniqueModelId } })
}

function bulkDeleteModels(...ids: UniqueModelId[]) {
  return modelHandlers['/models'].DELETE({ query: { ids } })
}

function reconcileModels() {
  return modelHandlers['/providers/:providerId/models:reconcile'].POST({
    params: { providerId: 'custom-painting' },
    body: { toAdd: [], toRemove: [paintingId] }
  })
}

it.each([
  { scenario: 'a removed model', savedId: missingId, presetProviderId: null, expected: null },
  { scenario: 'an invalid model ID', savedId: 'invalid-id', presetProviderId: null, expected: null },
  { scenario: 'a retired provider preset', savedId: paintingId, presetProviderId: 'hunyuan', expected: null },
  { scenario: 'a model on a disabled provider', savedId: paintingId, presetProviderId: null, expected: paintingId }
])('repairs only the painting preference at startup for $scenario', async ({ savedId, presetProviderId, expected }) => {
  seed(savedId, { presetProviderId })
  const models = dbh.db.select().from(userModelTable).all()
  const providers = dbh.db.select().from(userProviderTable).all()

  const service = await initializePreferences()

  expectPaintingPreference(service, expected)
  for (const key of Object.keys(savedDefaults) as (keyof typeof savedDefaults)[]) {
    expect(service.get(key)).toBe(savedDefaults[key])
    expect(readSavedPreference(key)).toBe(savedDefaults[key])
  }
  expect(dbh.db.select().from(userModelTable).all()).toEqual(models)
  expect(dbh.db.select().from(userProviderTable).all()).toEqual(providers)
})

it.each([
  { entry: 'single model delete', remove: () => deleteModel(paintingId) },
  { entry: 'bulk model delete', remove: () => bulkDeleteModels(paintingId, unrelatedId) },
  { entry: 'preset-backed model reconcile', remove: reconcileModels, presetModelId: 'image-model' },
  {
    entry: 'provider delete',
    remove: () => providerHandlers['/providers/:providerId'].DELETE({ params: { providerId: 'custom-painting' } })
  }
])('clears the stored painting model after $entry', async ({ remove, presetModelId }) => {
  seed(paintingId, { presetModelId })
  const service = await initializePreferences()

  await remove()

  expect(dbh.db.select().from(userModelTable).where(eq(userModelTable.id, paintingId)).get()).toBeUndefined()
  expectPaintingPreference(service, null)
})

it('preserves the painting model when reconcile protects the custom model', async () => {
  seed(paintingId)
  const service = await initializePreferences()

  await reconcileModels()

  expect(dbh.db.select().from(userModelTable).where(eq(userModelTable.id, paintingId)).get()).toBeDefined()
  expectPaintingPreference(service, paintingId)
})

it('preserves the painting preference when an unrelated model is deleted', async () => {
  seed(paintingId)
  const service = await initializePreferences()

  await deleteModel(unrelatedId)

  expect(dbh.db.select().from(userModelTable).where(eq(userModelTable.id, unrelatedId)).get()).toBeUndefined()
  expectPaintingPreference(service, paintingId)
})

it('preserves the painting model when a bulk delete fails on a missing model', async () => {
  seed(paintingId)
  const service = await initializePreferences()

  await expect(bulkDeleteModels(paintingId, missingId)).rejects.toMatchObject({ status: 404 })

  expect(dbh.db.select().from(userModelTable).where(eq(userModelTable.id, paintingId)).get()).toBeDefined()
  expectPaintingPreference(service, paintingId)
})
