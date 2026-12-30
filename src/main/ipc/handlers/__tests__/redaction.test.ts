import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceExport, MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { redactionRuleTable, redactionWhitelistTable } from '@data/db/schemas/redactionEntry'
import { redactionEntryService } from '@data/services/RedactionEntryService'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import { IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { redactionRequestSchemas } from '@shared/ipc/schemas/redaction'
import type { InputFor } from '@shared/ipc/types'

import { IpcRouter } from '../../IpcRouter'
import { redactionHandlers } from '../redaction'

const audit = vi.hoisted(() => ({
  listRequests: vi.fn(),
  listDistinctValues: vi.fn(),
  revealOriginalByHash: vi.fn(() => 'from-audit'),
  clearAll: vi.fn(),
  cleanupExpired: vi.fn()
}))
vi.mock('@data/services/RedactionAuditService', () => ({ redactionAuditService: audit }))

const router = new IpcRouter(redactionRequestSchemas, redactionHandlers)
const key = 'feature.redaction.settings'
const update = (change: InputFor<'redaction.update_settings'>, senderId = 'settings') =>
  router.dispatch('redaction.update_settings', change, { senderId })

describe('redaction commands', () => {
  const dbh = setupTestDatabase()
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it.each([
    ['redaction.update_settings', { action: 'enabled', value: true }],
    ['redaction.search_requests', { search: 'private' }],
    ['redaction.search_values', { search: 'private' }],
    ['redaction.reveal_value', { valueHash: 'hash' }],
    ['redaction.whitelist_by_hash', { valueHash: 'hash' }],
    ['redaction.clear_logs', undefined],
    ['redaction.cleanup_expired', {}]
  ] as const)('refuses %s from an unmanaged sender before accessing private data', async (route, input) => {
    await expect(router.dispatch(route, input, { senderId: null })).rejects.toMatchObject({
      code: IpcErrorCode.FORBIDDEN_SENDER
    })
    expect(audit.listRequests).not.toHaveBeenCalled()
    expect(audit.listDistinctValues).not.toHaveBeenCalled()
    expect(audit.revealOriginalByHash).not.toHaveBeenCalled()
    expect(audit.clearAll).not.toHaveBeenCalled()
    expect(audit.cleanupExpired).not.toHaveBeenCalled()
    expect(MockMainPreferenceServiceExport.preferenceService.set).not.toHaveBeenCalled()
  })

  it('keeps master, strict mode and retention changes sent before any write resolves', async () => {
    await Promise.all([
      update({ action: 'enabled', value: true }),
      update({ action: 'failureMode', value: 'fail-closed' }),
      update({ action: 'retentionDays', value: 7 }, 'detached')
    ])
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(key)).toMatchObject({
      enabled: true,
      failureMode: 'fail-closed',
      retentionDays: 7
    })
  })

  it('rejects oversized audit values without saving a truncated whitelist entry', async () => {
    const value = 'x'.repeat(256)
    const add = () => router.dispatch('redaction.whitelist_by_hash', { valueHash: 'hash' }, { senderId: 'audit' })
    audit.revealOriginalByHash.mockReturnValueOnce(value + 'y')
    await expect(add()).resolves.toEqual({ added: false })
    expect(MockMainPreferenceServiceExport.preferenceService.set).not.toHaveBeenCalled()

    audit.revealOriginalByHash.mockReturnValueOnce(value)
    await expect(add()).resolves.toEqual({ added: true })
    expect(redactionEntryService.getEntries()).toMatchObject({ whitelist: [{ value }] })
    expect(MockMainPreferenceServiceExport.preferenceService.set).not.toHaveBeenCalled()
  })

  it('edits individual layers and list entries without losing other windows or audit additions', async () => {
    const rule = { name: 'Project', pattern: 'private', enabled: true, category: 'custom', isRegex: false } as const
    MockMainPreferenceServiceUtils.setPreferenceValue(key, {
      ...DefaultPreferences.default[key],
      layers: { secrets: true, rules: true, localModel: false },
      exemptProviderIds: ['old'],
      exemptModelIds: ['p::m']
    })

    dbh.db
      .insert(redactionRuleTable)
      .values({ ...rule, id: 'existing' })
      .run()
    dbh.db.insert(redactionWhitelistTable).values({ id: 'remove', value: 'obsolete', createdAt: 1 }).run()
    await Promise.all([
      update({ action: 'setLayer', layer: 'secrets', enabled: false }),
      update({ action: 'setLayer', layer: 'rules', enabled: false }, 'detached'),
      update({ action: 'addRule', rule: { ...rule, name: 'New' } }),
      update({ action: 'toggleRule', id: 'existing', enabled: false }, 'detached'),
      router.dispatch('redaction.whitelist_by_hash', { valueHash: 'hash' }, { senderId: 'audit' }),
      update({ action: 'addWhitelistItem', value: ' local ' }),
      update({ action: 'removeWhitelistItem', id: 'remove' }),
      update({ action: 'setProviderExemption', providerId: 'new', exempt: true }),
      update({ action: 'setProviderExemption', providerId: 'old', exempt: false }, 'detached')
    ])

    expect(MockMainPreferenceServiceUtils.getPreferenceValue(key)).toMatchObject({
      layers: { secrets: false, rules: false, localModel: false },
      exemptProviderIds: ['new'],
      exemptModelIds: ['p::m']
    })
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(key)).not.toHaveProperty('whitelist')
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(key)).not.toHaveProperty('customRules')
    expect(redactionEntryService.getEntries()).toMatchObject({
      customRules: [
        { id: 'existing', enabled: false },
        { name: 'New', pattern: 'private' }
      ],
      whitelist: [{ value: 'from-audit' }, { value: 'local' }]
    })
  })

  it('updates model exemptions individually and accepts unqualified IDs only for removing old entries', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(key, {
      ...DefaultPreferences.default[key],
      exemptProviderIds: ['keep'],
      exemptModelIds: ['legacy', 'first::shared']
    })
    await expect(update({ action: 'setModelExemption', modelId: 'shared', exempt: true })).rejects.toMatchObject({
      code: IpcErrorCode.VALIDATION_FAILED
    })

    await Promise.all([
      update({ action: 'setModelExemption', modelId: 'second::shared', exempt: true }),
      update({ action: 'setModelExemption', modelId: 'legacy', exempt: false }, 'detached')
    ])
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(key)).toMatchObject({
      exemptProviderIds: ['keep'],
      exemptModelIds: ['first::shared', 'second::shared']
    })

    await update({ action: 'setModelExemption', modelId: 'first::shared', exempt: false })
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(key).exemptModelIds).toEqual(['second::shared'])
  })

  it('does not overwrite settings with defaults when reading the latest preference fails', async () => {
    const preferences = MockMainPreferenceServiceExport.preferenceService
    const failure = new Error('unavailable')
    preferences.get.mockImplementationOnce(() => {
      throw failure
    })

    await expect(update({ action: 'retentionDays', value: 7 })).rejects.toBe(failure)
    expect(preferences.set).not.toHaveBeenCalled()
  })
})
