import { describe, expect, it } from 'vitest'

import {
  createUniqueModelId,
  DEFAULT_MAX_TOKENS,
  deriveThinkingOptions,
  getRawModelId,
  isReasoningModel,
  isSystemProviderId,
  isUniqueModelId,
  MatchPatternMap,
  matchesPreset,
  parseUniqueModelId,
  resolveBudgetTokens,
  RuntimeModelSchema,
  RuntimeProviderSchema,
  SystemProviderIds,
  SystemProviderIdSchema
} from '../types'

describe('@cherrystudio/model-runtime/types', () => {
  it('validates RuntimeModelSchema, RuntimeProviderSchema, and SystemProviderIds SSOT', () => {
    expect(DEFAULT_MAX_TOKENS).toBe(8192)
    expect(SystemProviderIdSchema.options.length).toBeGreaterThanOrEqual(60)
    expect(isSystemProviderId('openai')).toBe(true)
    expect(isSystemProviderId('cherryin')).toBe(true)
    expect(isSystemProviderId('non-existent-provider')).toBe(false)
    expect(SystemProviderIds.openai).toBe('openai')

    const model = RuntimeModelSchema.parse({
      id: createUniqueModelId('openai', 'gpt-5'),
      providerId: 'openai',
      apiModelId: 'gpt-5',
      capabilities: ['reasoning'],
      inputModalities: ['text'],
      outputModalities: ['text'],
      supportsStreaming: true
    })
    expect(isUniqueModelId(model.id)).toBe(true)
    expect(parseUniqueModelId(model.id)).toEqual({ providerId: 'openai', modelId: 'gpt-5' })
    expect(getRawModelId(model)).toBe('gpt-5')
    expect(isReasoningModel(model)).toBe(true)

    const provider = RuntimeProviderSchema.parse({
      id: 'openai',
      presetProviderId: 'openai',
      authType: 'api-key',
      reportsActualCost: false,
      settings: {}
    })
    expect(matchesPreset(provider, 'openai')).toBe(true)
  })

  it('computes reasoning budget options and tokens cleanly', () => {
    const model = RuntimeModelSchema.parse({
      id: 'anthropic::claude-sonnet-4-6',
      providerId: 'anthropic',
      capabilities: ['reasoning'],
      supportsStreaming: true,
      reasoning: {
        supportedEfforts: ['none', 'low', 'medium', 'high'],
        selectableEfforts: ['none', 'low', 'medium', 'high'],
        defaultEffort: 'medium',
        thinkingTokenLimits: { min: 1024, max: 16384 }
      }
    })
    expect(deriveThinkingOptions(model)).toEqual(['default', 'none', 'low', 'medium', 'high'])
    expect(resolveBudgetTokens('low', model.reasoning)).toBeGreaterThanOrEqual(1024)
    expect(resolveBudgetTokens('high', model.reasoning)).toBeLessThanOrEqual(16384)
  })

  it('matches blacklist host patterns via MatchPatternMap', () => {
    const map = new MatchPatternMap<string>()
    map.set('<all_urls>', 'global')
    map.set('*://example.com/docs/*', 'blocked-docs')
    expect(map.get('https://other.example/any')).toEqual(['global'])
    expect(map.get('https://example.com/docs/intro')).toEqual(['global', 'blocked-docs'])
  })
})
