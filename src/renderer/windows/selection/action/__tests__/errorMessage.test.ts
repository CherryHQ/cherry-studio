import { createInstance } from 'i18next'
import { describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

import { getSelectionActionErrorMessage } from '../errorMessage'

describe('getSelectionActionErrorMessage', () => {
  it('localizes controlled translate error keys', () => {
    const translate = vi.fn(() => 'Translation model is not configured')

    expect(getSelectionActionErrorMessage(new Error('translate.error.not_configured'), translate)).toBe(
      'Translation model is not configured'
    )
    expect(translate).toHaveBeenCalledWith('translate.error.not_configured')
  })

  it('preserves unknown error messages without translating them', () => {
    const translate = vi.fn((key: string) => key)

    expect(getSelectionActionErrorMessage(new Error('Provider returned an unexpected response'), translate)).toBe(
      'Provider returned an unexpected response'
    )
    expect(translate).not.toHaveBeenCalled()
  })

  it.each([
    ['openai-oidc', enUS['provider.openai-oidc']],
    ['my-custom-provider', 'my-custom-provider']
  ])('names the provider %s when it needs a new sign-in', async (providerId, name) => {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', keySeparator: false, nsSeparator: false, resources: { en: { translation: enUS } } })
    const error = new Error(`Authentication required for provider "${providerId}". Sign in again in provider settings.`)

    expect(getSelectionActionErrorMessage(error, i18n.t)).toBe(
      `Sign in to ${name} again in Model Providers, then retry.`
    )
  })

  it.each([
    ['openai-oidc', 'error.diagnosis.auth_sign_in'],
    ['openai', 'error.diagnosis.auth']
  ] as const)('explains a 401 from %s in terms of how it authenticates', (providerId, key) => {
    const error = Object.assign(new Error('Unauthorized'), { name: 'AI_APICallError', providerId })

    expect(getSelectionActionErrorMessage(error, (messageKey) => messageKey)).toBe(key)
  })
})
