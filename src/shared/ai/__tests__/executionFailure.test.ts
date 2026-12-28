import { describe, expect, it } from 'vitest'

import { executionFailureSchema } from '@cherrystudio/remote-protocol/failure'

import { toExecutionFailure } from '../executionFailure'

describe('execution failure projection', () => {
  it('omits the primary model when only the fallback provider is known', () => {
    const error = { name: 'Error', stack: null, message: 'Bad request', providerId: 'backup' }
    expect(toExecutionFailure(error, 'primary::model').failure.context).toStrictEqual({ providerId: 'backup' })
  })

  it('uses the failed model even when the fallback shares the primary provider', () => {
    const error = { name: 'Error', stack: null, message: 'Bad request', providerId: 'openai', modelId: 'mini' }
    expect(toExecutionFailure(error, 'openai::large').failure.context).toMatchObject({
      providerId: 'openai',
      modelId: 'mini'
    })
  })

  it('keeps a fresh Groq entitlement failure non-retryable with its HTTP status', () => {
    expect(
      toExecutionFailure(
        {
          name: 'APIError',
          stack: null,
          message: `service_tier auto is not available for this org. You can check your plan at
[Billing - Plans](https://console.groq.com/settings/billing/plans), and upgrade to access the
required service tier.`,
          statusCode: 400
        },
        'groq::openai/gpt-oss-20b'
      )
    ).toMatchObject({
      retryable: false,
      failure: { reasonCode: 'permission', context: { statusCode: 400, providerId: 'groq' } }
    })
  })

  it('extracts a subscription rejection from CLI-style errors without confusing it with remote authorization', () => {
    const failure = toExecutionFailure(
      {
        name: 'Error',
        stack: '/Users/private/stack',
        message:
          '403: {"type":"server_error","message":"An active OpenCode Go subscription is required to use Go models.","token":"secret"}'
      },
      'opencode::deepseek-flash'
    )
    expect(failure).toMatchObject({
      message: 'An active OpenCode Go subscription is required to use Go models.',
      retryable: false,
      failure: {
        reasonCode: 'permission',
        source: { layer: 'provider' },
        context: { statusCode: 403, providerId: 'opencode' }
      }
    })
    expect(JSON.stringify(failure)).not.toMatch(/secret|private|stack/)
  })

  it('keeps a timeout duration out of the provider HTTP status', () => {
    const failure = toExecutionFailure({
      name: 'Error',
      message: 'Connection timed out after 500 ms',
      stack: null
    })

    expect(failure.failure).toEqual({
      version: 1,
      reasonCode: 'network',
      source: { layer: 'runtime' },
      context: {}
    })
  })

  // Catches a stored provider error like `cherryin API error (401): …` losing its auth diagnosis.
  it.each([
    ['cherryin API error (401): {"error":{"message":"invalid token"}}', 'auth'],
    ['Task timed out after 401 minute(s)', 'network']
  ])('reads the status of a parenthesized API error, not of a duration: %s', (message, reasonCode) => {
    expect(toExecutionFailure({ name: 'Error', message, stack: null }).failure.reasonCode).toBe(reasonCode)
  })

  it('preserves an existing classification when provider payloads were already redacted', () => {
    expect(
      toExecutionFailure({
        name: 'APIError',
        message: 'Request rejected',
        stack: null,
        providerErrorCategory: 'region',
        statusCode: 403
      }).failure.reasonCode
    ).toBe('region')
  })

  it('keeps a statusless busy rejection a runtime failure, not a provider one', () => {
    const failure = toExecutionFailure({
      name: 'RequestError',
      stack: null,
      message: 'RequestError -32600: another turn is already in progress',
      providerErrorCategory: 'busy',
      data: { code: 'turn.agent_busy' }
    })
    expect(failure.failure).toEqual({
      version: 1,
      reasonCode: 'internal',
      source: { layer: 'runtime' },
      context: {}
    })
  })

  it('lets an authoritative HTTP status override a declared busy tag', () => {
    const server = toExecutionFailure({
      name: 'APIError',
      stack: null,
      message: 'The server is still busy',
      providerErrorCategory: 'busy',
      statusCode: 503
    })
    expect(server.failure).toMatchObject({ reasonCode: 'provider_unavailable', source: { layer: 'provider' } })
    const badRequest = toExecutionFailure({
      name: 'APIError',
      stack: null,
      message: 'previous result is still generating',
      providerErrorCategory: 'busy',
      statusCode: 400
    })
    expect(badRequest.failure).toMatchObject({ source: { layer: 'provider' } })
    expect(badRequest.failure.reasonCode).not.toBe('internal')
  })

  it('keeps diagnostic bytes bounded and excludes credentials and local paths', () => {
    const failure = toExecutionFailure({
      name: 'Error',
      message: 'Cannot read /Users/alice/private/file; token=secret',
      stack: 'private',
      responseBody: null
    })
    expect(failure.message).not.toMatch(/alice|secret/)
    const large = toExecutionFailure({
      name: 'Error',
      message: '\u0001'.repeat(500),
      stack: null,
      providerId: '\u0001'.repeat(128),
      modelId: '\u0001'.repeat(128)
    })
    expect(executionFailureSchema.safeParse(large).success).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(large)).length).toBeLessThanOrEqual(4096)
  })

  it('preserves field-level diagnostics for compaction summarization 400 validation errors', () => {
    const failure = toExecutionFailure({
      name: 'Error',
      message:
        'Compaction failed: Summarization failed: 400: {"error":{"type":"invalid_request_error","message":"Bad Request","issues":[{"code":"custom","message":"String must not contain null bytes","path":["messages",1,"content"]}]}}',
      stack: null
    })
    expect(failure.message).toContain('messages.1.content')
    expect(failure.message).toContain('String must not contain null bytes')
    expect(executionFailureSchema.safeParse(failure).success).toBe(true)
  })
})
