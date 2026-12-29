import { describe, expect, it } from 'vitest'

import type { MessageListItem } from '../../types'
import { resolveMessageErrorTarget } from '../messageErrorTarget'

const message = { id: 'm', role: 'assistant', topicId: 't', createdAt: '', status: 'error' } satisfies MessageListItem
const primary = { ...message, modelId: 'primary::original' }
const failure = { name: 'Error', message: 'failed', stack: null }
const backup = { providerId: 'backup', modelId: 'last' }

describe('resolveMessageErrorTarget', () => {
  it('keeps the primary for unattributed failures and same-provider key rotation', () => {
    for (const error of [failure, { ...failure, statusCode: 401 }]) {
      expect(resolveMessageErrorTarget(primary, error)).toMatchObject({
        providerId: 'primary',
        modelId: 'original',
        hasExplicitProvider: false
      })
    }
  })

  it('prefers the saved primary model when the error identifies only its provider', () => {
    for (const modelId of ['original', 'primary::wire-model']) {
      const saved = { ...message, modelId: `primary::${modelId}` }
      const context = { providerId: 'primary', modelId: saved.modelId }
      const error = { ...failure, providerId: 'primary', executionFailure: { failure: { context } } }
      for (const cause of [error, { ...error, i18nKey: 'chat.provider_sign_in_required' }]) {
        expect.soft(resolveMessageErrorTarget(saved, cause)).toEqual({
          providerId: 'primary',
          modelId,
          hasExplicitProvider: true
        })
      }
    }
  })

  it('uses the failed model for same-provider fallback', () => {
    expect(resolveMessageErrorTarget(primary, { ...failure, providerId: 'primary', modelId: 'second' })).toMatchObject({
      providerId: 'primary',
      modelId: 'second'
    })
  })

  it('preserves a literal provider prefix in the backup API model ID', () => {
    expect(
      resolveMessageErrorTarget(primary, { ...failure, providerId: ' backup ', modelId: 'backup::wire-model' })
    ).toMatchObject({ providerId: 'backup', modelId: 'backup::wire-model' })
  })

  it('preserves the primary API model ID on missing finish', () => {
    const target = { providerId: 'primary', modelId: 'primary::wire-model' }
    expect(
      resolveMessageErrorTarget(
        { ...message, modelId: 'primary::primary::wire-model' },
        {
          ...failure,
          ...target,
          name: 'MissingFinishReasonError',
          i18nKey: 'missing_finish_reason'
        }
      )
    ).toMatchObject(target)
  })

  it('decodes only the first separator in an execution-only unique model ID', () => {
    const context = { providerId: 'primary', modelId: 'primary::primary::wire-model' }
    expect(resolveMessageErrorTarget(message, { ...failure, executionFailure: { failure: { context } } })).toEqual({
      providerId: 'primary',
      modelId: 'primary::wire-model',
      hasExplicitProvider: false
    })
  })

  it('keeps a raw execution model when the provider is explicit', () => {
    const context = { providerId: 'backup', modelId: 'backup::wire-model' }
    expect(
      resolveMessageErrorTarget(primary, {
        ...failure,
        providerId: 'backup',
        executionFailure: { failure: { context } }
      })
    ).toMatchObject(context)
  })

  it.each([null, 'original'])('keeps the terminal retry attribution together (%s)', (modelId) => {
    const lastError = { ...failure, ...backup }
    expect(
      resolveMessageErrorTarget(primary, {
        ...failure,
        modelId,
        name: 'AI_RetryError',
        cause: null,
        reason: 'maxRetriesExceeded',
        errors: [{ ...failure, providerId: 'other', modelId: 'first' }, lastError],
        lastError
      })
    ).toMatchObject(backup)
  })

  it('never pairs a backup provider with the original model', () => {
    expect(resolveMessageErrorTarget(primary, { ...failure, providerId: 'backup' })).toEqual({
      providerId: 'backup',
      modelId: undefined,
      hasExplicitProvider: true
    })
  })

  it('accepts a matching execution model but ignores truncated provider ids when the message has a model', () => {
    const providerId = 'p'.repeat(129)
    const executionFailure = { failure: { context: backup } }
    expect(resolveMessageErrorTarget(primary, { ...failure, providerId: 'backup', executionFailure })).toMatchObject(
      backup
    )
    expect(
      resolveMessageErrorTarget(
        { ...message, modelId: `${providerId}::original` },
        { ...failure, executionFailure: { failure: { context: { providerId: providerId.slice(0, 128) } } } }
      ).providerId
    ).toBe(providerId)
  })

  it('ignores runtime identifiers without a saved model', () => {
    expect(
      resolveMessageErrorTarget(message, {
        ...failure,
        executionFailure: { failure: { context: { providerId: 'runtime:agent', modelId: 'runtime:local' } } }
      })
    ).toEqual({ providerId: undefined, modelId: undefined, hasExplicitProvider: false })
  })

  it.each(['oauth', 'primary'])('ignores a quoted sign-in prompt for %s on an attributed rejection', (quoted) => {
    expect(
      resolveMessageErrorTarget(primary, {
        ...failure,
        ...backup,
        statusCode: 400,
        message: `Tool rejected. Upstream reported Authentication required for provider "${quoted}".`
      })
    ).toEqual({ ...backup, hasExplicitProvider: true })
  })

  it('recovers a text-only sign-in without borrowing the primary model', () => {
    expect(
      resolveMessageErrorTarget(primary, {
        ...failure,
        message: 'Authentication required for provider "oauth".'
      })
    ).toEqual({ providerId: 'oauth', modelId: undefined, hasExplicitProvider: true })
  })

  it('recovers a structured sign-in without borrowing the primary model', () => {
    expect(
      resolveMessageErrorTarget(primary, {
        ...failure,
        i18nKey: 'chat.provider_sign_in_required',
        providerId: 'oauth'
      })
    ).toEqual({ providerId: 'oauth', modelId: undefined, hasExplicitProvider: true })
  })
})
