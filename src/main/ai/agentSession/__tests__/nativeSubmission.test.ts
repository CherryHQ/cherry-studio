import { describe, expect, it } from 'vitest'

import { classifyAiSdkFailure } from '@main/ai/runtime/aiSdk/failureFacts'
import { shouldReportFailure } from '@shared/utils/errorReporting'

import { nativeOutcomeTerminal } from '../nativeSubmission'

describe('nativeOutcomeTerminal', () => {
  it.each([
    ['net::ERR_SSL_BAD_RECORD_MAC_ALERT', 'proxy'],
    ['net::ERR_CONNECTION_RESET', 'stream'],
    ['net::ERR_NAME_NOT_RESOLVED', 'network']
  ] as const)('preserves transport provenance for %s', (message, reason) => {
    const terminal = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model-error', message }
    })
    if (terminal?.status !== 'error') throw new Error('Expected an error terminal')
    expect(terminal.error).toMatchObject({ name: 'ProviderTransportError', message, reason })
    const failure = classifyAiSdkFailure(terminal.error)
    expect(failure).toMatchObject({
      runtime: 'ai-sdk',
      source: 'environment',
      kind: 'expected',
      reason,
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it('keeps non-transport native failure details', () => {
    expect(
      nativeOutcomeTerminal({
        outcome: 'failed',
        error: { operation: 'input', code: 'model-error', message: '429: CONCURRENCY_LIMITED' }
      })
    ).toMatchObject({ status: 'error', error: { name: 'Error', reason: 'model-error' } })
    expect(
      nativeOutcomeTerminal({
        outcome: 'unanswered',
        error: { operation: 'input', code: 'output-truncated', message: 'Output limit reached' }
      })
    ).toMatchObject({
      status: 'error',
      error: { reason: 'output-truncated', finishReason: 'length', i18nKey: 'output_token_limit_reached' }
    })
  })

  it('recovers structured statusCode 400 from leading HTTP 400 native error prefixes only', () => {
    const issuePayload =
      '400: {"error":{"message":"Keep the entire model turn and its original tool results together.","type":"upstream_error","param":"","code":"bad_request"}}'
    expect(
      nativeOutcomeTerminal({
        outcome: 'failed',
        error: { operation: 'input', code: 'model-error', message: issuePayload }
      })
    ).toMatchObject({
      status: 'error',
      error: { name: 'Error', reason: 'model-error', statusCode: 400, message: issuePayload }
    })

    const rateLimited = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model-error', message: '429: CONCURRENCY_LIMITED' }
    })
    if (rateLimited?.status !== 'error') throw new Error('Expected an error terminal')
    expect(rateLimited.error).not.toHaveProperty('statusCode')

    const prose = nativeOutcomeTerminal({
      outcome: 'failed',
      error: { operation: 'input', code: 'model-error', message: 'Upstream mentioned code 400 in detail' }
    })
    if (prose?.status !== 'error') throw new Error('Expected an error terminal')
    expect(prose.error).not.toHaveProperty('statusCode')
  })
})
