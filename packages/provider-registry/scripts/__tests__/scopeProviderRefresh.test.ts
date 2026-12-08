import { describe, expect, it } from 'vitest'

import { scopeProviderRefresh } from '../scopeProviderRefresh'

describe('scoped provider refresh', () => {
  it('updates only the selected provider without importing unrelated model or offer drift', () => {
    const current = {
      models: [
        { id: 'model', name: 'Original' },
        { id: 'new', name: 'Selected provider model' }
      ],
      overrides: [
        { providerId: 'other', modelId: 'model', price: 1 },
        { providerId: 'cysuo', modelId: 'old', price: 2 }
      ]
    }
    const result = scopeProviderRefresh(
      current,
      {
        overrides: [
          { providerId: 'other', modelId: 'model', price: 99 },
          { providerId: 'cysuo', modelId: 'new', price: 3 }
        ]
      },
      ['cysuo'],
      ['other', 'cysuo']
    )

    expect(result).toEqual({
      models: current.models,
      overrides: [
        { providerId: 'other', modelId: 'model', price: 1 },
        { providerId: 'cysuo', modelId: 'new', price: 3 }
      ]
    })
    expect(current.overrides[1].modelId).toBe('old')
  })

  it('rejects unknown providers', () => {
    expect(() =>
      scopeProviderRefresh({ models: [], overrides: [] }, { overrides: [] }, ['unknown'], ['cysuo'])
    ).toThrow('unknown provider: unknown')
  })

  it('rejects offers without a canonical model in the committed catalog', () => {
    expect(() =>
      scopeProviderRefresh(
        { models: [{ id: 'known' }], overrides: [] },
        { overrides: [{ providerId: 'cysuo', modelId: 'new' }] },
        ['cysuo'],
        ['cysuo']
      )
    ).toThrow('unknown canonical model new')
  })

  it('keeps a declared OpenRouter standalone offer during a scoped provider refresh', () => {
    const result = scopeProviderRefresh(
      { models: [{ id: 'known' }], overrides: [] },
      { overrides: [{ providerId: 'openrouter', modelId: 'gpt-5-4-image-2' }] },
      ['openrouter'],
      ['openrouter'],
      { openrouter: ['gpt-5-4-image-2'] }
    )

    expect(result.overrides).toEqual([{ providerId: 'openrouter', modelId: 'gpt-5-4-image-2' }])
    expect(() =>
      scopeProviderRefresh(
        { models: [{ id: 'known' }], overrides: [] },
        { overrides: [{ providerId: 'openrouter', modelId: 'undeclared-model' }] },
        ['openrouter'],
        ['openrouter'],
        { openrouter: ['gpt-5-4-image-2'] }
      )
    ).toThrow('unknown canonical model undeclared-model')
  })
})
