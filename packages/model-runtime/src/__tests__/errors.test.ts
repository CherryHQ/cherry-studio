import { APICallError, RetryError } from 'ai'
import { describe, expect, it } from 'vitest'

import {
  getTerminalModelError,
  isContextOverflowError,
  isContextOverflowMessage,
  ProviderTransportError
} from '../errors'

describe('errors', () => {
  it('classifies context overflow messages and excludes auth/rate-limit noise', () => {
    expect(isContextOverflowMessage('This model maximum context length is 128000 tokens')).toBe(true)
    expect(isContextOverflowMessage('context_length_exceeded')).toBe(true)
    expect(isContextOverflowMessage('normal timeout')).toBe(false)

    const overflow = new APICallError({
      message: 'prompt is too long: 210000 tokens',
      url: 'https://api.example/v1/messages',
      requestBodyValues: {},
      statusCode: 400
    })
    expect(isContextOverflowError(overflow)).toBe(true)

    const rateLimit = new APICallError({
      message: 'rate_limit exceeded: too many tokens per minute',
      url: 'https://api.example/v1/messages',
      requestBodyValues: {},
      statusCode: 400
    })
    expect(isContextOverflowError(rateLimit)).toBe(false)

    const wrongStatus = new APICallError({
      message: 'context_length_exceeded',
      url: 'https://api.example/v1/messages',
      requestBodyValues: {},
      statusCode: 500
    })
    expect(isContextOverflowError(wrongStatus)).toBe(false)
  })

  it('unwraps nested RetryError instances down to the terminal cause', () => {
    const root = new Error('upstream down')
    const inner = new RetryError({ message: 'inner', reason: 'maxRetriesExceeded', errors: [root] })
    const outer = new RetryError({ message: 'outer', reason: 'maxRetriesExceeded', errors: [inner] })
    expect(getTerminalModelError(outer)).toBe(root)
    expect(getTerminalModelError(root)).toBe(root)
  })

  it('preserves transport reason and cause on ProviderTransportError', () => {
    const cause = new Error('socket hangup')
    const err = new ProviderTransportError('stream', cause)
    expect(err.name).toBe('ProviderTransportError')
    expect(err.reason).toBe('stream')
    expect(err.cause).toBe(cause)
  })
})
