import { describe, expect, it } from 'vitest'

import { getSelectionActionErrorMessage } from '../errorMessage'

const translations: Record<string, string> = {
  'error.diagnosis.unknown': 'An error occurred',
  'translate.error.not_configured': 'Translation model is not configured'
}
const translate = (key: string) => translations[key] ?? key

describe('getSelectionActionErrorMessage', () => {
  it('localizes controlled translate error keys', () => {
    expect(getSelectionActionErrorMessage(new Error('translate.error.not_configured'), translate)).toBe(
      'Translation model is not configured'
    )
  })

  it('shows a localized generic message instead of an unclassified raw error', () => {
    expect(getSelectionActionErrorMessage(new Error('Provider returned an unexpected response'), translate)).toBe(
      'An error occurred'
    )
    expect(getSelectionActionErrorMessage('socket hang up', translate)).toBe('An error occurred')
  })
  it('classifies the serialized failure a translation stream rejects with', () => {
    // translateText rejects with a localized Error whose cause is Main's serialized failure.
    const outputLimit = Object.assign(
      new Error('Response stopped at the output limit', {
        cause: { name: 'Error', message: 'length', stack: null, i18nKey: 'output_token_limit_reached' }
      }),
      { i18nKey: 'output_token_limit_reached', finishReason: 'length' }
    )
    expect(getSelectionActionErrorMessage(outputLimit, translate)).toBe('error.output_token_limit_reached')

    const upstream = new Error('Translation stream error', {
      cause: { name: 'AI_APICallError', message: 'Upstream failed', stack: null, statusCode: 503 }
    })
    expect(getSelectionActionErrorMessage(upstream, translate)).toBe('error.diagnosis.server')
  })

  it('classifies a stored error part by its status', () => {
    expect(
      getSelectionActionErrorMessage(
        { name: 'AI_APICallError', message: 'Upstream failed', statusCode: 503 },
        translate
      )
    ).toBe('error.diagnosis.server')
  })
})
