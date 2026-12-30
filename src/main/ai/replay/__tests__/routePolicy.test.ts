import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

import { decideContinuationRoute, needsPlainToolReasoning, ToolContinuationRouteError } from '../routePolicy'
import { type ActiveToolStep, maxReplayBinding, readReplayBinding } from '../types'

describe('replay types', () => {
  it('follows the monotonic lattice none < plain-reasoning < opaque-state', () => {
    expect(maxReplayBinding('none', 'none')).toBe('none')
    expect(maxReplayBinding('none', 'plain-reasoning')).toBe('plain-reasoning')
    expect(maxReplayBinding('plain-reasoning', 'none')).toBe('plain-reasoning')
    expect(maxReplayBinding('plain-reasoning', 'opaque-state')).toBe('opaque-state')
    expect(maxReplayBinding('opaque-state', 'plain-reasoning')).toBe('opaque-state')
  })

  it('reads current replayBinding and backward-compatible legacy fields', () => {
    expect(readReplayBinding(undefined)).toBe('none')
    expect(readReplayBinding({ replayBinding: 'opaque-state' })).toBe('none')
    expect(readReplayBinding({ replayRouteId: 'r1', replayBinding: 'none' })).toBe('none')
    expect(readReplayBinding({ replayRouteId: 'r1', replayBinding: 'plain-reasoning' })).toBe('plain-reasoning')
    expect(readReplayBinding({ replayRouteId: 'r1', replayBinding: 'opaque-state' })).toBe('opaque-state')

    expect(readReplayBinding({ replayRouteId: 'r1', replayRequiresRoute: false })).toBe('none')
    expect(readReplayBinding({ replayRouteId: 'r1', replayRequiresRoute: true, replayPlainReasoning: true })).toBe(
      'plain-reasoning'
    )
    expect(readReplayBinding({ replayRouteId: 'r1', replayRequiresRoute: true })).toBe('opaque-state')
    expect(readReplayBinding({ replayRouteId: 'r1' })).toBe('opaque-state')
  })
})

describe('decideContinuationRoute', () => {
  it('switches away from plain-reasoning when target does not require plain reasoning, and pins otherwise', () => {
    const steps: ActiveToolStep<string>[] = [
      { routeId: 'ds-route', binding: 'plain-reasoning', toolCallIds: ['call_1'], target: 'deepseek' }
    ]
    const completed = new Set(['call_1'])

    expect(
      decideContinuationRoute({ steps, completedToolCallIds: completed, targetRequiresPlainReasoning: false })
    ).toEqual({ kind: 'use-target' })
    expect(
      decideContinuationRoute({ steps, completedToolCallIds: completed, targetRequiresPlainReasoning: true })
    ).toEqual({ kind: 'pin-origin', routeId: 'ds-route', target: 'deepseek' })
  })

  it('ignores earlier plain-reasoning steps when continuing a later opaque step on a non-plain target', () => {
    const steps: ActiveToolStep<string>[] = [
      { routeId: 'ds-route', binding: 'plain-reasoning', toolCallIds: ['call_1'], target: 'deepseek' },
      { routeId: 'anth-route', binding: 'opaque-state', toolCallIds: ['call_2'], target: 'anthropic' }
    ]
    const completed = new Set(['call_1', 'call_2'])

    expect(
      decideContinuationRoute({ steps, completedToolCallIds: completed, targetRequiresPlainReasoning: false })
    ).toEqual({ kind: 'pin-origin', routeId: 'anth-route', target: 'anthropic' })
    expect(() =>
      decideContinuationRoute({ steps, completedToolCallIds: completed, targetRequiresPlainReasoning: true })
    ).toThrow(ToolContinuationRouteError)
  })

  it('throws ToolContinuationRouteError when two active opaque steps require different routes', () => {
    const steps: ActiveToolStep<string>[] = [
      { routeId: 'route-a', binding: 'opaque-state', toolCallIds: ['call_1'], target: 'a' },
      { routeId: 'route-b', binding: 'opaque-state', toolCallIds: ['call_2'], target: 'b' }
    ]
    expect(() =>
      decideContinuationRoute({
        steps,
        completedToolCallIds: new Set(['call_1', 'call_2']),
        targetRequiresPlainReasoning: false
      })
    ).toThrow(ToolContinuationRouteError)
  })
})

describe('needsPlainToolReasoning', () => {
  const customAlias: Model = {
    id: 'cloned-ds::custom-model',
    providerId: 'cloned-ds',
    apiModelId: 'custom-model',
    name: 'Custom Model',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }

  it('recognizes cloned DeepSeek providers on Chat Completions and Responses but not Anthropic Messages', () => {
    const clonedDeepSeek = { id: 'cloned-ds', presetProviderId: 'deepseek' }
    expect(needsPlainToolReasoning(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, customAlias, clonedDeepSeek)).toBe(true)
    expect(needsPlainToolReasoning(ENDPOINT_TYPE.OPENAI_RESPONSES, customAlias, clonedDeepSeek)).toBe(true)
    expect(needsPlainToolReasoning(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, customAlias, clonedDeepSeek)).toBe(false)
  })
})
