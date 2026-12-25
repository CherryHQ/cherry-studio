import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { userProviderTable } from '@data/db/schemas/userProvider'
import { seeders } from '@data/db/seeding/seederRegistry'
import { PresetProviderSeeder } from '@data/db/seeding/seeders/presetProviderSeeder'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'

describe('Qwen preset instances', () => {
  const dbh = setupTestDatabase()
  const plan = 'qwen-token-plan'
  const cloud = 'qwencloud'
  const custom = { 'openai-responses': { baseUrl: 'https://proxy.example/v1' } }

  it.each([
    [
      plan,
      'https://token-plan.cn-beijing.maas.aliyuncs.com',
      'https://help.aliyun.com/zh/model-studio/token-plan-team-overview',
      'https://help.aliyun.com/zh/model-studio/token-plan-overview'
    ],
    [
      cloud,
      'https://maas.qwencloudapi.com',
      'https://docs.qwencloud.com/developer-guides/getting-started/model-selection?utm_content=g_20000003255',
      'https://docs.qwencloud.com/developer-guides/getting-started/introduction'
    ]
  ])('inherits the hosts, links and model catalog of %s', (id, origin, models, docs) => {
    new PresetProviderSeeder().run(dbh.db)
    const source = providerService.getByProviderId(id)
    const providerId = crypto.randomUUID()
    providerService.create({ providerId, name: 'Second account', presetProviderId: source.presetProviderId })
    const copy = providerService.getByProviderId(providerId)
    const endpoints = {
      'openai-chat-completions': { baseUrl: origin + '/compatible-mode/v1/' },
      'openai-responses': { baseUrl: origin + '/compatible-mode/v1/' },
      'anthropic-messages': { baseUrl: origin + '/apps/anthropic' }
    }
    expect(copy.endpointConfigs).toMatchObject(endpoints)
    expect(copy.websites).toMatchObject({ models, docs })
    const preset = providerRegistryService.getProviderPreset(
      providerId,
      ['endpointConfigs', 'models'],
      copy.presetProviderId
    )
    expect(preset.endpointConfigs).toMatchObject(endpoints)
    const catalog = providerRegistryService.getProviderPreset(id, ['models']).models!
    expect(catalog.length).toBeGreaterThan(0)
    expect(preset.models?.map((m) => m.apiModelId)).toEqual(catalog.map((m) => m.apiModelId))
    providerService.update(providerId, { endpointConfigs: custom })
    expect(providerService.getByProviderId(providerId).endpointConfigs).toMatchObject({ ...endpoints, ...custom })
  })

  it('repairs only the old built-in preset link and preserves all other stored values on retry', () => {
    new PresetProviderSeeder().run(dbh.db)
    dbh.db
      .update(userProviderTable)
      .set({ presetProviderId: cloud, endpointConfigs: custom, updatedAt: 123 })
      .where(eq(userProviderTable.providerId, plan))
      .run()
    providerService.create({
      providerId: 'legacy-copy',
      presetProviderId: cloud,
      name: 'Legacy',
      endpointConfigs: custom
    })
    const rows = () => dbh.db.select().from(userProviderTable).orderBy(userProviderTable.providerId).all()
    const expected = rows().map((row) => (row.providerId === plan ? { ...row, presetProviderId: plan } : row))
    const upgrade = seeders.find((seeder) => seeder.name === 'qwenTokenPlanPresetUpgrade')!
    upgrade.run(dbh.db)
    expect(rows()).toEqual(expected)
    upgrade.run(dbh.db)
    expect(rows()).toEqual(expected)
  })
})
