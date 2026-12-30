import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { generateOrderKeySequence } from '@data/services/utils/orderKey'
import { createUniqueModelId } from '@shared/data/types/model'

import { AiStreamAdmissionError } from '../../admission'
import { resolveModels } from '../modelResolution'

describe('modelResolution — disabled provider enforcement (#29970)', () => {
  const dbh = setupTestDatabase()
  const AIMOCK_MODEL_ID = createUniqueModelId('aimock', 'gpt-4o-mini')
  const ENABLED_MODEL_ID = createUniqueModelId('openai', 'gpt-4o')

  beforeEach(async () => {
    const [p1, p2, m1, m2] = generateOrderKeySequence(4)
    await dbh.db.insert(userProviderTable).values([
      { providerId: 'aimock', name: 'aimock (local mock)', isEnabled: true, orderKey: p1 },
      { providerId: 'openai', name: 'OpenAI', isEnabled: true, orderKey: p2 }
    ])
    await dbh.db.insert(userModelTable).values([
      {
        id: AIMOCK_MODEL_ID,
        providerId: 'aimock',
        modelId: 'gpt-4o-mini',
        presetModelId: 'gpt-4o-mini',
        name: 'gpt-4o-mini',
        isEnabled: true,
        isHidden: false,
        orderKey: m1
      },
      {
        id: ENABLED_MODEL_ID,
        providerId: 'openai',
        modelId: 'gpt-4o',
        presetModelId: 'gpt-4o',
        name: 'GPT-4o',
        isEnabled: true,
        isHidden: false,
        orderKey: m2
      }
    ])
  })

  it('rejects resolving a model after its provider is disabled', () => {
    expect(resolveModels([AIMOCK_MODEL_ID], AIMOCK_MODEL_ID)).toHaveLength(1)

    dbh.db.update(userProviderTable).set({ isEnabled: false }).where(eq(userProviderTable.providerId, 'aimock')).run()

    let thrown: unknown
    try {
      resolveModels([AIMOCK_MODEL_ID], AIMOCK_MODEL_ID)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AiStreamAdmissionError)
    expect((thrown as AiStreamAdmissionError).reason).toBe('PROVIDER_DISABLED')
  })

  it('rejects multi-model sends when any selected model belongs to a disabled provider', () => {
    dbh.db.update(userProviderTable).set({ isEnabled: false }).where(eq(userProviderTable.providerId, 'aimock')).run()

    expect(() => resolveModels([ENABLED_MODEL_ID, AIMOCK_MODEL_ID], ENABLED_MODEL_ID)).toThrow(AiStreamAdmissionError)
  })

  it('allows resolving again after the provider is re-enabled', () => {
    dbh.db.update(userProviderTable).set({ isEnabled: false }).where(eq(userProviderTable.providerId, 'aimock')).run()

    expect(() => resolveModels(undefined, AIMOCK_MODEL_ID)).toThrow(AiStreamAdmissionError)

    dbh.db.update(userProviderTable).set({ isEnabled: true }).where(eq(userProviderTable.providerId, 'aimock')).run()

    const resolved = resolveModels(undefined, AIMOCK_MODEL_ID)
    expect(resolved.map((model) => model.id)).toEqual([AIMOCK_MODEL_ID])
  })
})
