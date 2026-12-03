import { describe, expect, it } from 'vitest'

import type { Model, RuntimeReasoning } from '@shared/data/types/model'

import {
  deriveThinkingOptions,
  isThinkingEnabled,
  nearestThinkingOption,
  resolveReasoningEffortForModel
} from '../reasoning'

const model = (reasoning?: RuntimeReasoning, capabilities: string[] = ['reasoning']): Model =>
  ({
    id: 'p::m',
    providerId: 'p',
    apiModelId: 'm',
    name: 'm',
    capabilities,
    reasoning,
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }) as Model

describe('deriveThinkingOptions', () => {
  it('returns undefined when the model or active profile exposes no control', () => {
    expect(deriveThinkingOptions(model(undefined, []))).toBeUndefined()
    expect(deriveThinkingOptions(model(undefined))).toBeUndefined()
  })

  it('exposes an on/off toggle for fixed-reasoning models without a tunable vocabulary', () => {
    expect(deriveThinkingOptions(model({ selectableEfforts: [] }))).toEqual(['default', 'none'])
    expect(deriveThinkingOptions(model({ selectableEfforts: [], controls: [] }))).toEqual(['default', 'none'])
  })

  it('only presents the selectable efforts projected by registry enrichment', () => {
    expect(
      deriveThinkingOptions(
        model({
          controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] }],
          selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh']
        })
      )
    ).toEqual(['default', 'none', 'low', 'medium', 'high', 'xhigh'])
  })
})

describe('nearestThinkingOption', () => {
  const options = ['default', 'none', 'low', 'medium', 'high', 'max'] as const

  it('keeps an in-vocabulary value', () => {
    expect(nearestThinkingOption('medium', options)).toBe('medium')
  })

  it("maps the legacy 'xhigh' alias onto the adjacent native tier", () => {
    expect(nearestThinkingOption('xhigh', options)).toBe('max')
  })

  it('breaks distance ties upward (minimal → low, not none)', () => {
    expect(nearestThinkingOption('minimal', options)).toBe('low')
  })

  it("never returns 'default'", () => {
    expect(nearestThinkingOption('high', ['default', 'high'])).toBe('high')
  })
})

describe('fixed-reasoning toggle projection (#24820)', () => {
  it('keeps an explicit off when switching to a fixed model', () => {
    expect(resolveReasoningEffortForModel(model({ selectableEfforts: [] }), 'none')).toBe('none')
  })

  it('maps a stale tunable effort back to provider Default instead of turning thinking off', () => {
    expect(resolveReasoningEffortForModel(model({ selectableEfforts: [] }), 'high')).toBe('default')
    expect(resolveReasoningEffortForModel(model({ selectableEfforts: [] }), undefined)).toBe('default')
  })

  it('distinguishes thinking on from off', () => {
    expect(isThinkingEnabled('none')).toBe(false)
    expect(isThinkingEnabled('default')).toBe(true)
    expect(isThinkingEnabled('high')).toBe(true)
    expect(isThinkingEnabled(undefined)).toBe(true)
  })
})
