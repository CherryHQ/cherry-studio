import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { decideContinuationRoute, getReplayRouteId, ToolContinuationRouteError } from '../routePolicy'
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

it('uses the routed Gemini version instead of the gateway default for replay', () => {
  const google = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  const base = 'https://relay.test/team-b/v1beta'
  const route = (url: string, query?: string) =>
    getReplayRouteId('gateway', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, {
      providerId: 'aihubmix',
      modelId: 'gemini-2.5-flash',
      providerSettings: { endpointBaseURLs: { [google]: url } },
      baseQuery: 'api-version=default',
      endpointQueries: { [google]: query }
    })
  expect(route(base, 'api-version=google')).toBe(route(base + '?api-version=google'))
  expect(route(base, '')).not.toBe(route(base, 'api-version=google'))
})

it.each(['azure', 'azure-responses'] as const)('uses the outgoing %s version for replay', (providerId) => {
  const route = (baseURL: string, apiVersion?: string) =>
    getReplayRouteId('connection', ENDPOINT_TYPE.OPENAI_RESPONSES, {
      providerId,
      modelId: 'gpt-4o',
      providerSettings: { baseURL, apiVersion }
    })
  const base = 'https://example.openai.azure.com/openai'
  const stale = base + '?api-version=old'
  expect.soft(route(stale, 'preview')).toBe(route(base, 'preview'))
  expect.soft(route(stale)).toBe(route(base))
  expect.soft(route(stale)).not.toBe(route(stale, 'old'))
  const project = 'https://example.services.ai.azure.com/api/projects/demo'
  expect(route(project + '?api-version=old')).not.toBe(route(project + '?api-version=new'))
})
