import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'

import type { SerializedError } from '@renderer/types/error'
import { toExecutionFailure } from '@shared/ai/executionFailure'

import { serializeError } from '../../../main/ai/utils/serializeError'
import { classifyError } from '../errorClassifier'

const PROVIDER_ID = 'fixture-provider'
const MODEL_ID = 'fixture-provider::fixture-model'
const RUSSIAN_PROVIDER_MESSAGE =
  'Баланс токенов исчерпан. Пополните баланс, чтобы продолжить. Списания за этот запрос не было. ID запроса: req-fixture-1.'
const QUOTA_402_BODY = JSON.stringify({
  error: { code: 'INSUFFICIENT_TOKENS', message: RUSSIAN_PROVIDER_MESSAGE }
})
const QUOTA_402_MESSAGE = `402: ${QUOTA_402_BODY}`

const QUOTA_CLASSIFICATION = {
  category: 'quota',
  i18nKey: 'error.diagnosis.quota',
  navTarget: `/settings/provider?id=${PROVIDER_ID}`
}

type PersistedSerializedError = SerializedError & {
  executionFailure?: ReturnType<typeof toExecutionFailure>
}

function nativePlainErrorSerialized(): PersistedSerializedError {
  const nativeError = Object.assign(new Error(QUOTA_402_MESSAGE), { reason: 'model-error' })
  const serialized = serializeError(nativeError)
  expect(serialized.statusCode).toBeUndefined()

  const executionFailure = toExecutionFailure(serialized, MODEL_ID)
  expect(executionFailure.failure).toMatchObject({
    version: 1,
    reasonCode: 'quota',
    source: { layer: 'provider' },
    context: { statusCode: 402, providerId: PROVIDER_ID, modelId: MODEL_ID }
  })

  return { ...serialized, executionFailure }
}

function structuredApiError(statusCode: number, message: string, responseBody?: string): SerializedError {
  const apiError = new APICallError({
    message,
    url: 'https://provider.invalid/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseBody,
    isRetryable: false
  })
  return serializeError(apiError)
}

describe('renderer 402 quota classification (#30755)', () => {
  it('uses the nested executionFailure 402/quota contract when the serialized error has no top-level status', () => {
    const error = nativePlainErrorSerialized()

    expect(classifyError(error, PROVIDER_ID)).toEqual(QUOTA_CLASSIFICATION)
  })

  it('classifies a Russian-only serialized message from its nested executionFailure without relying on message status', () => {
    const error = nativePlainErrorSerialized()
    const { responseBody: _responseBody, data: _data, ...withoutPayload } = error
    const russianOnly: PersistedSerializedError = {
      ...withoutPayload,
      message: RUSSIAN_PROVIDER_MESSAGE
    }

    expect(classifyError(russianOnly, PROVIDER_ID)).toEqual(QUOTA_CLASSIFICATION)
  })

  it('keeps a structured provider 402 quota rejection as quota with a provider settings target (control)', () => {
    const serialized = structuredApiError(402, RUSSIAN_PROVIDER_MESSAGE, QUOTA_402_BODY)

    expect(serialized.statusCode).toBe(402)
    expect(classifyError(serialized, PROVIDER_ID)).toEqual(QUOTA_CLASSIFICATION)
  })
})

describe('renderer executionFailure snapshot boundaries', () => {
  function persistedStreamError(message: string): PersistedSerializedError {
    const error = { name: 'StreamError', message, stack: null, streamStage: 'response-stream' } as const
    return { ...error, executionFailure: toExecutionFailure(error, MODEL_ID) } as PersistedSerializedError
  }

  it('keeps a merely quoted HTTP status unknown instead of consuming the snapshot', () => {
    const error = persistedStreamError('Provider rejected request. Upstream replied HTTP 503.')

    expect(error.executionFailure?.failure).toMatchObject({
      reasonCode: 'provider_unavailable',
      context: { statusCode: 503 }
    })
    expect(classifyError(error, PROVIDER_ID).category).toBe('unknown')
  })

  it('consumes the snapshot when the error leads with the same status', () => {
    const error = persistedStreamError('Error code: 503 - Provider rejected request.')

    expect(classifyError(error, PROVIDER_ID)).toEqual({
      category: 'server',
      i18nKey: 'error.diagnosis.server',
      navTarget: null
    })
  })

  it('applies the provider-400 correction to a snapshot stream category', () => {
    const error = persistedStreamError(
      '400: Could not fetch the supplied image: connection reset by the image server'
    )

    expect(classifyError(error, PROVIDER_ID)).toEqual({
      category: 'bad_request',
      i18nKey: 'error.diagnosis.bad_request',
      navTarget: `/settings/provider?id=${PROVIDER_ID}`
    })
  })
})

describe('renderer non-quota 402 guardrails', () => {
  it.each([
    ['unauthorized client detected, contact support', 'permission'],
    ['unsupported_country: this service is not available in your region', 'region'],
    ['invalid_api_key', 'auth']
  ] as const)(
    'does not force a serialized 402 with a higher-precedence non-quota signal into quota: %s -> %s',
    (message, expectedCategory) => {
      const serialized = structuredApiError(402, message, JSON.stringify({ error: { message } }))

      const classification = classifyError(serialized, PROVIDER_ID)
      expect(classification.category).toBe(expectedCategory)
      expect(classification.category).not.toBe('quota')
      expect(classification.i18nKey).toBe(`error.diagnosis.${expectedCategory}`)
      if (expectedCategory === 'region') {
        expect(classification.navTarget).toBe('/settings/general')
      } else {
        expect(classification.navTarget).toBe(`/settings/provider?id=${PROVIDER_ID}`)
      }
    }
  )
})

describe('renderer adjacent HTTP status classification does not regress', () => {
  it.each([
    [401, 'invalid_api_key', 'auth', `/settings/provider?id=${PROVIDER_ID}`],
    [429, 'Rate limit exceeded', 'rate_limit', `/settings/provider?id=${PROVIDER_ID}`],
    [500, 'Internal server error', 'server', null]
  ] as const)(
    'classifies serialized HTTP %i (%s) as %s',
    (statusCode, message, expectedCategory, expectedNavTarget) => {
      const serialized = structuredApiError(statusCode, message, JSON.stringify({ error: { message } }))

      expect(classifyError(serialized, PROVIDER_ID)).toEqual({
        category: expectedCategory,
        i18nKey: `error.diagnosis.${expectedCategory}`,
        navTarget: expectedNavTarget
      })
    }
  )
})
