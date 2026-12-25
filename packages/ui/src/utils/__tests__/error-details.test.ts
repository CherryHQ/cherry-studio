import { describe, expect, it } from 'vitest'

import { formatErrorDetails, getErrorDetails } from '../error-details'

describe('formatErrorDetails', () => {
  it('returns the message directly when the error has one', () => {
    expect(formatErrorDetails(new Error('Test error'))).toBe('Test error')
  })

  it('keeps an error with a circular cause displayable', () => {
    const error = new Error('Test error')
    error.cause = error

    expect(formatErrorDetails(error)).toBe('Test error')
  })

  it('serializes circular diagnostic data while keeping its readable fields', () => {
    const error: Record<string, unknown> = { code: 500 }
    error.self = error

    const result = formatErrorDetails(error)
    expect(JSON.parse(result.slice('Error Details:'.length))).toMatchObject({ code: 500 })
  })

  it('keeps repeated non-circular properties readable', () => {
    const detail = { code: 500 }

    const result = formatErrorDetails({ first: detail, second: detail })
    expect(JSON.parse(result.slice('Error Details:'.length))).toMatchObject({
      first: { code: 500 },
      second: { code: 500 }
    })
  })

  it('returns an indented JSON dump when the error has no message', () => {
    const result = formatErrorDetails({ code: 500, status: 'Internal Server Error' })

    expect(result).toContain('Error Details:')
    expect(result).toContain('"code": 500')
    expect(result).toContain('"status": "Internal Server Error"')
  })

  it('preserves large integer diagnostic values without throwing', () => {
    const result = formatErrorDetails({ cause: { offset: 9_007_199_254_740_993n } })

    expect(JSON.parse(result.slice('Error Details:'.length))).toEqual({
      cause: { offset: '9007199254740993' }
    })
  })

  it('returns an empty string for falsy/empty errors without throwing', () => {
    expect(formatErrorDetails(null)).toBe('')
    expect(formatErrorDetails(undefined)).toBe('')
    expect(formatErrorDetails('')).toBe('')
  })

  it('strips headers, stack and request_id from the details dump', () => {
    const result = formatErrorDetails({
      code: 500,
      headers: { Authorization: 'Bearer token' },
      stack: 'Error stack trace',
      request_id: '12345'
    })

    expect(result).toContain('"code": 500')
    expect(result).not.toContain('headers')
    expect(result).not.toContain('stack')
    expect(result).not.toContain('request_id')
  })
})

describe('getErrorDetails', () => {
  it('returns null and primitive values unchanged', () => {
    expect(getErrorDetails(null)).toBeNull()
    expect(getErrorDetails('string error')).toBe('string error')
    expect(getErrorDetails(123)).toBe(123)
  })

  it('collects own non-enumerable Error properties', () => {
    const result = getErrorDetails(new Error('Test error'))

    expect(result.message).toBe('Test error')
    expect(result.stack).toBeDefined()
  })

  it('skips function properties', () => {
    const result = getErrorDetails({ prop: 'value', func: () => 'function' })

    expect(result.prop).toBe('value')
    expect(result.func).toBeUndefined()
  })

  it('walks nested errors', () => {
    const result = getErrorDetails({ message: 'Outer error', cause: new Error('Inner error') })

    expect(result.message).toBe('Outer error')
    expect(result.cause.message).toBe('Inner error')
  })
})
