import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import type { CherryCloudAutoPolicy } from '@shared/ipc/schemas/cherryCloud'

import { classifyAutoFailure, createAutoFirstContentGate, shouldAutoFallBack } from '../fallback'

function apiError(statusCode: number, code?: string, via: 'header' | 'body' = 'header') {
  return new APICallError({
    message: code ?? String(statusCode),
    url: 'https://cloud.cherryai.com/v1/messages',
    requestBodyValues: {},
    statusCode,
    responseHeaders: code && via === 'header' ? { 'cherry-error-code': code } : {},
    responseBody: code && via === 'body' ? JSON.stringify({ error: { code } }) : undefined
  })
}

const policy = (retryOnErrors: string[]) => ({ fallback: { maxAttempts: 3, retryOnErrors } }) as CherryCloudAutoPolicy

describe('classifyAutoFailure', () => {
  // Protocol fallback table: Cherry codes decide first; status codes only without a code.
  it.each([
    [apiError(502, 'UPSTREAM_UNAVAILABLE'), 'upstream_unavailable'],
    [apiError(503, 'CLOUD_SERVICE_UNAVAILABLE', 'body'), 'upstream_unavailable'],
    [apiError(503), 'upstream_unavailable'],
    // Anthropic's overloaded_error reaches the client as a 529 without a Cherry code.
    [apiError(529), 'upstream_unavailable'],
    [apiError(504), 'timeout'],
    [Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'timeout'],
    [apiError(429, 'RATE_LIMITED'), 'rate_limited'],
    [apiError(429, 'QUOTA_EXHAUSTED'), 'quota_exhausted'],
    [apiError(404, 'MODEL_UNAVAILABLE'), 'model_unavailable']
  ])('classifies %s', (error, kind) => {
    expect(classifyAutoFailure(error)).toBe(kind)
  })

  it('classifies a canonical-case Cherry-Error-Code header', () => {
    const error = new APICallError({
      message: 'Request rejected by provider',
      url: 'https://cloud.cherryai.com/v1/messages',
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders: { 'Cherry-Error-Code': 'QUOTA_EXHAUSTED' },
      responseBody: JSON.stringify({ error: { message: 'Request rejected by provider' } })
    })

    expect(classifyAutoFailure(error)).toBe('quota_exhausted')
  })

  it.each([
    ['a bad request', apiError(400)],
    ['a sign-in error', apiError(401, 'AUTH_REQUIRED')],
    ['an AMD activation error', apiError(403, 'AMD_ACTIVATION_REQUIRED')],
    ['a replay', apiError(409, 'REQUEST_REPLAYED')],
    ['an outdated client', apiError(426)],
    ['a permission error with a fallback code', apiError(403, 'MODEL_UNAVAILABLE')],
    ['a bad request with a fallback code', apiError(400, 'UPSTREAM_UNAVAILABLE', 'body')],
    ['an unknown Cherry code on a 503', apiError(503, 'SOMETHING_NEW')],
    ['an inherited object key as a header code', apiError(503, 'constructor')],
    ['an inherited object key as a body code', apiError(503, 'toString', 'body')],
    ['a prototype accessor name as a body code', apiError(503, '__proto__', 'body')],
    ['a cancel', Object.assign(new Error('aborted'), { name: 'AbortError' })]
  ])('stops on %s', (_label, error) => {
    expect(classifyAutoFailure(error)).toBeNull()
  })
})

describe('shouldAutoFallBack', () => {
  it('falls back only for error kinds the policy lists', () => {
    expect(shouldAutoFallBack(policy(['timeout']), apiError(504))).toBe(true)
    expect(shouldAutoFallBack(policy(['timeout']), apiError(503))).toBe(false)
    expect(shouldAutoFallBack(policy([]), apiError(504))).toBe(false)
  })

  it('waits on a rate limit instead of switching, even when the policy lists it', () => {
    expect(shouldAutoFallBack(policy(['rate_limited']), apiError(429, 'RATE_LIMITED'))).toBe(false)
  })
})

describe('createAutoFirstContentGate', () => {
  async function gate(parts: LanguageModelV3StreamPart[], failure: unknown, onAnswered?: () => void) {
    const pending = [...parts]
    const source = new ReadableStream<LanguageModelV3StreamPart>({
      pull(controller) {
        const part = pending.shift()
        if (part) controller.enqueue(part)
        else controller.error(failure)
      }
    })
    const result = await createAutoFirstContentGate(onAnswered).wrapStream!({
      doStream: async () => ({ stream: source }),
      doGenerate: async () => {
        throw new Error('not used')
      },
      params: { prompt: [] },
      model: {} as never
    })
    const reader = result.stream.getReader()
    const received: LanguageModelV3StreamPart[] = []
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) return { received, rejected: undefined }
        received.push(value)
      }
    } catch (error) {
      return { received, rejected: error }
    }
  }

  const failure = apiError(502, 'UPSTREAM_UNAVAILABLE')

  // Review finding: a stream that emits text and then rejects must not be re-routed.
  it('ends a stream that fails after text with an error part instead of rejecting', async () => {
    const { received, rejected } = await gate(
      [
        { type: 'stream-start', warnings: [] },
        { type: 'text-delta', id: 't', delta: 'Hello' }
      ],
      failure
    )

    expect(rejected).toBeUndefined()
    expect(received.at(-1)).toEqual({ type: 'error', error: failure })
  })

  it('reports the attempt as answered once, at its first generated content', async () => {
    const answered = vi.fn()
    await gate(
      [
        { type: 'stream-start', warnings: [] },
        { type: 'text-delta', id: 't', delta: 'Hel' },
        { type: 'text-delta', id: 't', delta: 'lo' }
      ],
      failure,
      answered
    )

    expect(answered).toHaveBeenCalledTimes(1)
  })

  it('rejects a stream that fails before generated content, so the next model can answer', async () => {
    const answered = vi.fn()
    const { received, rejected } = await gate(
      [
        { type: 'stream-start', warnings: [] },
        { type: 'text-delta', id: 't', delta: '' }
      ],
      failure,
      answered
    )

    expect(rejected).toBe(failure)
    expect(received).toEqual([{ type: 'stream-start', warnings: [] }])
    expect(answered).not.toHaveBeenCalled()
  })
})
