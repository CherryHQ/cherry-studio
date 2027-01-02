import { describe, expect, it } from 'vitest'

import { executionFailureSchema } from '@cherrystudio/remote-protocol/failure'

import { toExecutionFailure } from '../executionFailure'

describe('execution failure projection', () => {
  it('projects launch size as schema-valid runtime invalid input without an HTTP status', () => {
    const result = toExecutionFailure({
      name: 'Error',
      message: 'Claude Code process failed to start',
      stack: null,
      claudeCodeExitCategory: 'launch_size'
    })
    expect(result.failure).toMatchObject({ reasonCode: 'invalid_input', source: { layer: 'runtime' } })
    expect(result.failure.context?.statusCode).toBeUndefined()
    expect(executionFailureSchema.safeParse(result).success).toBe(true)
  })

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

  it('does not read a prose token count as an HTTP status', () => {
    const failure = toExecutionFailure(
      { name: 'Error', stack: null, message: 'Input exceeds the context limit by 500 tokens' },
      'openai::gpt-5'
    )
    expect(failure.failure.context?.statusCode).toBeUndefined()
    expect(failure.failure.reasonCode).not.toBe('provider_unavailable')
  })

  it('still reads an explicit status stated in the text', () => {
    expect(
      toExecutionFailure({ name: 'Error', stack: null, message: '429 null' }, 'openai::gpt-5').failure.context
        ?.statusCode
    ).toBe(429)
    expect(
      toExecutionFailure({ name: 'Error', stack: null, message: 'HTTP 503 from upstream' }, 'openai::gpt-5').failure
        .context?.statusCode
    ).toBe(503)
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

  it.each([
    ['429 rate limit exceeded', 429],
    ['429 [object Object]', 429],
    ['API Error: 403 forbidden', 403],
    ['400 null (request id: abc)', 400]
  ])('keeps the explicit status of a plain error: %s', (message, statusCode) => {
    const failure = toExecutionFailure({ name: 'Error', message, stack: null }).failure
    expect(failure.context?.statusCode).toBe(statusCode)
  })

  it('does not read a token count in prose as a status', () => {
    const failure = toExecutionFailure({
      name: 'Error',
      message: 'Input exceeds the context limit by 500 tokens',
      stack: null
    }).failure
    expect(failure.context?.statusCode).toBeUndefined()
  })

  it('reads the status from an SDK "Error code: NNN" prefix but not from later prose', () => {
    const prefixed = toExecutionFailure({
      name: 'Error',
      message: 'Error code: 400 - bad request',
      stack: null
    }).failure
    expect(prefixed.context?.statusCode).toBe(400)
    const prose = toExecutionFailure({ name: 'Error', message: 'The Error code: 400 note', stack: null }).failure
    expect(prose.context?.statusCode).toBeUndefined()
  })

  it('reads the status from an HTTP-versioned status line', () => {
    const failure = toExecutionFailure({
      name: 'Error',
      message: 'HTTP/1.1 429 Too Many Requests',
      stack: null
    }).failure
    expect(failure.context?.statusCode).toBe(429)
  })
})
