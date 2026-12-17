import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceExport, MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { userModelTable } from '@data/db/schemas/userModel'
import { LocalModelSeeder } from '@data/db/seeding/seeders/LocalModelSeeder'
import { localLlmUniqueModelId } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { localModelCloudCatalog } from '../../catalog/cloudCatalog'
import { capabilityHooksFor } from '../capabilityHooks'

describe('OCR capability removal', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('clears every default processor that depends on the removed OCR model', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.file_processing.default_image_to_text': 'local-paddleocr',
      'feature.file_processing.default_document_to_markdown': 'local-document'
    })

    await capabilityHooksFor('ocr', 'pp-ocrv6-medium').afterRemove?.()

    expect(MockMainPreferenceServiceExport.preferenceService.setMultiple).toHaveBeenCalledWith({
      'feature.file_processing.default_image_to_text': null,
      'feature.file_processing.default_document_to_markdown': null
    })
    expect(MockMainPreferenceServiceExport.preferenceService.set).not.toHaveBeenCalled()
    expect(
      MockMainPreferenceServiceUtils.getPreferenceValue('feature.file_processing.default_image_to_text')
    ).toBeNull()
    expect(
      MockMainPreferenceServiceUtils.getPreferenceValue('feature.file_processing.default_document_to_markdown')
    ).toBeNull()
  })
})

describe('local chat install state', () => {
  const dbh = setupTestDatabase()

  async function isListed(id: LocalModelBundleId): Promise<boolean | undefined> {
    const [row] = await dbh.db
      .select({ isEnabled: userModelTable.isEnabled })
      .from(userModelTable)
      .where(eq(userModelTable.id, localLlmUniqueModelId(id)))
    return row?.isEnabled
  }

  it.each(['qwen3.5-4b-q4_k_m', 'lfm2.5-1.2b-q4_k_m'] as const)('lists %s only while it is installed', async (id) => {
    new LocalModelSeeder().run(dbh.db)
    const hooks = capabilityHooksFor('llm', id)

    await hooks.syncInstallState?.(true)
    expect(await isListed(id)).toBe(true)

    await hooks.syncInstallState?.(false)
    expect(await isListed(id)).toBe(false)
  })

  it('creates and enables a local-llm model row on install for dynamic cloud models', async () => {
    new LocalModelSeeder().run(dbh.db)
    const dynamicId = 'qwen4-35b-a3b-ud-q4_k_m'
    const spy = vi.spyOn(localModelCloudCatalog, 'getDynamicLlmModel').mockReturnValue({
      bundleId: dynamicId,
      name: 'Qwen4 35B A3B',
      group: 'Qwen',
      contextWindow: 131_072,
      inputModalities: ['text', 'image'],
      thinkingToggle: true
    })
    try {
      const hooks = capabilityHooksFor('llm', dynamicId)
      await hooks.syncInstallState?.(false)
      expect(await isListed(dynamicId)).toBeUndefined()

      await hooks.syncInstallState?.(true)
      expect(await isListed(dynamicId)).toBe(true)

      await hooks.syncInstallState?.(false)
      expect(await isListed(dynamicId)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})
