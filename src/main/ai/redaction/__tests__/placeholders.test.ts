import { describe, expect, it } from 'vitest'

import { formatRedactionPlaceholder, REDACTION_PLACEHOLDER_PREFIX, redactionPlaceholderPattern } from '../placeholders'

describe('redaction placeholders', () => {
  it('formats JSON-safe placeholders recognized by the redaction scanner', () => {
    const apiKeyToken = formatRedactionPlaceholder('api_key', 1)
    const emailToken = formatRedactionPlaceholder('email', 12)

    expect(apiKeyToken).toBe('[CS_API_KEY_1]')
    expect(emailToken).toBe('[CS_EMAIL_12]')
    expect(apiKeyToken.startsWith(REDACTION_PLACEHOLDER_PREFIX)).toBe(true)
    expect(`${apiKeyToken} and ${emailToken}`.match(redactionPlaceholderPattern())).toEqual([apiKeyToken, emailToken])
    expect(JSON.parse(`{"token":"${apiKeyToken}"}`)).toEqual({ token: '[CS_API_KEY_1]' })
  })
})
