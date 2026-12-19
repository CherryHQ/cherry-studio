import { describe, expect, it } from 'vitest'

import { MODEL_CAPABILITY, ModelSchema } from '@shared/data/types/model'

import {
  classifyCherryInUnavailable,
  findCompatibleCherryInAlternatives,
  getCherryInStructuredStatus,
  getCherryInTerminalError,
  isCherryInModelTarget,
  isCherryInProviderRecord
} from '../cherryInModelAvailability'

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
  it('treats deprecated or replaced models as retired', () => {
    expect(classifyCherryInUnavailable({ isDeprecated: true })).toBe('retired')
    expect(classifyCherryInUnavailable({ hasReplaceWith: true })).toBe('retired')
  })

  it('maps quota exhaustion with a free signal to free-tier changes', () => {
    expect(classifyCherryInUnavailable({ errorText: 'free quota exhausted' })).toBe('free_tier_changed')
    expect(
      classifyCherryInUnavailable({
        errorText: '402 free quota exhausted',
        status: 402,
        providerErrorCategory: 'quota'
      })
    ).toBe('free_tier_changed')
  })

  it('keeps paid quota exhaustion unknown without a free signal', () => {
    expect(classifyCherryInUnavailable({ errorText: '402 insufficient_balance', status: 402 })).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: 'billing_hard_limit_reached' })).toBe('unknown')
  })

  it('maps explicit retired signals to retired but keeps bare model errors unknown', () => {
    expect(classifyCherryInUnavailable({ errorText: 'model has been retired' })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: 'model has been sunset' })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: 'model_not_found' })).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: '404 model does not exist', status: 404 })).toBe('unknown')
  })

  it('keeps parameter deprecations unknown but retires model-specific deprecations', () => {
    expect(
      classifyCherryInUnavailable({
        errorText: 'top_p is deprecated for this model',
        status: 400,
        providerErrorCategory: 'bad_request'
      })
    ).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: 'model "step-3" is deprecated' })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: 'model has been removed' })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: 'model is no longer supported' })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: 'key has been removed' })).toBe('unknown')
  })

  it('keeps parameter removal wording unknown when it does not target the model', () => {
    // bad_request taxonomy: the complaint targets `top_p`, not the model itself.
    expect(
      classifyCherryInUnavailable({
        errorText: 'top_p is no longer supported for this model',
        status: 400,
        providerErrorCategory: 'bad_request'
      })
    ).toBe('unknown')
    expect(
      classifyCherryInUnavailable({
        errorText: 'top_p has been removed; use top_k instead',
        status: 400,
        providerErrorCategory: 'bad_request'
      })
    ).toBe('unknown')
  })

  it('keeps scoped availability wording unknown instead of retired', () => {
    expect(
      classifyCherryInUnavailable({
        errorText: 'This model models/gemini-2.5-flash is no longer available to new users'
      })
    ).toBe('unknown')
  })

  it('prefers structured status over misleading text', () => {
    // A 503 carrying "model unavailable" is a server failure, not a retirement.
    expect(
      classifyCherryInUnavailable({
        errorText: 'model unavailable',
        status: 503,
        providerErrorCategory: 'server'
      })
    ).toBe('temporary')
  })

  it('maps server and rate-limit failures to temporary', () => {
    expect(classifyCherryInUnavailable({ errorText: 'service unavailable' })).toBe('temporary')
    expect(classifyCherryInUnavailable({ errorText: 'rate limit exceeded', status: 429 })).toBe('temporary')
    expect(classifyCherryInUnavailable({ errorText: 'overloaded', providerErrorCategory: 'server' })).toBe('temporary')
  })

  it('keeps network, auth, and permission failures unknown without specific evidence', () => {
    expect(classifyCherryInUnavailable({ errorText: 'fetch failed' })).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: '401 unauthorized' })).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: '403 forbidden', status: 403 })).toBe('unknown')
  })

  it('lets structured server and rate-limit evidence outrank retirement prose', () => {
    // Shared-taxonomy precedence: 5xx/429 categorization is decided before
    // deprecated wording, so prose mentioning the model cannot reclassify a
    // transient provider failure as a retirement.
    expect(
      classifyCherryInUnavailable({
        errorText: '503 model is no longer available',
        status: 503,
        providerErrorCategory: 'server'
      })
    ).toBe('temporary')
    expect(
      classifyCherryInUnavailable({
        errorText: '429 model has been removed from rotation',
        status: 429,
        providerErrorCategory: 'rate_limit'
      })
    ).toBe('temporary')
    expect(
      classifyCherryInUnavailable({
        errorText: '503 model has been retired',
        status: 503,
        providerErrorCategory: 'server'
      })
    ).toBe('temporary')
  })

  it('keeps quota evidence ahead of retirement prose', () => {
    expect(
      classifyCherryInUnavailable({
        errorText: 'free quota exhausted for the retired model tier',
        status: 402,
        providerErrorCategory: 'quota'
      })
    ).toBe('free_tier_changed')
  })

  it('requires the model as the subject of retirement wording', () => {
    expect(
      classifyCherryInUnavailable({
        errorText: 'top_p has been retired for this model',
        status: 400,
        providerErrorCategory: 'bad_request'
      })
    ).toBe('unknown')
    expect(
      classifyCherryInUnavailable({
        errorText: 'key has been retired',
        status: 400,
        providerErrorCategory: 'bad_request'
      })
    ).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: 'this model has been retired' })).toBe('retired')
    expect(classifyCherryInUnavailable({ errorText: 'model step-3 is discontinued' })).toBe('retired')
  })

  it('does not read negated lifecycle wording as retirement', () => {
    expect(classifyCherryInUnavailable({ errorText: 'model is not retired' })).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: 'these models are not deprecated' })).toBe('unknown')
    expect(
      classifyCherryInUnavailable({
        errorText: 'model is not discontinued; temporarily overloaded',
        providerErrorCategory: 'server'
      })
    ).toBe('temporary')
  })

  it('keeps scoped availability variants unknown', () => {
    expect(classifyCherryInUnavailable({ errorText: 'model x is no longer available from the free tier' })).toBe(
      'unknown'
    )
    expect(classifyCherryInUnavailable({ errorText: 'model x is no longer available for free users' })).toBe('unknown')
    expect(classifyCherryInUnavailable({ errorText: 'model x is no longer available on the free plan' })).toBe(
      'unknown'
    )
    // An independent unscoped retirement statement in the same message counts.
    expect(
      classifyCherryInUnavailable({
        errorText: 'model x is no longer available to new users. model x has been retired'
      })
    ).toBe('retired')
  })

  it('does not treat negated or incidental free wording as a free-tier signal', () => {
    expect(
      classifyCherryInUnavailable({
        errorText: '402 non-free quota exhausted',
        status: 402,
        providerErrorCategory: 'quota'
      })
    ).toBe('unknown')
    expect(
      classifyCherryInUnavailable({
        errorText: '402 freedom plan quota exhausted',
        status: 402,
        providerErrorCategory: 'quota'
      })
    ).toBe('unknown')
    expect(
      classifyCherryInUnavailable({
        errorText: '402 free_tier quota exhausted',
        status: 402,
        providerErrorCategory: 'quota'
      })
    ).toBe('free_tier_changed')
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

  it('never offers a reranker as an embedding replacement', () => {
    const embeddingModel = candidate({
      id: 'cherryin::bge-m3',
      apiModelId: 'bge-m3',
      name: 'BGE M3',
      capabilities: [MODEL_CAPABILITY.EMBEDDING]
    })
    const reranker = candidate({
      id: 'cherryin::reranker-free',
      apiModelId: 'reranker-free',
      name: 'Reranker Free',
      capabilities: [MODEL_CAPABILITY.RERANK]
    })
    const embeddingAlt = candidate({
      id: 'cherryin::other-embedding',
      apiModelId: 'other-embedding',
      name: 'Other Embedding',
      capabilities: [MODEL_CAPABILITY.EMBEDDING]
    })
    const result = findCompatibleCherryInAlternatives({
      unavailable: embeddingModel,
      candidates: [reranker, embeddingAlt],
      failedModelIds: new Set()
    })
    expect(result.map((m) => m.id)).toEqual([embeddingAlt.id])
  })
})

describe('getCherryInTerminalError', () => {
  it('unwraps RetryError to its terminal failure for structured evidence', () => {
    const terminal = { name: 'AI_APICallError', message: 'model unavailable', statusCode: 503 }
    const retry = { name: 'AI_RetryError', message: 'Failed', lastError: terminal, errors: [terminal] }
    expect(getCherryInTerminalError(retry)).toBe(terminal)
    expect(getCherryInStructuredStatus(retry)).toEqual({ status: 503, providerErrorCategory: undefined })
    expect(getCherryInStructuredStatus({ ...terminal, providerErrorCategory: 'server' })).toEqual({
      status: 503,
      providerErrorCategory: 'server'
    })
  })
})

describe('isCherryInModelTarget', () => {
  it('matches the canonical provider id without a provider record', () => {
    expect(isCherryInModelTarget({ providerId: 'cherryin' })).toBe(true)
    expect(isCherryInModelTarget({ providerId: 'openai' })).toBe(false)
  })

  it('matches duplicated CherryIN instances via presetProviderId', () => {
    expect(
      isCherryInModelTarget({ providerId: 'custom-cherryin' }, { id: 'custom-cherryin', presetProviderId: 'cherryin' })
    ).toBe(true)
    expect(isCherryInProviderRecord({ id: 'custom-cherryin', presetProviderId: 'cherryin' })).toBe(true)
    expect(
      isCherryInModelTarget({ providerId: 'custom-openai' }, { id: 'custom-openai', presetProviderId: 'openai' })
    ).toBe(false)
  })
})
