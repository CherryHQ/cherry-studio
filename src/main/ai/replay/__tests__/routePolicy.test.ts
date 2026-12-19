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
  expect(new Set(['', 'tenant=A', 'tenant=B'].map((query) => route(base, query))).size).toBe(3)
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

it('uses the deployment version on Foundry projects without dropping the tenant', () => {
  const baseURL = 'https://resource.services.ai.azure.com/api/projects/demo/openai'
  const route = (apiVersion: string, baseQuery?: string) =>
    getReplayRouteId('connection', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, {
      providerId: 'azure',
      modelId: 'gpt-4o',
      providerSettings: { baseURL, apiVersion, useDeploymentBasedUrls: true },
      baseQuery
    })
  const first = '2024-10-21'
  const second = '2025-01-01'
  const stale = 'api-version=old'
  expect.soft(route(first, stale)).not.toBe(route(second, stale))
  for (const version of [first, second]) expect.soft(route(version, stale)).toBe(route(version))
  const tenant = route(first, stale + '&tenant=A')
  expect.soft(tenant).not.toBe(route(first, stale + '&tenant=B'))
  expect.soft(tenant).toBe(route(first, 'api-version=old2&tenant=A'))
  expect.soft(tenant).toBe(route(first, 'api-version=old&api-version=ignored&tenant=A'))
})

it.each(['https://resource.services.ai.azure.com/api/projects/demo', 'https://resource.openai.azure.com/openai/V1/'])(
  'ignores unsent Azure Responses settings at %s',
  (baseURL) => {
    const route = (apiVersion: string, baseQuery?: string) =>
      getReplayRouteId('connection', ENDPOINT_TYPE.OPENAI_RESPONSES, {
        providerId: 'azure-responses',
        modelId: 'gpt-4o',
        providerSettings: { baseURL, apiVersion },
        baseQuery
      })
    expect.soft(route('a')).toBe(route('b'))
    expect.soft(route('a', 'api-version=1')).not.toBe(route('a', 'api-version=2'))
  }
)

describe('replay query identity', () => {
  const base = 'https://relay.test/v1'
  const route = (baseQuery?: string, baseURL = base) =>
    getReplayRouteId('connection', ENDPOINT_TYPE.OPENAI_RESPONSES, {
      providerId: 'openai',
      modelId: 'gpt-5',
      providerSettings: { baseURL },
      baseQuery
    })

  it('keeps persisted IDs for unqueried and single-version routes', () => {
    expect(route()).toBe('2771853ac8e9e10ef041a22ed108a110119979a5a1f9b7a4f55bbc18d2284ec3')
    expect(route('api-version=1')).toBe('c24a286d809c3be783ba022a2be4b1e3aef5e589ec19495755b33b5d01487ee8')
  })

  it('sorts distinct keys but preserves repeated values and their order', () => {
    expect(route('a=1&b=2')).toBe(route('b=2&a=1'))
    expect.soft(route('tag=1&tag=2')).not.toBe(route('tag=2&tag=1'))
    expect.soft(route('api-version=1&api-version=2')).not.toBe(route('api-version=1'))
    expect.soft(route('a=1%26b%3D2')).not.toBe(route('a=1&b=2'))
  })

  it('counts an embedded query just once and prefers it over the fallback', () => {
    const embedded = base + '?tenant=A'
    expect(route('tenant=A', embedded)).toBe(route('tenant=A'))
    expect(route('tenant=B', embedded)).toBe(route('tenant=A'))
    expect(route(undefined, embedded)).not.toBe(route())
  })
})
