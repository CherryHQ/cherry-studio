import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, expect, it, vi } from 'vitest'

import { translateHandlers } from '@data/api/handlers/translate'
import { preferenceTable } from '@data/db/schemas/preference'
import { translateLanguageTable } from '@data/db/schemas/translateLanguage'
import { BaseService } from '@main/core/lifecycle'

import { PreferenceService } from '../PreferenceService'

vi.unmock('@main/data/PreferenceService')
const dbh = setupTestDatabase()
afterEach(() => MockApplicationUtils.resetServices())

it.each(['delete', 'restart'] as const)('repairs only missing translation choices on %s', async (scenario) => {
  BaseService.resetInstances()
  const languages = [
    { langCode: 'zh-cn', value: 'Simplified Chinese', emoji: '🇨🇳' },
    { langCode: 'en-us', value: 'English', emoji: '🇺🇸' },
    { langCode: 'de-ch', value: 'Swiss German', emoji: '🇨🇭' }
  ]
  if (scenario === 'delete') languages.push({ langCode: 'fr-ca', value: 'Canadian French', emoji: '🇨🇦' })
  dbh.db.insert(translateLanguageTable).values(languages).run()
  const saved = {
    'feature.translate.page.target_language': 'fr-ca',
    'feature.translate.page.source_language': 'fr-ca',
    'feature.translate.page.bidirectional_pair': ['en-us', 'fr-ca'],
    'feature.translate.mini_window.target_lang': 'fr-ca',
    'chat.input.translate.target_language': 'de-ch',
    'feature.translate.action.preferred_lang': 'fr-ca',
    'feature.translate.action.alter_lang': 'zh-cn'
  }
  dbh.db
    .insert(preferenceTable)
    .values(Object.entries(saved).map(([key, value]) => ({ scope: 'default', key, value })))
    .run()
  const service = new PreferenceService()
  MockApplicationUtils.setService('PreferenceService', service)
  await service._doInit()
  if (scenario === 'delete') {
    expect(service.get('feature.translate.page.target_language')).toBe('fr-ca')
    vi.spyOn(service, 'setMultiple').mockRejectedValueOnce(new Error('Preference write failed'))
    await expect(
      translateHandlers['/translate/languages/:langCode'].DELETE({ params: { langCode: 'fr-ca' } })
    ).rejects.toThrow('Preference write failed')
    await translateHandlers['/translate/languages/:langCode'].DELETE({ params: { langCode: 'fr-ca' } })
  }
  const expected = {
    'feature.translate.page.target_language': 'zh-cn',
    'feature.translate.page.source_language': 'auto',
    'feature.translate.page.bidirectional_pair': ['en-us', 'zh-cn'],
    'feature.translate.mini_window.target_lang': 'zh-cn',
    'chat.input.translate.target_language': 'de-ch',
    'feature.translate.action.preferred_lang': 'en-us',
    'feature.translate.action.alter_lang': 'zh-cn'
  }
  expect(service.getAll()).toMatchObject(expected)
  const rows = dbh.db.select().from(preferenceTable).all()
  expect(Object.fromEntries(rows.map((row) => [row.key, row.value]))).toMatchObject(expected)
})
