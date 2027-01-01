import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { redactionEntryService } from '@data/services/RedactionEntryService'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

import { redactionService, RedactionBlockedError } from '../RedactionService'

const key = 'feature.redaction.settings'
const enabled = { ...DefaultPreferences.default[key], enabled: true }

describe('redaction policy snapshots', () => {
  setupTestDatabase()
  afterEach(() => {
    vi.restoreAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('uses the next committed snapshot without changing a request in flight', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(key, enabled)
    redactionEntryService.addRule({
      name: 'Project',
      pattern: 'orchid-demo',
      category: 'custom',
      isRegex: false,
      enabled: true
    })
    const previous = redactionService.getSettings()
    redactionEntryService.addWhitelistItem('orchid-demo')
    expect(redactionService.redactTextSafe('orchid-demo', 'old', previous).redactedText).not.toContain('orchid-demo')
    expect(redactionService.redactTextSafe('orchid-demo', 'new', redactionService.getSettings()).redactedText).toBe(
      'orchid-demo'
    )
  })

  it('does not read records while disabled, preserves built-in protection on failure and honors strict mode', () => {
    const read = vi.spyOn(redactionEntryService, 'getEntries').mockImplementation(() => {
      throw new Error('unavailable')
    })
    MockMainPreferenceServiceUtils.setPreferenceValue(key, DefaultPreferences.default[key])
    expect(redactionService.isEnabled()).toBe(false)
    expect(read).not.toHaveBeenCalled()
    MockMainPreferenceServiceUtils.setPreferenceValue(key, enabled)
    const result = redactionService.redactTextSafe('demo@example.org', 'test', redactionService.getSettings())
    expect(result.degraded).toBe(true)
    expect(result.redactedText).not.toContain('demo@example.org')
    MockMainPreferenceServiceUtils.setPreferenceValue(key, { ...enabled, failureMode: 'fail-closed' })
    expect(() => redactionService.redactTextSafe('sample', 'test', redactionService.getSettings())).toThrow(
      RedactionBlockedError
    )
  })
})
