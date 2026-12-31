import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'

import {
  MAX_PERSISTED_PAINTING_MODELS,
  PAINTING_MODEL_PARAMS_CACHE_KEY,
  readPersistedPaintingParams,
  sanitizeParamsForPersistence,
  writePersistedPaintingParams
} from '../persistedPaintingParams'

describe('persistedPaintingParams', () => {
  beforeEach(() => {
    cacheService.setPersist(PAINTING_MODEL_PARAMS_CACHE_KEY, {})
    vi.restoreAllMocks()
  })

  it('round-trips sticky params per unique model id', () => {
    writePersistedPaintingParams('openai', 'gpt-image-2.6-flare', {
      quality: 'low',
      size: '1536x1024',
      numImages: 2,
      background: 'transparent',
      outputFormat: 'png',
      customSize_width: 1200,
      customSize_height: 800
    })

    expect(readPersistedPaintingParams('openai', 'gpt-image-2.6-flare')).toEqual({
      quality: 'low',
      size: '1536x1024',
      numImages: 2,
      background: 'transparent',
      outputFormat: 'png',
      customSize_width: 1200,
      customSize_height: 800
    })
    expect(readPersistedPaintingParams('openai', 'gpt-image-2.6-sunburst')).toBeUndefined()
    expect(readPersistedPaintingParams('other', 'gpt-image-2.6-flare')).toBeUndefined()
  })

  it('excludes seed, forbidden keys, and non-serializable values while keeping quality auto', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular

    expect(
      sanitizeParamsForPersistence({
        quality: 'auto',
        size: '1024x1024',
        seed: 42,
        badFn: () => 'nope',
        badSym: Symbol('x'),
        badNum: Number.NaN,
        badInf: Number.POSITIVE_INFINITY,
        undef: undefined,
        circular,
        ['__proto__']: { polluted: true },
        constructor: 'bad',
        prototype: 'bad'
      })
    ).toEqual({
      quality: 'auto',
      size: '1024x1024'
    })
  })

  it('returns a fresh copy on read so callers cannot mutate cached state', () => {
    writePersistedPaintingParams('openai', 'gpt-image-1', { quality: 'low' })
    const first = readPersistedPaintingParams('openai', 'gpt-image-1')
    expect(first).toEqual({ quality: 'low' })
    if (first) first.quality = 'high'

    expect(readPersistedPaintingParams('openai', 'gpt-image-1')).toEqual({ quality: 'low' })
  })

  it('deletes the entry when only non-sticky or empty params are written', () => {
    writePersistedPaintingParams('openai', 'gpt-image-1', { quality: 'low' })
    expect(readPersistedPaintingParams('openai', 'gpt-image-1')).toEqual({ quality: 'low' })

    writePersistedPaintingParams('openai', 'gpt-image-1', { seed: 123 })
    expect(readPersistedPaintingParams('openai', 'gpt-image-1')).toBeUndefined()
    expect(cacheService.getPersist(PAINTING_MODEL_PARAMS_CACHE_KEY)).toEqual({})
  })

  it('bounds cache size to the most recently updated models', () => {
    let now = 1000
    vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 10
      return now
    })

    for (let i = 0; i < MAX_PERSISTED_PAINTING_MODELS + 5; i += 1) {
      writePersistedPaintingParams('openai', `model-${i}`, { quality: 'low' })
    }

    const store = cacheService.getPersist(PAINTING_MODEL_PARAMS_CACHE_KEY)
    expect(Object.keys(store)).toHaveLength(MAX_PERSISTED_PAINTING_MODELS)
    expect(readPersistedPaintingParams('openai', 'model-0')).toBeUndefined()
    expect(readPersistedPaintingParams('openai', 'model-4')).toBeUndefined()
    expect(readPersistedPaintingParams('openai', 'model-5')).toEqual({ quality: 'low' })
    expect(readPersistedPaintingParams('openai', `model-${MAX_PERSISTED_PAINTING_MODELS + 4}`)).toEqual({
      quality: 'low'
    })
  })

  it('returns undefined safely when persisted entries are corrupted', () => {
    cacheService.setPersist(PAINTING_MODEL_PARAMS_CACHE_KEY, {
      'openai::bad-entry': null as never,
      'openai::bad-params': { params: 'not-an-object', updatedAt: 1 } as never,
      'openai::array-params': { params: ['low'], updatedAt: 1 } as never
    })

    expect(readPersistedPaintingParams('openai', 'bad-entry')).toBeUndefined()
    expect(readPersistedPaintingParams('openai', 'bad-params')).toBeUndefined()
    expect(readPersistedPaintingParams('openai', 'array-params')).toBeUndefined()
  })
})
