import { createInstance } from 'i18next'
import { describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'
import { AiStreamError } from '@shared/ipc/errors/ai'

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
    ['openai-oidc', 401, 'error.diagnosis.auth_sign_in'],
    ['openai', 401, 'error.diagnosis.auth'],
    ['openai', 429, 'error.diagnosis.rate_limit']
  ])('explains a failure from %s by its status %i, not its wording', (providerId, statusCode, key) => {
    const message = 'request rejected'
    const error = new AiStreamError(message, { name: 'AI_APICallError', message, stack: null, statusCode, providerId })

    expect(getSelectionActionErrorMessage(error, (messageKey) => messageKey)).toBe(key)
  })

  it('keeps the truncation message when the output limit is reached', () => {
    const error = new AiStreamError('localized', {
      name: 'OutputTokenLimitTerminalError',
      message: 'truncated',
      stack: null,
      finishReason: 'length',
      i18nKey: 'output_token_limit_reached'
    })

    expect(getSelectionActionErrorMessage(error, (messageKey) => messageKey)).toBe('error.output_token_limit_reached')
  })
})
