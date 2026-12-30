import { describe, expect, it } from 'vitest'

import {
  clampOutputBudget,
  clampWireOutputBudget,
  MAX_OUTPUT_TOKENS_WIRE_VALUE,
  resolveOutputBudgetCeiling
} from '../outputBudget'

describe('outputBudget', () => {
  it('exposes the u32 wire maximum', () => {
    expect(MAX_OUTPUT_TOKENS_WIRE_VALUE).toBe(4294967295)
  })

  it('returns undefined for missing or invalid budgets so the provider default wins', () => {
    expect(clampOutputBudget(undefined, 393216)).toBeUndefined()
    expect(clampOutputBudget(0, 393216)).toBeUndefined()
    expect(clampOutputBudget(-1, 393216)).toBeUndefined()
    expect(clampOutputBudget(1.5, 393216)).toBeUndefined()
    expect(clampOutputBudget(NaN, 393216)).toBeUndefined()
    expect(clampOutputBudget('8192', 393216)).toBeUndefined()
  })

  it('clamps a huge budget to the model ceiling', () => {
    expect(clampOutputBudget(9999998385071, 393216)).toBe(393216)
  })

  it('clamps a huge budget to the u32 maximum when no model ceiling is known', () => {
    expect(clampOutputBudget(9999998385071, undefined)).toBe(MAX_OUTPUT_TOKENS_WIRE_VALUE)
    expect(clampOutputBudget(Number.MAX_SAFE_INTEGER, undefined)).toBe(MAX_OUTPUT_TOKENS_WIRE_VALUE)
  })

  it('leaves in-range budgets untouched', () => {
    expect(clampOutputBudget(4096, 393216)).toBe(4096)
    expect(clampOutputBudget(393216, 393216)).toBe(393216)
  })

  it('ignores an unusable model ceiling and falls back to the wire maximum', () => {
    expect(resolveOutputBudgetCeiling(undefined)).toBe(MAX_OUTPUT_TOKENS_WIRE_VALUE)
    expect(resolveOutputBudgetCeiling(0)).toBe(MAX_OUTPUT_TOKENS_WIRE_VALUE)
    expect(resolveOutputBudgetCeiling(Number.MAX_SAFE_INTEGER)).toBe(MAX_OUTPUT_TOKENS_WIRE_VALUE)
    expect(resolveOutputBudgetCeiling(393216)).toBe(393216)
  })

  it('clamps raw wire values without a model row', () => {
    expect(clampWireOutputBudget(9999998385071)).toBe(MAX_OUTPUT_TOKENS_WIRE_VALUE)
    expect(clampWireOutputBudget(4096)).toBe(4096)
    expect(clampWireOutputBudget(0)).toBeUndefined()
  })
})
