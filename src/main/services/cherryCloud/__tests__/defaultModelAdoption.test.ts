import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { CherryAiDefaultModelSeeder } from '@data/db/seeding/seeders/cherryaiDefaultModelSeeder'
import { CherryAssistantSeeder } from '@data/db/seeding/seeders/cherryAssistantSeeder'
import '@data/services/AgentGlobalSkillService'
import { agentService } from '@data/services/AgentService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'

import { adoptCloudDefaultModel } from '../defaultModelAdoption'

const receipt = vi.hoisted(() => ({ models: {} as unknown }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ CherryCloudService: { getAccountReceipt: () => receipt } } as never)
})

const AUTO = 'cherryai-subscription::auto'
const FREE = 'cherryai-subscription::free'
const QWEN = 'cherryai::qwen'
const setCloudModels = (agent: string[], quotaExhaustedModelIds: string[] = []) => {
  receipt.models = {
    freshness: 'fresh',
    value: { defaultModelId: FREE, availableModelIds: { agent, general: [FREE, AUTO] }, quotaExhaustedModelIds }
  }
}
const read = () => ({
  chat: MockMainPreferenceServiceUtils.getPreferenceValue('chat.default_model_id'),
  quickAssistant: MockMainPreferenceServiceUtils.getPreferenceValue('feature.quick_assistant.model_id'),
  translate: MockMainPreferenceServiceUtils.getPreferenceValue('feature.translate.model_id')
})

describe('adoptCloudDefaultModel', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
    setCloudModels([FREE, AUTO])
  })

  it('moves Cherry-provided defaults to the catalog default and keeps other providers', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': 'cherryai::qwen',
      'feature.quick_assistant.model_id': 'cherryai-subscription::glm-flash',
      'feature.translate.model_id': 'openai::gpt-4o'
    })

    await expect(adoptCloudDefaultModel(AUTO)).resolves.toBe(true)
    expect(read()).toEqual({ chat: AUTO, quickAssistant: AUTO, translate: 'openai::gpt-4o' })
  })

  it('fills unset chat and translate defaults and keeps an unset quick assistant model following chat', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': null,
      'feature.quick_assistant.model_id': null,
      'feature.translate.model_id': null
    })

    await expect(adoptCloudDefaultModel(AUTO)).resolves.toBe(true)
    expect(read()).toEqual({ chat: AUTO, quickAssistant: null, translate: AUTO })
  })

  it('keeps a choice saved before the adoption runs, even if it replaced an unset default', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': AUTO,
      'feature.quick_assistant.model_id': null,
      'feature.translate.model_id': null
    })
    // The user's Translate choice reaches main before the activation request does.
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4o')

    await expect(adoptCloudDefaultModel(AUTO)).resolves.toBe(false)
    expect(read().translate).toBe('openai::gpt-4o')
  })

  describe('built-in Agents', () => {
    const builtinAgentModel = () => agentService.listAgents({ builtinRole: 'assistant' }).agents[0].model

    beforeEach(() => {
      // The rows a fresh install has: Cherry Assistant without a model.
      new CherryAiDefaultModelSeeder().run(dbh.db)
      new CherryAssistantSeeder().run(dbh.db)
      const addProvider = (providerId: string, modelIds: string[]) => {
        dbh.db
          .insert(userProviderTable)
          .values({ providerId, name: providerId, orderKey: generateOrderKeyBetween(null, null) })
          .onConflictDoNothing()
          .run()
        for (const modelId of modelIds) {
          dbh.db
            .insert(userModelTable)
            .values({
              id: `${providerId}::${modelId}`,
              providerId,
              modelId,
              presetModelId: modelId,
              name: modelId,
              isEnabled: true,
              isHidden: false,
              orderKey: generateOrderKeyBetween(null, null)
            })
            .run()
        }
      }
      addProvider('cherryai-subscription', ['free', 'auto', 'paid'])
      addProvider('openai', ['gpt-4o'])
    })

    it('moves the shipped Agent of a fresh install to the free default at sign-in', async () => {
      expect(builtinAgentModel()).toBeNull()

      await expect(adoptCloudDefaultModel(FREE)).resolves.toBe(true)
      expect(builtinAgentModel()).toBe(FREE)
    })

    it('keeps models the user chose and Agents the user created', async () => {
      const [builtin] = agentService.listAgents({ builtinRole: 'assistant' }).agents
      agentService.updateAgent(builtin.id, { model: 'openai::gpt-4o' })
      const custom = agentService.createAgentWithId('custom', { type: builtin.type, name: 'custom', model: QWEN })

      await adoptCloudDefaultModel(FREE)
      expect(builtinAgentModel()).toBe('openai::gpt-4o')
      expect(agentService.getAgent(custom.id)?.model).toBe(QWEN)
    })

    it('leaves built-in Agents alone when the default does not offer Agent use', async () => {
      setCloudModels([AUTO])

      await expect(adoptCloudDefaultModel(FREE)).resolves.toBe(true)
      expect(builtinAgentModel()).toBeNull()
    })

    it('keeps an exhausted default off built-in Agents, which cannot send on it', async () => {
      setCloudModels([FREE, AUTO], [FREE])

      await expect(adoptCloudDefaultModel(FREE)).resolves.toBe(true)
      expect(builtinAgentModel()).toBeNull()
    })

    it('moves Agents on the free default to Auto when a plan activates', async () => {
      await adoptCloudDefaultModel(FREE)

      await expect(adoptCloudDefaultModel(AUTO)).resolves.toBe(true)
      expect(builtinAgentModel()).toBe(AUTO)
    })

    it('still moves them when the global defaults already use the target', async () => {
      MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
        'chat.default_model_id': FREE,
        'feature.quick_assistant.model_id': null,
        'feature.translate.model_id': FREE
      })

      await expect(adoptCloudDefaultModel(FREE)).resolves.toBe(true)
      expect(builtinAgentModel()).toBe(FREE)
      await expect(adoptCloudDefaultModel(FREE)).resolves.toBe(false)
    })
  })
})
