import { describe, expectTypeOf, it } from 'vitest'

import type { DataApiDataChangeEffect, GetMethodApiPaths, ScalarGetPaths } from '../types'

describe('endpoint classification', () => {
  it('classifies wrapper-object and single-entity responses as scalar', () => {
    // Wrapper objects not extending a pagination type degrade to scalar —
    // coarser but correct (no kind = whole-value refetch).
    expectTypeOf<'/files/entries/stats'>().toExtend<ScalarGetPaths>()
    expectTypeOf<'/agent-sessions/:sessionId'>().toExtend<ScalarGetPaths>()
    expectTypeOf<'/search/entities'>().toExtend<ScalarGetPaths>()
    expectTypeOf<'/agents/:agentId/stats'>().toExtend<ScalarGetPaths>()
    expectTypeOf<'/agent-tasks/:taskId'>().toExtend<ScalarGetPaths>()
  })

  it('rejects paths without a GET read model as notification targets', () => {
    // POST-only — nothing readable to converge on.
    // @ts-expect-error '/agent-sessions/:sessionId/restore' declares no GET method
    expectTypeOf<'/agent-sessions/:sessionId/restore'>().toExtend<GetMethodApiPaths>()
  })
})

describe('DataApiDataChangeEffect invariants', () => {
  it('accepts every legal shape', () => {
    const legal: DataApiDataChangeEffect[] = [
      { endpoint: '/files/entries/stats' },
      { endpoint: '/agent-sessions/:sessionId', routeParams: { sessionId: 's1' }, entityIds: ['s1'] },
      { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['s1'] },
      { endpoint: '/agent-sessions', kind: 'membership' },
      { endpoint: '/agent-sessions', kind: 'membership', dimension: 'search', entityIds: ['s1'] },
      { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt' }
    ]
    expectTypeOf(legal).toExtend<DataApiDataChangeEffect[]>()
  })

  it('keeps effect fields read-only for consumers', () => {
    const effect: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['s1'] }

    // @ts-expect-error endpoint is read-only — effects are shared across listeners
    effect.endpoint = '/tags'

    // @ts-expect-error entityIds is a readonly array — no in-place mutation
    effect.entityIds?.push('s2')

    const scopedEffect: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions/:sessionId',
      routeParams: { sessionId: 's1' },
      entityIds: ['s1']
    }
    // @ts-expect-error concrete route scope is read-only for shared listeners
    scopedEffect.routeParams!.sessionId = 's2'

    expectTypeOf(effect).toExtend<DataApiDataChangeEffect>()
  })

  it('keeps the four illegal states unrepresentable', () => {
    // @ts-expect-error collection endpoint requires a kind
    const collectionWithoutKind: DataApiDataChangeEffect = { endpoint: '/agent-sessions' }

    // @ts-expect-error scalar endpoint must not carry a kind
    const scalarWithKind: DataApiDataChangeEffect = { endpoint: '/files/entries/stats', kind: 'projection' }

    // @ts-expect-error order requires a dimension (an ordering profile)
    const orderWithoutDimension: DataApiDataChangeEffect = { endpoint: '/agent-sessions', kind: 'order' }

    // @ts-expect-error projection must not carry a dimension
    const projectionWithDimension: DataApiDataChangeEffect = {
      endpoint: '/agent-sessions',
      kind: 'projection',
      dimension: 'search'
    }

    // @ts-expect-error endpoint is a schema TEMPLATE path, never a concrete one
    const concreteEndpoint: DataApiDataChangeEffect = { endpoint: '/agent-sessions/abc123' }

    expectTypeOf([
      collectionWithoutKind,
      scalarWithKind,
      orderWithoutDimension,
      projectionWithDimension,
      concreteEndpoint
    ]).toExtend<DataApiDataChangeEffect[]>()
  })
})
