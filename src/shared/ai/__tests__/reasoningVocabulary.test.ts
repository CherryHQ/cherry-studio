import { describe, expect, it } from 'vitest'

import type { Model, RuntimeReasoning } from '@shared/data/types/model'

import {
  deriveThinkingOptions,
  getDefaultReasoningEffort,
  nearestThinkingOption,
  resolveSupportedReasoningEffort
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
    expect(deriveThinkingOptions(model({ selectableEfforts: [] }))).toBeUndefined()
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

describe('application reasoning defaults', () => {
  it('does not enable a toggle-only model when Default is selected', () => {
    const toggle = model({ controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'high'] })

    expect(getDefaultReasoningEffort(toggle)).toBeUndefined()
    expect(resolveSupportedReasoningEffort(toggle, 'default')).toBe('default')
    expect(resolveSupportedReasoningEffort(toggle, 'none')).toBe('none')
    expect(resolveSupportedReasoningEffort(toggle, 'high')).toBe('high')
  })

  it('uses the lower middle of ordered graded efforts, excluding Off and Auto', () => {
    const adjustable = model({ selectableEfforts: ['auto', 'high', 'none', 'medium', 'minimal', 'low'] })

    expect(getDefaultReasoningEffort(adjustable)).toBe('low')
    expect(resolveSupportedReasoningEffort(adjustable, 'default')).toBe('low')
    expect(resolveSupportedReasoningEffort(adjustable, 'ultra')).toBe('low')
    expect(resolveSupportedReasoningEffort(adjustable, 'high')).toBe('high')
  })

  it('preserves provider Default when the model declares a supported default', () => {
    const declared = model({ selectableEfforts: ['none', 'low', 'medium', 'high'], defaultEffort: 'high' })

    expect(getDefaultReasoningEffort(declared)).toBe('high')
    expect(resolveSupportedReasoningEffort(declared, 'default')).toBe('default')
  })

  it('leaves models with no reasoning vocabulary at Default', () => {
    expect(getDefaultReasoningEffort(model(undefined, []))).toBeUndefined()
    expect(resolveSupportedReasoningEffort(model(undefined, []), 'default')).toBe('default')
  })
})
