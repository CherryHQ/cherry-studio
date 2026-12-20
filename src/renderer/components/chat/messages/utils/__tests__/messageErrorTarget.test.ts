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

  it('uses the failed model for same-provider fallback', () => {
    expect(resolveMessageErrorTarget(primary, { ...failure, providerId: 'primary', modelId: 'second' })).toMatchObject({
      providerId: 'primary',
      modelId: 'second'
    })
  })

  it('normalizes a qualified backup model once', () => {
    expect(
      resolveMessageErrorTarget(primary, { ...failure, providerId: ' backup ', modelId: 'backup::last' })
    ).toMatchObject(backup)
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

  it('does not attach a different provider’s model to a sign-in failure', () => {
    expect(
      resolveMessageErrorTarget(primary, {
        ...failure,
        ...backup,
        message: 'Authentication required for provider "oauth".'
      })
    ).toMatchObject({ providerId: 'oauth', modelId: undefined })
  })
})
