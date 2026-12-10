import { describe, expect, it } from 'vitest'

import {
  DEFAULT_CONTEXT_SETTINGS,
  type EffectiveContextSettings,
  MAX_COMPRESS_THRESHOLD_PERCENT,
  MIN_COMPRESS_THRESHOLD_PERCENT
} from '@shared/data/types/contextSettings'

import { resolveEffectiveContextSettings } from '../contextSettings'

const globals: EffectiveContextSettings = {
  ...DEFAULT_CONTEXT_SETTINGS,
  compress: { ...DEFAULT_CONTEXT_SETTINGS.compress }
}

describe('resolveEffectiveContextSettings', () => {
  it('inherits all globals when override is omitted or null', () => {
    expect(resolveEffectiveContextSettings(globals)).toEqual(globals)
    expect(resolveEffectiveContextSettings(globals, null)).toEqual(globals)
    expect(resolveEffectiveContextSettings(globals, {})).toEqual(globals)
  })

  it('merges top-level fields by override precedence while preserving unspecified globals', () => {
    const out = resolveEffectiveContextSettings(
      { ...globals, enabled: true, truncateThreshold: 40_000, maxMessages: 12 },
      { enabled: false, truncateThreshold: 20_000 }
    )
    expect(out).toEqual({
      enabled: false,
      truncateThreshold: 20_000,
      maxMessages: 12,
      compress: globals.compress
    })
  })

  it('treats maxMessages as three-state: absent inherits, number overrides, explicit null clears limit', () => {
    const limitedGlobals: EffectiveContextSettings = { ...globals, maxMessages: 8 }
    expect(resolveEffectiveContextSettings(limitedGlobals).maxMessages).toBe(8)
    expect(resolveEffectiveContextSettings(limitedGlobals, null).maxMessages).toBe(8)
    expect(resolveEffectiveContextSettings(limitedGlobals, {}).maxMessages).toBe(8)
    expect(resolveEffectiveContextSettings(limitedGlobals, { enabled: true }).maxMessages).toBe(8)
    expect(resolveEffectiveContextSettings(limitedGlobals, { maxMessages: 3 }).maxMessages).toBe(3)
    expect(resolveEffectiveContextSettings(limitedGlobals, { maxMessages: null }).maxMessages).toBeNull()
  })

  it('merges partial compress overrides without dropping sibling compress fields', () => {
    const customGlobals: EffectiveContextSettings = {
      ...globals,
      compress: { enabled: true, modelId: 'openai::gpt-4o-mini', thresholdPercent: 75 }
    }
    expect(resolveEffectiveContextSettings(customGlobals, { compress: { enabled: false } }).compress).toEqual({
      enabled: false,
      modelId: 'openai::gpt-4o-mini',
      thresholdPercent: 75
    })
    expect(
      resolveEffectiveContextSettings(customGlobals, { compress: { modelId: 'anthropic::claude-haiku' } }).compress
    ).toEqual({
      enabled: true,
      modelId: 'anthropic::claude-haiku',
      thresholdPercent: 75
    })
    // modelId: null falls back to global modelId per ?? semantics
    expect(resolveEffectiveContextSettings(customGlobals, { compress: { modelId: null } }).compress.modelId).toBe(
      'openai::gpt-4o-mini'
    )
  })

  it('clamps compress.thresholdPercent from override into [MIN, MAX] and falls back for non-finite values', () => {
    expect(
      resolveEffectiveContextSettings(globals, { compress: { thresholdPercent: 0 } }).compress.thresholdPercent
    ).toBe(MIN_COMPRESS_THRESHOLD_PERCENT)
    expect(
      resolveEffectiveContextSettings(globals, { compress: { thresholdPercent: 150 } }).compress.thresholdPercent
    ).toBe(MAX_COMPRESS_THRESHOLD_PERCENT)
    expect(
      resolveEffectiveContextSettings(globals, { compress: { thresholdPercent: 64.9 } }).compress.thresholdPercent
    ).toBe(64)
    expect(
      resolveEffectiveContextSettings(globals, { compress: { thresholdPercent: Number.NaN } }).compress.thresholdPercent
    ).toBe(DEFAULT_CONTEXT_SETTINGS.compress.thresholdPercent)
    expect(
      resolveEffectiveContextSettings(globals, { compress: { thresholdPercent: null as unknown as number } }).compress
        .thresholdPercent
    ).toBe(DEFAULT_CONTEXT_SETTINGS.compress.thresholdPercent)
  })
})
