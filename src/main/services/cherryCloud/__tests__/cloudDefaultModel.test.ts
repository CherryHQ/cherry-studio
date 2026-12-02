import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { assistantTable } from '@data/db/schemas/assistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { generateOrderKeySequence } from '@data/services/utils/orderKey'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import type { UniqueModelId } from '@shared/data/types/model'
import type { CherryCloudModelSyncResult } from '@shared/ipc/schemas/cherryCloud'

import { adoptCloudDefaultModel } from '../cloudDefaultModel'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

const SEEDED: UniqueModelId = 'cherryai::qwen'
const CLOUD: UniqueModelId = 'cherryai-subscription::deepseek-free'
const USER: UniqueModelId = 'openai::gpt-5'

const GATEWAY_DEFAULT = new Set(['deepseek-free'])

/** A model sync where the account uses the Cloud model as a plan model; `unusable` and `exhausted` make it ineligible. */
function syncResult(
  features: Array<'agent' | 'general'>,
  { unusable = false, exhausted = false } = {}
): CherryCloudModelSyncResult {
  return {
    entitledModelIds: unusable ? [] : [CLOUD],
    freeModelIds: [],
    availableModelIds: {
      agent: features.includes('agent') ? [CLOUD] : [],
      general: features.includes('general') ? [CLOUD] : []
    },
    quotaExhaustedModelIds: exhausted ? [CLOUD] : [],
    amdActivationRequiredModels: [],
    signInRequiredModels: [],
    catalogModelIds: [CLOUD]
  }
}

describe('adoptCloudDefaultModel', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainCacheServiceUtils.resetMocks()
    const [p1, p2, p3, m1, m2, m3] = generateOrderKeySequence(6)
    dbh.db
      .insert(userProviderTable)
      .values([
        { providerId: 'cherryai', name: 'CherryAI', orderKey: p1 },
        { providerId: 'cherryai-subscription', name: 'Cherry Cloud', orderKey: p2 },
        { providerId: 'openai', name: 'OpenAI', orderKey: p3 }
      ])
      .run()
    dbh.db
      .insert(userModelTable)
      .values(
        [
          [SEEDED, 'cherryai', 'qwen', m1],
          [CLOUD, 'cherryai-subscription', 'deepseek-free', m2],
          [USER, 'openai', 'gpt-5', m3]
        ].map(([id, providerId, modelId, orderKey]) => ({
          id,
          providerId,
          modelId,
          name: modelId,
          capabilities: [],
          supportsStreaming: true,
          endpointTypes: ['anthropic-messages' as const],
          orderKey
        }))
      )
      .run()
  })

  function seedPreferences(defaultModelId: string | null, quickModelId: string | null) {
    const preferences = application.get('PreferenceService')
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', defaultModelId)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', quickModelId)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', null)
    return () => ({
      default: preferences.get('chat.default_model_id'),
      quick: preferences.get('feature.quick_assistant.model_id'),
      translate: preferences.get('feature.translate.model_id')
    })
  }

  function insertAssistants(modelIds: Array<string | null>) {
    const orderKeys = generateOrderKeySequence(modelIds.length)
    dbh.db
      .insert(assistantTable)
      .values(
        modelIds.map((modelId, index) => ({
          id: `assistant-${index}`,
          name: 'Assistant',
          emoji: '🌟',
          settings: DEFAULT_ASSISTANT_SETTINGS,
          modelId,
          orderKey: orderKeys[index]
        }))
      )
      .run()
  }

  function insertAgents(rows: Array<{ id: string; model: string | null; builtinRole?: string }>) {
    const orderKeys = generateOrderKeySequence(rows.length)
    dbh.db
      .insert(agentTable)
      .values(
        rows.map(({ id, model, builtinRole }, index) => ({
          id,
          name: id,
          type: 'claude-code' as const,
          instructions: '',
          model,
          configuration: builtinRole ? { builtin_role: builtinRole } : {},
          orderKey: orderKeys[index]
        }))
      )
      .run()
  }

  const assistantModel = (id: string) =>
    dbh.db.select().from(assistantTable).where(eq(assistantTable.id, id)).get()?.modelId
  const agentModel = (id: string) => dbh.db.select().from(agentTable).where(eq(agentTable.id, id)).get()?.model

  it('moves seeded chat defaults, the seeded assistant and built-in agents onto the Cloud default', async () => {
    const readPreferences = seedPreferences(SEEDED, SEEDED)
    insertAssistants([SEEDED])
    insertAgents([
      { id: 'cherry-assistant', model: null, builtinRole: 'assistant' },
      { id: 'cherry-support', model: SEEDED, builtinRole: 'support' },
      { id: 'user-agent', model: null }
    ])

    await adoptCloudDefaultModel(syncResult(['agent', 'general']), GATEWAY_DEFAULT)

    // An empty translate model keeps following the default model.
    expect(readPreferences()).toEqual({ default: CLOUD, quick: CLOUD, translate: null })
    expect(assistantModel('assistant-0')).toBe(CLOUD)
    expect(agentModel('cherry-assistant')).toBe(CLOUD)
    expect(agentModel('cherry-support')).toBe(CLOUD)
    expect(agentModel('user-agent')).toBeNull()
  })

  it('keeps Qwen when the user reselects it after an earlier adoption and signs in again', async () => {
    const readPreferences = seedPreferences(SEEDED, null)
    insertAgents([{ id: 'cherry-assistant', model: null, builtinRole: 'assistant' }])
    await adoptCloudDefaultModel(syncResult(['agent', 'general']), GATEWAY_DEFAULT)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', SEEDED)
    dbh.db.update(agentTable).set({ model: SEEDED }).where(eq(agentTable.id, 'cherry-assistant')).run()

    await adoptCloudDefaultModel(syncResult(['agent', 'general']), GATEWAY_DEFAULT)

    expect(readPreferences().default).toBe(SEEDED)
    expect(agentModel('cherry-assistant')).toBe(SEEDED)
  })

  it('keeps models the user picked', async () => {
    const readPreferences = seedPreferences(USER, USER)
    insertAssistants([USER])
    insertAgents([{ id: 'cherry-assistant', model: USER, builtinRole: 'assistant' }])

    await adoptCloudDefaultModel(syncResult(['agent', 'general']), GATEWAY_DEFAULT)

    expect(readPreferences()).toEqual({ default: USER, quick: USER, translate: null })
    expect(assistantModel('assistant-0')).toBe(USER)
    expect(agentModel('cherry-assistant')).toBe(USER)
  })

  it('leaves assistants alone once the user has more than the seeded one', async () => {
    seedPreferences(SEEDED, null)
    insertAssistants([SEEDED, SEEDED])

    await adoptCloudDefaultModel(syncResult(['general']), GATEWAY_DEFAULT)

    expect(assistantModel('assistant-0')).toBe(SEEDED)
    expect(assistantModel('assistant-1')).toBe(SEEDED)
  })

  it('applies a Work-only default to built-in agents but not to chat', async () => {
    const readPreferences = seedPreferences(SEEDED, null)
    insertAssistants([SEEDED])
    insertAgents([{ id: 'cherry-assistant', model: null, builtinRole: 'assistant' }])

    await adoptCloudDefaultModel(syncResult(['agent']), GATEWAY_DEFAULT)

    expect(readPreferences().default).toBe(SEEDED)
    expect(assistantModel('assistant-0')).toBe(SEEDED)
    expect(agentModel('cherry-assistant')).toBe(CLOUD)
  })

  it.each([
    { name: 'marks no default', models: syncResult(['agent', 'general']), defaults: new Set<string>() },
    {
      name: 'marks a model the account cannot use',
      models: syncResult(['agent', 'general'], { unusable: true }),
      defaults: GATEWAY_DEFAULT
    },
    {
      name: 'marks a model without quota left',
      models: syncResult(['agent', 'general'], { exhausted: true }),
      defaults: GATEWAY_DEFAULT
    }
  ])('changes nothing when the gateway catalog $name', async ({ models, defaults }) => {
    const readPreferences = seedPreferences(SEEDED, null)
    insertAgents([{ id: 'cherry-assistant', model: null, builtinRole: 'assistant' }])

    await adoptCloudDefaultModel(models, defaults)

    expect(readPreferences().default).toBe(SEEDED)
    expect(agentModel('cherry-assistant')).toBeNull()
  })

  it('still adopts later when the first default was usable for neither chat nor agents', async () => {
    const readPreferences = seedPreferences(SEEDED, null)

    await adoptCloudDefaultModel(syncResult([]), GATEWAY_DEFAULT)
    await adoptCloudDefaultModel(syncResult(['general']), GATEWAY_DEFAULT)

    expect(readPreferences().default).toBe(CLOUD)
  })
})
