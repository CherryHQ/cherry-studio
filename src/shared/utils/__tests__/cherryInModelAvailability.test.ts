import { describe, expect, it } from 'vitest'

import { ModelSchema } from '@shared/data/types/model'

import { classifyCherryInUnavailable, findCompatibleCherryInAlternatives } from '../cherryInModelAvailability'

const baseModel = ModelSchema.parse({
  id: 'cherryin::stepfun-step-3-5-flash-free',
  providerId: 'cherryin',
  apiModelId: 'stepfun/step-3.5-flash:free',
  name: 'Step 3.5 Flash (Free)',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
})

const candidate = (overrides: Record<string, unknown> = {}) =>
  ModelSchema.parse({
    ...baseModel,
    ...overrides
  })

describe('classifyCherryInUnavailable', () => {
  it('treats delisted, deprecated, or replaced models as retired', () => {
    expect(classifyCherryInUnavailable({ isDelisted: true })).toBe('retired')
    expect(classifyCherryInUnavailable({ isDeprecated: true })).toBe('retired')
    expect(classifyCherryInUnavailable({ hasReplaceWith: true })).toBe('retired')
  })

  it('maps quota exhaustion to free-tier changes', () => {
    expect(classifyCherryInUnavailable({ errorText: '402 insufficient_balance', status: 402 })).toBe(
      'free_tier_changed'
    )
    expect(classifyCherryInUnavailable({ errorText: 'free quota exhausted' })).toBe('free_tier_changed')
  })

  it('maps retired signals and model-not-found to retired', () => {
    expect(classifyCherryInUnavailable({ errorText: 'model_not_found' })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: '404 model does not exist', status: 404 })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: 'model has been retired' })).toBe('retired')
  })

  it('maps transient failures to temporary when provider is reachable', () => {
    expect(classifyCherryInUnavailable({ errorText: 'service unavailable', providerReachable: true })).toBe('temporary')
    expect(classifyCherryInUnavailable({ errorText: 'fetch failed', providerReachable: true })).toBe('temporary')
    expect(classifyCherryInUnavailable({ errorText: 'rate limit exceeded', status: 429 })).toBe('temporary')
  })

  it('maps auth and permission failures to unsupported', () => {
    expect(classifyCherryInUnavailable({ errorText: '401 unauthorized' })).toBe('unsupported')
    expect(classifyCherryInUnavailable({ errorText: '403 forbidden', status: 403 })).toBe('unsupported')
  })

  it('labels unknown states as unknown rather than guessing', () => {
    expect(classifyCherryInUnavailable({})).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: 'something unexpected happened' })).toBe('unknown')
  })
})

describe('findCompatibleCherryInAlternatives', () => {
  it('suggests enabled same-provider chat models, free first', () => {
    const freeAlt = candidate({
      id: 'cherryin::qwen-free',
      apiModelId: 'qwen/qwen3.5-9b(free)',
      name: 'Qwen Free'
    })
    const paidAlt = candidate({
      id: 'cherryin::qwen-paid',
      apiModelId: 'qwen/qwen3.5-9b',
      name: 'Qwen Paid'
    })
    const otherProvider = candidate({ id: 'openai::gpt', providerId: 'openai', name: 'GPT' })
    const disabled = candidate({ id: 'cherryin::disabled', name: 'Disabled', isEnabled: false })
    const deprecated = candidate({ id: 'cherryin::old', name: 'Old', isDeprecated: true })

    const result = findCompatibleCherryInAlternatives({
      unavailable: baseModel,
      candidates: [paidAlt, otherProvider, disabled, deprecated, freeAlt],
      failedModelIds: new Set()
    })

    expect(result.map((m) => m.id)).toEqual([freeAlt.id, paidAlt.id])
  })

  it('excludes the unavailable model and already-failed models', () => {
    const alt = candidate({ id: 'cherryin::alt', name: 'Alt' })
    const result = findCompatibleCherryInAlternatives({
      unavailable: baseModel,
      candidates: [baseModel, alt],
      failedModelIds: new Set([alt.id])
    })
    expect(result).toEqual([])
  })
})
