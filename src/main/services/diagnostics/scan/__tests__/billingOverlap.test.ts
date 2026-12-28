import { describe, expect, it } from 'vitest'

import { diagnose } from '../engine'
import type { LogRecord } from '../types'

function record(message: string): LogRecord {
  return { timestampMs: 1_000, level: 'error', message }
}

/** A numbered reservation must not double-count under the generic billing rule. */
describe('provider billing overlap', () => {
  it('reports a numbered 402 once under the reservation rule', () => {
    const findings = diagnose([
      record(
        'APICallError: This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571.'
      )
    ])

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ ruleId: 'provider-insufficient-credit-for-max-tokens', count: 1 })
  })

  it('still reports a bare 402 under the generic payment rule', () => {
    const findings = diagnose([
      record('HTTP 402 Payment Required: {"code":30001,"message":"Sorry, your account balance is insufficient"}')
    ])

    expect(findings.map((finding) => finding.ruleId)).toEqual(['provider-payment-required'])
  })
})
