import { describe, expect, it } from 'vitest'

import {
  buildTaskToolSignals,
  describeTaskConsumptionRisk,
  resolveTaskTokenBudget,
  shouldRequireTaskConfirm,
  shouldTripTokenBudget
} from '../taskTokenControl'

function signals(overrides = {}) {
  return buildTaskToolSignals({ maxToolCalls: 1, ...overrides })
}

describe('taskTokenControl', () => {
  it('reports no risk for a plain single-step message', () => {
    const risk = describeTaskConsumptionRisk(signals())
    expect(risk).toEqual({ level: 'none', reasons: [] })
    expect(shouldRequireTaskConfirm(signals(), { confirmEnabled: true, autoMultiStepEnabled: true })).toBe(false)
  })

  it('requires confirm by default for web / MCP / delegation', () => {
    const opts = { confirmEnabled: true, autoMultiStepEnabled: true }
    expect(shouldRequireTaskConfirm(signals({ webSearchRoute: 'client' }), opts)).toBe(true)
    expect(shouldRequireTaskConfirm(signals({ mcpToolCount: 2 }), opts)).toBe(true)
    expect(shouldRequireTaskConfirm(signals({ hasDelegation: true }), opts)).toBe(true)
  })

  it('respects global and per-assistant opt-outs, master switch forces confirm', () => {
    const risky = signals({ webSearchRoute: 'client', maxToolCalls: 10 })
    expect(shouldRequireTaskConfirm(risky, { confirmEnabled: false, autoMultiStepEnabled: true })).toBe(false)
    expect(
      shouldRequireTaskConfirm(risky, {
        confirmEnabled: true,
        autoMultiStepEnabled: true,
        assistantConfirmEnabled: false
      })
    ).toBe(false)
    // Master switch off forces confirm for any tool task, even low-risk multi-step.
    const lowRisk = signals({ hasKnowledgeBase: true, maxToolCalls: 5 })
    expect(shouldRequireTaskConfirm(lowRisk, { confirmEnabled: true, autoMultiStepEnabled: true })).toBe(false)
    expect(shouldRequireTaskConfirm(lowRisk, { confirmEnabled: true, autoMultiStepEnabled: false })).toBe(true)
  })

  it('lets the master switch win over opt-outs for non-web tools', () => {
    // No web signals at all: a single MCP tool on a multi-step task.
    const nonWeb = signals({ mcpToolCount: 1, maxToolCalls: 3 })
    expect(describeTaskConsumptionRisk(nonWeb).level).toBe('high')
    // Either opt-out suppresses confirm while the switch is on...
    expect(shouldRequireTaskConfirm(nonWeb, { confirmEnabled: false, autoMultiStepEnabled: true })).toBe(false)
    expect(
      shouldRequireTaskConfirm(nonWeb, {
        confirmEnabled: true,
        autoMultiStepEnabled: true,
        assistantConfirmEnabled: false
      })
    ).toBe(false)
    // ...but the master switch forces confirm regardless of opt-outs.
    expect(shouldRequireTaskConfirm(nonWeb, { confirmEnabled: false, autoMultiStepEnabled: false })).toBe(true)
    expect(
      shouldRequireTaskConfirm(nonWeb, {
        confirmEnabled: true,
        autoMultiStepEnabled: false,
        assistantConfirmEnabled: false
      })
    ).toBe(true)
  })

  it('treats linked MCP resource servers as MCP operations even without function tools', () => {
    const opts = { confirmEnabled: true, autoMultiStepEnabled: true }
    const resourceOnly = signals({ mcpResourceServerCount: 1 })
    expect(describeTaskConsumptionRisk(resourceOnly)).toEqual({ level: 'high', reasons: ['mcp_resources'] })
    expect(shouldRequireTaskConfirm(resourceOnly, opts)).toBe(true)

    // Mixed servers keep the tool-count reason; the resource reason is additive.
    const mixed = signals({ mcpToolCount: 2, mcpResourceServerCount: 1 })
    expect(describeTaskConsumptionRisk(mixed).reasons).toEqual(['mcp_tools:2', 'mcp_resources'])
  })

  it('names file tools as a low risk so the master switch can force confirm for file-only tasks', () => {
    const fileOnly = signals({ hasFileTools: true })
    expect(describeTaskConsumptionRisk(fileOnly)).toEqual({ level: 'low', reasons: ['file_tools'] })
    // Default-on confirm only fires for high-risk tasks...
    expect(shouldRequireTaskConfirm(fileOnly, { confirmEnabled: true, autoMultiStepEnabled: true })).toBe(false)
    // ...but the master switch promises every tool task asks first.
    expect(shouldRequireTaskConfirm(fileOnly, { confirmEnabled: true, autoMultiStepEnabled: false })).toBe(true)
    expect(shouldRequireTaskConfirm(fileOnly, { confirmEnabled: false, autoMultiStepEnabled: false })).toBe(true)
  })

  it('treats image generation as high risk even for a single-step task', () => {
    const imageOnly = signals({ hasImageGeneration: true, maxToolCalls: 1 })
    expect(describeTaskConsumptionRisk(imageOnly)).toEqual({ level: 'high', reasons: ['image_generation'] })
    // Default-on confirm fires for the remote painting call...
    expect(shouldRequireTaskConfirm(imageOnly, { confirmEnabled: true, autoMultiStepEnabled: true })).toBe(true)
    // ...opt-outs suppress it while the master switch is on...
    expect(
      shouldRequireTaskConfirm(imageOnly, {
        confirmEnabled: true,
        autoMultiStepEnabled: true,
        assistantConfirmEnabled: false
      })
    ).toBe(false)
    // ...and the master switch (the reviewer's scenario: switch off,
    // maxToolCalls=1, painting on) forces it regardless.
    expect(
      shouldRequireTaskConfirm(imageOnly, {
        confirmEnabled: true,
        autoMultiStepEnabled: false,
        assistantConfirmEnabled: false
      })
    ).toBe(true)
  })

  it('resolves budget with assistant precedence and 0 = unlimited', () => {
    expect(resolveTaskTokenBudget({})).toBeUndefined()
    expect(resolveTaskTokenBudget({ globalBudget: 0 })).toBeUndefined()
    expect(resolveTaskTokenBudget({ globalBudget: 50_000 })).toBe(50_000)
    expect(resolveTaskTokenBudget({ assistantBudget: 80_000, globalBudget: 50_000 })).toBe(80_000)
    expect(resolveTaskTokenBudget({ assistantBudget: -5 })).toBeUndefined()
  })

  it('trips token budgets without NaN', () => {
    expect(shouldTripTokenBudget(100, 100)).toBe(true)
    expect(shouldTripTokenBudget(99, 100)).toBe(false)
    expect(shouldTripTokenBudget(999, undefined)).toBe(false)
    expect(shouldTripTokenBudget(Number.NaN, 100)).toBe(false)
  })
})
