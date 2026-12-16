import { describe, expect, it } from 'vitest'

import { patchReasoningOverrides, ReasoningOverridesSchema, ReasoningOverridesPatchSchema } from '../reasoningOverrides'

const chatValue = (value: unknown) => ({ endpoints: { 'openai-chat-completions': value } })
const switchShape = { type: 'chat-template', flag: 'thinking' }
const valid: unknown[] = [
  {},
  { model: { levels: ['low', 'high'], auto: { mode: 'disabled' } } },
  chatValue({ shape: { type: 'flat-effort' }, auto: { mode: 'effort', effort: 'high' } }),
  chatValue({ shape: switchShape, levels: [], effortMap: {}, auto: { mode: 'profile' } }),
  {
    endpoints: {
      'anthropic-messages': { levels: ['low', 'high'], budget: { min: 1024, max: 8192, byLevel: { high: 4096 } } }
    }
  }
]
valid.push(
  {
    endpoints: {
      'anthropic-messages': { shape: { type: 'adaptive' }, levels: ['low', 'high'], auto: { mode: 'profile' } }
    }
  },
  { endpoints: { 'anthropic-messages': { shape: { type: 'budget' }, budget: { min: 1024, max: 8192 } } } },
  { endpoints: { 'google-generate-content': { shape: { type: 'level' }, levels: ['low', 'high'] } } },
  { endpoints: { 'google-generate-content': { shape: { type: 'budget' }, auto: { mode: 'profile' } } } }
)
const invalid: unknown[] = [
  { model: { shape: { type: 'flat-effort' } } },
  { endpoints: { 'openai-responses': { shape: { type: 'nested-effort' } } } },
  { endpoints: { 'openai-image-generation': {} } },
  chatValue({ shape: switchShape, budget: { min: 1, max: 2 } }),
  chatValue({ shape: switchShape, levels: ['high'] }),
  chatValue({ shape: switchShape, effortMap: { max: 'high' } }),
  chatValue({ shape: switchShape, auto: { mode: 'effort', effort: 'high' } }),
  chatValue({ shape: { type: 'flat-effort' }, budget: { min: 1, max: 2 } }),
  chatValue({ shape: { type: 'flat-effort', flag: 'thinking' } }),
  chatValue({ shape: { type: 'chat-template' } }),
  chatValue({ shape: { type: 'chat-template', flag: 'unknown' } }),
  { model: { auto: { mode: 'disabled', effort: 'high' } } },
  { model: { auto: { mode: 'profile', effort: 'high' } } },
  { model: { auto: { mode: 'effort' } } },
  { model: { effortMap: { low: 'none' } } },
  { model: { effortMap: { none: 'high' } } },
  { model: { levels: ['auto'] } },
  { model: { levels: ['high', 'high'] } },
  { model: { auto: { mode: 'disabled', extra: true } } },
  { model: { budget: { min: -1, max: 8192 } } },
  { model: { budget: { min: 1.5, max: 8192 } } },
  { model: { budget: { min: 1, max: Number.MAX_SAFE_INTEGER + 1 } } },
  { model: { budget: { min: 8192, max: 1024 } } },
  { model: { budget: { min: 1, max: 2, default: 3 } } },
  { model: { budget: { min: 1, max: 2, byLevel: { high: 3 } } } },
  { model: { budget: { min: 1, max: Infinity } } },
  { model: { budget: { min: 1, max: NaN } } },
  { model: null },
  { model: { auto: null } },
  { model: { effortMap: { low: null } } },
  { model: { unknown: true } },
  { unknown: true }
]
invalid.push(
  { endpoints: { 'anthropic-messages': { shape: { type: 'level' } } } },
  { endpoints: { 'google-generate-content': { shape: { type: 'adaptive' } } } },
  { endpoints: { 'anthropic-messages': { shape: { type: 'adaptive' }, budget: { min: 1, max: 2 } } } },
  { endpoints: { 'google-generate-content': { shape: { type: 'level' }, budget: { min: 1, max: 2 } } } },
  { endpoints: { 'anthropic-messages': { shape: { type: 'budget' }, auto: { mode: 'effort', effort: 'high' } } } },
  chatValue({ shape: { type: 'budget' } }),
  { endpoints: { 'anthropic-messages': { shape: { type: 'adaptive-always' } } } },
  { endpoints: { 'google-generate-content': { shape: { type: 'budget', flag: 'thinking' } } } }
)

describe('reasoning overrides contract', () => {
  it.each(valid.map((value, index) => [index, value] as const))('accepts supported intent %i', (_, value) => {
    expect(ReasoningOverridesSchema.safeParse(value).success).toBe(true)
  })
  it.each(invalid.map((value, index) => [index, value] as const))('rejects unsafe intent %i', (_, value) => {
    expect(ReasoningOverridesSchema.safeParse(value).success).toBe(false)
  })
  it('preserves independent scope edits and resets only supplied fields', () => {
    const stored = ReasoningOverridesSchema.parse({
      model: { levels: ['low', 'high'] },
      endpoints: {
        'anthropic-messages': { shape: { type: 'budget' }, budget: { min: 1024, max: 8192 } }
      }
    })
    const patch = ReasoningOverridesPatchSchema.parse({
      endpoints: {
        'anthropic-messages': { shape: { type: 'adaptive' }, budget: null }
      }
    })
    const changed = patchReasoningOverrides(stored, patch)
    expect(changed).toEqual({
      model: { levels: ['low', 'high'] },
      endpoints: {
        'anthropic-messages': { shape: { type: 'adaptive' } }
      }
    })
    expect(patchReasoningOverrides(changed, { endpoints: null })).toEqual({ model: { levels: ['low', 'high'] } })
    expect(patchReasoningOverrides(changed, null)).toBeNull()
  })
  it('rejects incomplete atomics, invalid shape switches and mapping chains', () => {
    expect(ReasoningOverridesPatchSchema.safeParse({ model: { auto: { effort: 'high' } } }).success).toBe(false)
    expect(
      ReasoningOverridesPatchSchema.safeParse({
        endpoints: {
          'anthropic-messages': { shape: { type: 'adaptive' }, budget: { min: 1024, max: 8192 } }
        }
      }).success
    ).toBe(false)
    expect(ReasoningOverridesSchema.safeParse({ model: { effortMap: { max: 'high', high: 'low' } } }).success).toBe(
      false
    )
  })
})
