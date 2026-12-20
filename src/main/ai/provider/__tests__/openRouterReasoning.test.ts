import { describe, expect, it } from 'vitest'

import { openRouterReasoningFromMetadata, parseOpenRouterReasoningMetadata } from '../listModels/openRouterReasoning'

const GATEWAY_EFFORTS = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'] as const

describe('openRouterReasoningFromMetadata', () => {
  it('publishes the full gateway vocabulary for an explicit null supported_efforts allowlist', () => {
    const reasoning = openRouterReasoningFromMetadata({
      reasoning: { supported_efforts: null },
      supported_parameters: ['reasoning', 'reasoning_effort']
    })

    expect(reasoning?.controls).toEqual([{ kind: 'effort', values: [...GATEWAY_EFFORTS] }])
    expect(reasoning?.selectableEfforts).toEqual([...GATEWAY_EFFORTS])
  })

  it('preserves a declared default covered by the gateway vocabulary', () => {
    const reasoning = openRouterReasoningFromMetadata({
      reasoning: { supported_efforts: null, default_effort: 'max' }
    })

    expect(reasoning?.controls).toEqual([{ kind: 'effort', values: [...GATEWAY_EFFORTS], default: 'max' }])
    expect(reasoning?.defaultEffort).toBe('max')
  })

  it('falls back to standard tiers when supported_efforts is omitted but reasoning_effort is advertised', () => {
    const reasoning = openRouterReasoningFromMetadata({
      reasoning: { mandatory: true },
      supported_parameters: ['reasoning', 'reasoning_effort']
    })

    expect(reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high'])
  })

  it('strips none when mandatory is true', () => {
    const reasoning = openRouterReasoningFromMetadata({
      reasoning: { mandatory: true, supported_efforts: ['none', 'high'], default_effort: 'high' }
    })

    expect(reasoning?.controls).toEqual([{ kind: 'effort', values: ['high'], default: 'high' }])
    expect(reasoning?.selectableEfforts).toEqual(['high'])
  })

  it('keeps toggle and preserves default_enabled when mandatory is false', () => {
    const reasoning = openRouterReasoningFromMetadata({
      reasoning: { mandatory: false, supported_efforts: ['none', 'high'], default_enabled: true }
    })

    expect(reasoning?.controls).toEqual([
      { kind: 'effort', values: ['none', 'high'] },
      { kind: 'toggle', default: true }
    ])
  })

  it('supports toggle-only reasoning models without effort tiers', () => {
    const fromBlock = openRouterReasoningFromMetadata({
      reasoning: { mandatory: false, default_enabled: false }
    })
    const fromParamsRecord = openRouterReasoningFromMetadata({
      supported_parameters: { reasoning: true }
    })

    expect(fromBlock?.controls).toEqual([{ kind: 'toggle', default: false }])
    expect(fromParamsRecord?.controls).toEqual([{ kind: 'toggle' }])
  })

  it('preserves reasoning capability for mandatory always-on reasoners without user controls', () => {
    expect(
      parseOpenRouterReasoningMetadata({
        reasoning: { mandatory: true },
        supported_parameters: ['reasoning']
      })
    ).toEqual({
      isReasoning: true
    })
  })

  it('ignores non-object reasoning shapes instead of throwing', () => {
    expect(openRouterReasoningFromMetadata({ reasoning: true })).toBeUndefined()
    expect(openRouterReasoningFromMetadata({ reasoning: 'high' })).toBeUndefined()
  })
})
