import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'

import { isContextOverflowError } from '../contextOverflow'

describe('context overflow classification', () => {
  it.each([
    { message: 'The request cannot be processed', data: { error: { code: 'context_length_exceeded' } } },
    { message: "This model's maximum context length is 1048576 tokens. However, you requested 1065651 tokens." },
    { message: "This model's maximum context length is 1048576 tokens" },
    { message: 'Input exceeds the context limit (1048568 tokens)' },
    { message: 'request (518 tokens) exceeds the available context size (512 tokens), try increasing it' },
    { message: "The input is longer than the model's context length" },
    { message: 'input token count exceeds the maximum' },
    { message: 'Input length 17063468 exceeds the maximum length 1048566' }
  ])('recognizes context overflow from a provider error', ({ message, data }) => {
    expect(
      isContextOverflowError(new APICallError({ message, data, statusCode: 400, url: 'test', requestBodyValues: {} }))
    ).toBe(true)
  })

  it.each([
    { message: 'Invalid context window parameter', statusCode: 400 },
    { message: 'rate limit: too many tokens', statusCode: 400 },
    { message: 'authentication failed: context_length_exceeded', statusCode: 400 },
    { message: 'context_length_exceeded', statusCode: 429 },
    { message: 'context_length_exceeded', statusCode: 500 }
  ])('does not treat other failures as overflow', ({ message, statusCode }) => {
    expect(isContextOverflowError(new APICallError({ message, statusCode, url: 'test', requestBodyValues: {} }))).toBe(
      false
    )
  })

  it('requires upstream evidence for a plain stream error', () => {
    const payload = { message: 'The request cannot be processed', providerErrorCategory: 'context_length' }
    expect(isContextOverflowError(payload)).toBe(false)
    expect(isContextOverflowError({ ...payload, error: { code: 'context_length_exceeded' } })).toBe(true)
  })
})

it.each(['', null, 'input', 'prompt', 'messages', 'name', 'model'])(
  'checks the input length rejection against param %s',
  (param) => {
    const message = 'Input is too long.'
    const data = { error: { message, param, code: 'validation_error' } }
    const overflow = param !== 'name' && param !== 'model'
    expect(
      isContextOverflowError(new APICallError({ message, data, statusCode: 400, url: 'test', requestBodyValues: {} }))
    ).toBe(overflow)
    expect(isContextOverflowError(data)).toBe(overflow)
  }
)

it.each(['name', '', null, 'input', 'prompt', 'messages'])(
  'checks the rejected Responses field %j inside SDK data',
  (param) => {
    const error = { message: 'Input is too long.', type: 'invalid_request_error', code: 'validation_error', param }
    for (const data of [
      { type: 'error', error },
      { ...error, type: 'error' },
      { type: 'response.failed', response: { error } },
      { detail: { error } },
      { detail: error }
    ]) {
      expect(
        isContextOverflowError({ message: error.message, statusCode: 400, code: error.code, isRetryable: false, data })
      ).toBe(param !== 'name')
    }
  }
)
