import { describe, expect, it } from 'vitest'

import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import {
  DEFAULT_REDACTION_SETTINGS,
  formatRedactionPlaceholder,
  MAX_CUSTOM_RULE_PATTERN_LENGTH,
  REDACTION_PLACEHOLDER_PREFIX,
  REDACTION_PLACEHOLDER_RE,
  RedactionSettingsSchema,
  validateCustomRulePattern
} from '@shared/data/types/redaction'

describe('shared redaction contracts', () => {
  it('defaults to disabled with high-availability Fail-Open settings and matches preference schema default', () => {
    expect(DEFAULT_REDACTION_SETTINGS.enabled).toBe(false)
    expect(DEFAULT_REDACTION_SETTINGS.failureMode).toBe('fail-open')
    expect(DEFAULT_REDACTION_SETTINGS.exemptLocalModels).toBe(true)
    expect(DEFAULT_REDACTION_SETTINGS.layers).toEqual({
      secrets: true,
      rules: true,
      localModel: false
    })
    expect(RedactionSettingsSchema.parse(DEFAULT_REDACTION_SETTINGS)).toEqual(DEFAULT_REDACTION_SETTINGS)
    const preference = DefaultPreferences.default['feature.redaction.settings']
    expect(preference).not.toHaveProperty('customRules')
    expect(preference).not.toHaveProperty('whitelist')
    expect({ ...preference, customRules: [], whitelist: [] }).toEqual(DEFAULT_REDACTION_SETTINGS)
  })

  it('rejects unsupported retention windows, failure modes, and overly long rule patterns', () => {
    expect(RedactionSettingsSchema.safeParse({ ...DEFAULT_REDACTION_SETTINGS, retentionDays: 14 }).success).toBe(false)
    expect(RedactionSettingsSchema.safeParse({ ...DEFAULT_REDACTION_SETTINGS, failureMode: 'ignore' }).success).toBe(
      false
    )
    expect(validateCustomRulePattern('', false)).toBe('empty')
    expect(validateCustomRulePattern('a'.repeat(MAX_CUSTOM_RULE_PATTERN_LENGTH + 1), false)).toBe('too_long')
    expect(validateCustomRulePattern('[unclosed', true)).toBe('invalid_regex')
    expect(validateCustomRulePattern('[unclosed', false)).toBeNull()
    expect(validateCustomRulePattern('PROJ-[0-9]{4}', true)).toBeNull()
  })

  it('formats JSON-safe placeholders matched by the shared prefix and regex', () => {
    const apiKeyToken = formatRedactionPlaceholder('api_key', 1)
    const emailToken = formatRedactionPlaceholder('email', 12)

    expect(apiKeyToken).toBe('[CS_API_KEY_1]')
    expect(emailToken).toBe('[CS_EMAIL_12]')
    expect(apiKeyToken.startsWith(REDACTION_PLACEHOLDER_PREFIX)).toBe(true)
    expect(`${apiKeyToken} and ${emailToken}`.match(REDACTION_PLACEHOLDER_RE)).toEqual([apiKeyToken, emailToken])
    expect(JSON.parse(`{"token":"${apiKeyToken}"}`)).toEqual({ token: '[CS_API_KEY_1]' })
  })
})
