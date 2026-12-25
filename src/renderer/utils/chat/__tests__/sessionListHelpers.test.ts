import { describe, expect, it } from 'vitest'

import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

import {
  buildSessionDropAnchor,
  buildSessionWorkdirGroupDropAnchor,
  canDropSessionItemInDisplayGroup,
  createSessionDisplayGroupResolver,
  createSessionWorkdirDisplayMaps,
  createSessionWorkdirLabelMap,
  deriveSessionListView,
  getPrimarySessionWorkdir,
  getSessionCustomGroupId,
  moveSessionWorkdirGroupAfterDrop,
  normalizeSessionDropPayload,
  normalizeSessionWorkdirPath,
  resolveAgentSessionStatusBucket,
  SESSION_NO_PROJECT_GROUP_ID,
  SESSION_PINNED_GROUP_ID,
  SESSION_STATUS_ACTIVE_GROUP_ID,
  SESSION_STATUS_DONE_GROUP_ID,
  SESSION_STATUS_NEEDS_YOU_GROUP_ID,
  type SessionListItem,
  sortSessionsForDisplayGroups
} from '../sessionListHelpers'
import { createResourceListGroupReorderPayload, createResourceListItemReorderPayload } from './resourceListFixtures'

const SESSION_GROUP_LABELS = {
  pinned: 'Pinned',
  time: {
    today: 'Today',
    yesterday: 'Yesterday',
    'this-week': 'This week',
    earlier: 'Earlier'
  },
  agent: {
    unknown: 'Unknown agent'
  },
  workdir: {
    none: 'No work directory'
  }
}

function localIso(year: number, month: number, day: number, hour = 12) {
  return new Date(year, month - 1, day, hour).toISOString()
}

function makeWorkspace(path: string, overrides: Partial<AgentWorkspaceEntity> = {}): AgentWorkspaceEntity {
  return {
    id: `ws-${path}`,
    name: path,
    path,
    type: 'user',
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function createSession(overrides: Partial<AgentSessionEntity & { pinned: boolean }> = {}) {
  return {
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Session one',
    description: '',
    workspaceId: 'ws-/Users/jd/project-a',
    workspace: makeWorkspace('/Users/jd/project-a'),
    orderKey: 'a',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    ...overrides,
    isNameManuallyEdited: overrides.isNameManuallyEdited ?? false
  } satisfies AgentSessionEntity & { pinned: boolean }
}

describe('SessionList helpers', () => {
  it('keeps the selected sort independent of time, agent and workspace grouping', () => {
    const sessions = [
      createSession({ id: 'old', orderKey: 'a0', lastActivityAt: '2026-01-01T01:00:00.000Z' }),
      createSession({ id: 'new', orderKey: 'a1', lastActivityAt: '2026-01-01T02:00:00.000Z' })
    ]
    for (const mode of ['time', 'agent', 'workdir'] as const) {
      const options = { mode, now: '2026-01-01T12:00:00.000Z' }
      expect(
        sortSessionsForDisplayGroups(sessions, { ...options, sort: { by: 'lastActivityAt', direction: 'desc' } }).map(
          (s) => s.id
        )
      ).toEqual(['new', 'old'])
      expect(sortSessionsForDisplayGroups(sessions, { ...options, sort: { by: 'orderKey' } }).map((s) => s.id)).toEqual(
        ['old', 'new']
      )
    }
  })

  it('builds normal ascending order anchors for session drops', () => {
    const payload = createResourceListItemReorderPayload({
      sourceGroupId: 'session:workdir:%2FUsers%2Fjd%2Fproject-a',
      targetGroupId: 'session:workdir:%2FUsers%2Fjd%2Fproject-a',
      sourceIndex: 1,
      targetIndex: 0
    })

    expect(buildSessionDropAnchor(payload)).toEqual({ before: 'b' })
    expect(buildSessionDropAnchor({ ...payload, position: 'after' })).toEqual({ after: 'b' })
    expect(
      buildSessionDropAnchor({ ...payload, overId: 'session:workdir:%2FUsers%2Fjd%2Fproject-a', overType: 'group' })
    ).toEqual({ position: 'last' })
  })

  it('builds workspace group order anchors from group drop direction', () => {
    const payload = createResourceListGroupReorderPayload({
      activeGroupId: 'session:workspace:ws-a',
      overGroupId: 'session:workspace:ws-b'
    })

    expect(buildSessionWorkdirGroupDropAnchor(payload, 'ws-b')).toEqual({ after: 'ws-b' })
    expect(buildSessionWorkdirGroupDropAnchor({ ...payload, sourceIndex: 2, targetIndex: 1 }, 'ws-b')).toEqual({
      before: 'ws-b'
    })
  })

  it('preserves same-group item drop positions from the insertion line', () => {
    const payload = createResourceListItemReorderPayload({
      sourceGroupId: 'session:workdir:%2FUsers%2Fjd%2Fproject-a',
      targetGroupId: 'session:workdir:%2FUsers%2Fjd%2Fproject-a'
    })

    expect(normalizeSessionDropPayload(payload)).toBe(payload)

    const crossGroupPayload = {
      ...payload,
      sourceGroupId: 'session:workdir:%2FUsers%2Fjd%2Fproject-a',
      targetGroupId: 'session:workdir:%2FUsers%2Fjd%2Fproject-b'
    }
    expect(normalizeSessionDropPayload(crossGroupPayload)).toBe(crossGroupPayload)
  })

  it('allows drag only inside the same display group, including the pinned group', () => {
    const cases = [
      ['same agent group', 'agent', 'session:agent:agent-a', 'session:agent:agent-a', true],
      ['different agent groups', 'agent', 'session:agent:agent-a', 'session:agent:agent-b', false],
      ['same workdir group', 'workdir', 'session:workspace:ws-a', 'session:workspace:ws-a', true],
      ['different workdir groups', 'workdir', 'session:workspace:ws-a', 'session:workspace:ws-b', false],
      ['pinned group', 'workdir', 'session:pinned', 'session:pinned', true],
      ['pinned to workdir group', 'workdir', 'session:pinned', 'session:workspace:ws-a', false],
      ['workdir group to pinned', 'workdir', 'session:workspace:ws-a', 'session:pinned', false],
      ['time mode', 'time', 'session:workspace:ws-a', 'session:workspace:ws-a', false]
    ] as const

    for (const [label, mode, sourceGroupId, targetGroupId, expected] of cases) {
      expect(canDropSessionItemInDisplayGroup({ mode, sourceGroupId, targetGroupId }), label).toBe(expected)
    }
  })

  it('keeps pinned sessions in their dedicated section in agent mode', () => {
    const groupSession = createSessionDisplayGroupResolver({
      agentById: new Map([['agent-1', { id: 'agent-1', name: 'Alpha agent' }]]),
      labels: SESSION_GROUP_LABELS,
      mode: 'agent'
    })

    expect(groupSession(createSession({ agentId: 'agent-1', pinned: true }))).toEqual({
      id: SESSION_PINNED_GROUP_ID,
      label: 'Pinned'
    })
  })

  it('groups sessions by agent and workdir', () => {
    const agentGroup = createSessionDisplayGroupResolver({
      agentById: new Map([['agent-1', { id: 'agent-1', name: 'Alpha agent' }]]),
      labels: SESSION_GROUP_LABELS,
      mode: 'agent'
    })
    expect(agentGroup(createSession({ agentId: 'agent-1' }))).toEqual({
      id: 'session:agent:agent-1',
      label: 'Alpha agent'
    })
    expect(agentGroup(createSession({ agentId: 'missing-agent' }))).toEqual({
      id: 'session:agent:unknown',
      label: 'Unknown agent'
    })

    const session = createSession({
      workspaceId: 'ws-project-a',
      workspace: makeWorkspace('/Users/jd/project-a/', { id: 'ws-project-a' })
    })
    const workdirGroup = createSessionDisplayGroupResolver({
      labels: SESSION_GROUP_LABELS,
      mode: 'workdir',
      workdirDisplay: createSessionWorkdirDisplayMaps(
        [session],
        [makeWorkspace('/Users/jd/project-a', { id: 'ws-project-a', name: 'Project A Workspace' })]
      )
    })
    expect(workdirGroup(session)).toEqual({
      id: 'session:workspace:ws-project-a',
      label: 'Project A Workspace'
    })
    expect(
      workdirGroup(
        createSession({
          workspaceId: 'system-ws',
          workspace: makeWorkspace('/Users/jd/Data/Agents/system/session', { id: 'system-ws', type: 'system' })
        })
      )
    ).toEqual({
      id: SESSION_NO_PROJECT_GROUP_ID,
      label: ''
    })
  })

  it('treats system workspaces as the dedicated no-project display group only in workdir mode', () => {
    const systemWorkspace = makeWorkspace('/Users/jd/Data/Agents/system/2026-05-25/120000-session', {
      id: 'system-ws',
      name: 'No work directory',
      type: 'system'
    })
    const session = createSession({
      id: 'system-session',
      workspaceId: systemWorkspace.id,
      workspace: systemWorkspace
    })
    const workdirDisplay = createSessionWorkdirDisplayMaps([session], [systemWorkspace])

    expect(getPrimarySessionWorkdir(session)).toBeNull()
    expect(createSessionWorkdirLabelMap([session], [systemWorkspace])).toEqual(new Map())
    const workdirGroup = createSessionDisplayGroupResolver({
      labels: SESSION_GROUP_LABELS,
      mode: 'workdir',
      workdirDisplay
    })
    expect(workdirGroup(session)).toEqual({
      id: SESSION_NO_PROJECT_GROUP_ID,
      label: ''
    })

    const agentGroup = createSessionDisplayGroupResolver({
      agentById: new Map([['agent-1', { id: 'agent-1', name: 'Alpha agent' }]]),
      labels: SESSION_GROUP_LABELS,
      mode: 'agent'
    })
    expect(agentGroup(session)).toEqual({
      id: 'session:agent:agent-1',
      label: 'Alpha agent'
    })
  })

  it('normalizes and labels workdir paths without merging duplicate basenames', () => {
    const sessions = [
      createSession({ workspace: makeWorkspace('/Users/jd/alpha/app') }),
      createSession({ workspace: makeWorkspace('/Users/jd/beta/app/') }),
      createSession({ workspace: makeWorkspace('/Users/jd/unique') })
    ]

    expect(normalizeSessionWorkdirPath('/Users/jd/app/')).toBe('/Users/jd/app')
    expect(getPrimarySessionWorkdir(createSession({ workspace: makeWorkspace('  /Users/jd/app/  ') }))).toBe(
      '/Users/jd/app'
    )
    expect(createSessionWorkdirLabelMap(sessions)).toEqual(
      new Map([
        ['session:workdir:%2FUsers%2Fjd%2Falpha%2Fapp', 'alpha/app'],
        ['session:workdir:%2FUsers%2Fjd%2Fbeta%2Fapp', 'beta/app'],
        ['session:workdir:%2FUsers%2Fjd%2Funique', 'unique']
      ])
    )
  })

  it('uses all workspace rows for workdir labels and ranks independent of session order', () => {
    const sessions = [
      createSession({
        id: 'session-a',
        workspaceId: 'ws-a',
        workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Embedded A', orderKey: 'z' })
      }),
      createSession({
        id: 'session-b',
        workspaceId: 'ws-b',
        workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'Embedded B', orderKey: 'z' })
      })
    ]
    const workspaces = [
      makeWorkspace('/Users/jd/project-empty', { id: 'ws-empty', name: 'Empty Workspace', orderKey: '0' }),
      makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'DB Beta', orderKey: 'a' }),
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'DB Alpha', orderKey: 'b' })
    ]

    expect(createSessionWorkdirLabelMap(sessions, workspaces)).toEqual(
      new Map([
        ['session:workspace:ws-empty', 'Empty Workspace'],
        ['session:workspace:ws-b', 'DB Beta'],
        ['session:workspace:ws-a', 'DB Alpha']
      ])
    )
    expect(
      sortSessionsForDisplayGroups(sessions, {
        mode: 'workdir',
        workdirDisplay: createSessionWorkdirDisplayMaps(sessions, workspaces)
      }).map((session) => session.id)
    ).toEqual(['session-b', 'session-a'])
  })

  it('keeps session-derived fallback workdirs after known workspace rows', () => {
    const sessions = [
      createSession({
        id: 'unknown',
        workspaceId: 'ws-unknown',
        workspace: makeWorkspace('/Users/jd/unknown', { id: 'ws-unknown', name: 'Embedded Unknown' }),
        orderKey: 'a'
      }),
      createSession({
        id: 'known',
        workspaceId: 'ws-known',
        workspace: makeWorkspace('/Users/jd/known', { id: 'ws-known', name: 'Embedded Known' }),
        orderKey: 'z'
      })
    ]
    const workspaces = [makeWorkspace('/Users/jd/known', { id: 'ws-known', name: 'Known Workspace' })]

    expect(createSessionWorkdirLabelMap(sessions, workspaces)).toEqual(
      new Map([
        ['session:workspace:ws-known', 'Known Workspace'],
        ['session:workdir:%2FUsers%2Fjd%2Funknown', 'unknown']
      ])
    )
    expect(
      sortSessionsForDisplayGroups(sessions, {
        mode: 'workdir',
        workdirDisplay: createSessionWorkdirDisplayMaps(sessions, workspaces)
      }).map((session) => session.id)
    ).toEqual(['known', 'unknown'])
  })

  it('moves workspace rows optimistically after group drops', () => {
    const workspaces = [
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
      makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
      makeWorkspace('/Users/jd/project-c', { id: 'ws-c' })
    ]

    expect(
      moveSessionWorkdirGroupAfterDrop(workspaces, 'ws-a', 'ws-c', {
        sourceIndex: 0,
        targetIndex: 2
      }).map((workspace) => workspace.id)
    ).toEqual(['ws-b', 'ws-c', 'ws-a'])
    expect(
      moveSessionWorkdirGroupAfterDrop(workspaces, 'ws-c', 'ws-a', {
        sourceIndex: 2,
        targetIndex: 0
      }).map((workspace) => workspace.id)
    ).toEqual(['ws-c', 'ws-a', 'ws-b'])
  })

  it('sorts display groups by mode-specific ranks', () => {
    const sessions = [
      createSession({ id: 'older', orderKey: 'b', lastActivityAt: localIso(2026, 5, 14, 9) }),
      createSession({ id: 'pinned', pinned: true, orderKey: 'z', lastActivityAt: localIso(2026, 5, 10, 9) }),
      createSession({ id: 'newer', orderKey: 'a', lastActivityAt: localIso(2026, 5, 15, 9) })
    ]

    expect(
      sortSessionsForDisplayGroups(sessions, {
        mode: 'time',
        now: new Date(2026, 4, 15, 12)
      }).map((session) => session.id)
    ).toEqual(['pinned', 'newer', 'older'])

    expect(
      sortSessionsForDisplayGroups(sessions, {
        agentRankById: new Map([['agent-1', 0]]),
        mode: 'agent'
      }).map((session) => session.id)
    ).toEqual(['pinned', 'newer', 'older'])

    expect(
      sortSessionsForDisplayGroups(sessions, {
        mode: 'workdir',
        workdirDisplay: createSessionWorkdirDisplayMaps(sessions, [makeWorkspace('/Users/jd/project-a')])
      }).map((session) => session.id)
    ).toEqual(['pinned', 'newer', 'older'])
  })

  it('sorts the pinned section before every agent group', () => {
    const sessions = [
      createSession({ id: 'regular-b', agentId: 'agent-b', orderKey: 'b' }),
      createSession({ id: 'regular-a', agentId: 'agent-a', orderKey: 'a' }),
      createSession({ id: 'pinned-b', agentId: 'agent-b', orderKey: 'd', pinned: true }),
      createSession({ id: 'pinned-a', agentId: 'agent-a', orderKey: 'c', pinned: true })
    ]

    expect(
      sortSessionsForDisplayGroups(sessions, {
        agentRankById: new Map([
          ['agent-a', 0],
          ['agent-b', 1]
        ]),
        mode: 'agent'
      }).map((session) => session.id)
    ).toEqual(['pinned-b', 'pinned-a', 'regular-a', 'regular-b'])
  })

  it('sorts fractional order keys by raw lexicographic order', () => {
    const sessions = [
      createSession({ id: 'first-created', orderKey: 'a0' }),
      createSession({ id: 'inserted-before-first', orderKey: 'Zz' }),
      createSession({ id: 'inserted-before-that', orderKey: 'Zy' })
    ]

    expect(
      sortSessionsForDisplayGroups(sessions, {
        mode: 'workdir',
        workdirDisplay: createSessionWorkdirDisplayMaps(sessions, [makeWorkspace('/Users/jd/project-a')])
      }).map((session) => session.id)
    ).toEqual(['inserted-before-that', 'inserted-before-first', 'first-created'])
  })
})

describe('deriveSessionListView', () => {
  const labels = {
    pinned: 'Pinned',
    time: { today: 'Today', yesterday: 'Yesterday', 'this-week': 'This week', earlier: 'Earlier' },
    agent: { unknown: 'Unknown' },
    workdir: { none: 'None' }
  }
  const options = {
    agentById: new Map([
      ['agent-a', { id: 'agent-a', name: 'Alpha' }],
      ['agent-b', { id: 'agent-b', name: 'Beta' }]
    ]),
    agentRankById: new Map([
      ['agent-b', 0],
      ['agent-a', 1]
    ]),
    labels,
    mode: 'agent' as const,
    now: new Date('2026-01-07T12:00:00Z'),
    visibleAgentId: undefined,
    workspaces: []
  }
  const items = [
    { id: 'a1', agentId: 'agent-a', orderKey: 'a0', lastActivityAt: '2026-01-07T10:00:00Z' },
    { id: 'b1', agentId: 'agent-b', orderKey: 'a1', lastActivityAt: '2026-01-07T09:00:00Z' }
  ] as SessionListItem[]

  it('combines source, live status and workspace filters before grouping, including pinned sessions', () => {
    const sessions = [
      createSession({ id: 'task', pinned: true, linkedSource: 'scheduled' }),
      createSession({ id: 'channel', linkedSource: 'channel' }),
      createSession({ id: 'done', completedAt: localIso(2026, 1, 1) }),
      createSession({ id: 'system', workspace: makeWorkspace('system', { type: 'system' }) }),
      createSession({ id: 'approval' }),
      createSession({ id: 'idle' }),
      createSession({ id: 'visible' })
    ]
    const view = deriveSessionListView(sessions, {
      ...options,
      hiddenFilters: ['scheduled', 'channel', 'system', 'done', 'idle', 'needs-you'],
      streamStateBySessionId: new Map([
        ['visible', { isPending: true, isAwaitingApproval: false, status: 'streaming' }],
        ['approval', { isAwaitingApproval: true, isPending: true, status: 'awaiting-approval' }]
      ])
    })
    expect(view.items.map((session) => session.id)).toEqual(['visible'])
    expect(deriveSessionListView(sessions, { ...options, hiddenFilters: [] }).items).toHaveLength(7)
  })

  it('orders sessions by agent rank and groups them by agent', () => {
    const view = deriveSessionListView(items, options)

    expect(view.items.map((item) => item.id)).toEqual(['b1', 'a1'])
    expect(view.groupBy(view.items[0])?.id).toBe('session:agent:agent-b')
  })

  it('keeps only the chosen agent, and nothing until one is chosen', () => {
    expect(
      deriveSessionListView(items, { ...options, visibleAgentId: 'agent-a' }).items.map((item) => item.id)
    ).toEqual(['a1'])
    expect(deriveSessionListView(items, { ...options, visibleAgentId: null }).items).toEqual([])
  })

  it('applies an in-flight drag on top of the sorted order', () => {
    const view = deriveSessionListView(
      [
        { ...items[0], id: 'a2', orderKey: 'a0' },
        { ...items[0], id: 'a3', orderKey: 'a1' }
      ],
      options,
      {
        type: 'item',
        activeId: 'a3',
        overId: 'a2',
        overType: 'item',
        position: 'before',
        sourceGroupId: 'session:agent:agent-a',
        targetGroupId: 'session:agent:agent-a',
        sourceIndex: 1,
        targetIndex: 0
      }
    )

    expect(view.items.map((item) => item.id)).toEqual(['a3', 'a2'])
  })

  it('orders Pinned > Custom > Regular across time, agent, and workdir without double-prefixing', () => {
    const customGroups = [
      { id: 'cg-1', name: 'Priority' },
      { id: 'cg-2', name: 'Later' }
    ]
    const workspace = makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A' })
    const customItems = [
      {
        id: 'reg',
        agentId: 'agent-a',
        workspaceId: workspace.id,
        workspace,
        orderKey: 'a0',
        lastActivityAt: '2026-01-07T11:30:00Z'
      },
      {
        id: 'cg2',
        agentId: 'agent-a',
        groupId: 'cg-2',
        workspaceId: workspace.id,
        workspace,
        orderKey: 'a0',
        lastActivityAt: '2026-01-06T10:00:00Z'
      },
      {
        id: 'cg1-b',
        agentId: 'agent-a',
        groupId: 'cg-1',
        workspaceId: workspace.id,
        workspace,
        orderKey: 'b0',
        lastActivityAt: '2026-01-07T11:00:00Z'
      },
      {
        id: 'cg1-a',
        agentId: 'agent-a',
        groupId: 'cg-1',
        workspaceId: workspace.id,
        workspace,
        orderKey: 'a0',
        lastActivityAt: '2026-01-01T10:00:00Z'
      },
      {
        id: 'pin',
        agentId: 'agent-a',
        groupId: 'cg-2',
        pinned: true,
        workspaceId: workspace.id,
        workspace,
        orderKey: 'z0',
        lastActivityAt: '2026-01-01T08:00:00Z'
      }
    ] as SessionListItem[]

    for (const mode of ['time', 'agent', 'workdir'] as const) {
      const view = deriveSessionListView(customItems, {
        ...options,
        customGroups,
        mode,
        sort: { by: 'lastActivityAt', direction: 'desc' },
        workspaces: [workspace]
      })
      expect(view.items.map((item) => item.id)).toEqual(['pin', 'cg1-a', 'cg1-b', 'cg2', 'reg'])
      expect(view.groupBy(view.items[0])?.id).toBe(SESSION_PINNED_GROUP_ID)
      expect(view.groupBy(view.items[1])?.id).toBe('session:custom:cg-1')
      expect(view.groupBy(view.items[3])?.id).toBe('session:custom:cg-2')
      expect(view.groupBy(view.items[4])?.id).toBe(
        mode === 'time' ? 'session:time:today' : mode === 'agent' ? 'session:agent:agent-a' : 'session:workspace:ws-a'
      )
    }
  })

  it('enforces custom and pinned drop rules and applies optimistic targetCustomGroupId moves', () => {
    const cg1 = getSessionCustomGroupId('cg-1')
    const cg2 = getSessionCustomGroupId('cg-2')

    expect(
      canDropSessionItemInDisplayGroup({
        mode: 'time',
        sourceGroupId: SESSION_PINNED_GROUP_ID,
        targetGroupId: SESSION_PINNED_GROUP_ID
      })
    ).toBe(true)
    expect(
      canDropSessionItemInDisplayGroup({ mode: 'time', sourceGroupId: SESSION_PINNED_GROUP_ID, targetGroupId: cg1 })
    ).toBe(false)
    expect(
      canDropSessionItemInDisplayGroup({ mode: 'time', sourceGroupId: cg1, targetGroupId: SESSION_PINNED_GROUP_ID })
    ).toBe(false)
    expect(canDropSessionItemInDisplayGroup({ mode: 'time', sourceGroupId: cg1, targetGroupId: cg2 })).toBe(true)
    expect(
      canDropSessionItemInDisplayGroup({ mode: 'time', sourceGroupId: 'session:time:today', targetGroupId: cg1 })
    ).toBe(true)
    expect(
      canDropSessionItemInDisplayGroup({ mode: 'time', sourceGroupId: cg1, targetGroupId: 'session:time:today' })
    ).toBe(true)

    const customGroups = [
      { id: 'cg-1', name: 'Priority' },
      { id: 'cg-2', name: 'Later' }
    ]
    const moveItems = [
      { ...items[0], id: 's1', groupId: 'cg-1', orderKey: 'a0' },
      { ...items[0], id: 's2', groupId: 'cg-2', orderKey: 'a1' },
      { ...items[0], id: 'reg', groupId: null, orderKey: 'a2' }
    ] as SessionListItem[]

    const movedToCustom = deriveSessionListView(
      moveItems,
      { ...options, customGroups, mode: 'time' },
      {
        targetCustomGroupId: 'cg-2',
        payload: {
          type: 'item',
          activeId: 's1',
          overId: cg2,
          overType: 'group',
          position: 'after',
          sourceGroupId: cg1,
          targetGroupId: cg2,
          sourceIndex: 0,
          targetIndex: 1
        }
      }
    )
    expect(movedToCustom.items.find((item) => item.id === 's1')?.groupId).toBe('cg-2')

    const removedToRegular = deriveSessionListView(
      moveItems,
      { ...options, customGroups, mode: 'time' },
      {
        targetCustomGroupId: null,
        payload: {
          type: 'item',
          activeId: 's1',
          overId: 'reg',
          overType: 'item',
          position: 'before',
          sourceGroupId: cg1,
          targetGroupId: 'session:time:today',
          sourceIndex: 0,
          targetIndex: 2
        }
      }
    )
    expect(removedToRegular.items.find((item) => item.id === 's1')?.groupId).toBeNull()
  })

  it('classifies sessions into Needs you / Active / Done with strict precedence and disallows cross-status drops', () => {
    const completedIso = '2026-12-19T12:00:00.000Z'

    expect(
      resolveAgentSessionStatusBucket(
        { completedAt: completedIso },
        { isPending: true, isStreaming: false, isAwaitingApproval: true, status: 'awaiting-approval' }
      )
    ).toBe('needs-you')
    expect(
      resolveAgentSessionStatusBucket(
        { completedAt: completedIso },
        { isPending: true, isStreaming: true, isAwaitingApproval: false, status: 'streaming' }
      )
    ).toBe('active')
    expect(
      resolveAgentSessionStatusBucket(
        { completedAt: completedIso },
        { isPending: false, isStreaming: false, isAwaitingApproval: false, status: 'error' }
      )
    ).toBe('done')
    expect(
      resolveAgentSessionStatusBucket(
        { completedAt: null },
        { isPending: false, isStreaming: false, isAwaitingApproval: false, status: 'error' }
      )
    ).toBe('needs-you')
    expect(
      resolveAgentSessionStatusBucket(
        { completedAt: null },
        { isPending: false, isStreaming: false, isAwaitingApproval: false, status: 'done' }
      )
    ).toBe('idle')

    const statusItems = [
      createSession({ id: 'pinned', pinned: true, lastActivityAt: '2026-01-01T00:00:00.000Z' }),
      createSession({ id: 'done-one', completedAt: completedIso, lastActivityAt: '2026-01-05T00:00:00.000Z' }),
      createSession({ id: 'active-one', lastActivityAt: '2026-01-04T00:00:00.000Z' }),
      createSession({ id: 'error-one', lastActivityAt: '2026-01-03T00:00:00.000Z' })
    ]
    const streamStateBySessionId = new Map([
      ['active-one', { isPending: true, isStreaming: true, isAwaitingApproval: false, status: 'streaming' as const }],
      ['error-one', { isPending: false, isStreaming: false, isAwaitingApproval: false, status: 'error' as const }]
    ])

    const view = deriveSessionListView(statusItems, {
      agentById: new Map(),
      agentRankById: new Map(),
      labels: {
        pinned: 'Pinned',
        time: { today: 'Today', yesterday: 'Yesterday', 'this-week': 'This week', earlier: 'Earlier' },
        agent: { unknown: 'Unknown' },
        workdir: { none: 'No project' },
        status: { 'needs-you': 'Needs you', active: 'Active', idle: 'Idle', done: 'Done' }
      },
      mode: 'status',
      now: new Date('2026-01-06T00:00:00.000Z'),
      streamStateBySessionId,
      visibleAgentId: undefined,
      workspaces: []
    })

    expect(view.items.map((item) => item.id)).toEqual(['pinned', 'error-one', 'active-one', 'done-one'])
    expect(view.groupBy(statusItems[0])?.id).toBe(SESSION_PINNED_GROUP_ID)
    expect(view.groupBy(statusItems[3])?.id).toBe(SESSION_STATUS_NEEDS_YOU_GROUP_ID)
    expect(view.groupBy(statusItems[2])?.id).toBe(SESSION_STATUS_ACTIVE_GROUP_ID)
    expect(view.groupBy(statusItems[1])?.id).toBe(SESSION_STATUS_DONE_GROUP_ID)

    expect(
      canDropSessionItemInDisplayGroup({
        mode: 'status',
        sourceGroupId: SESSION_STATUS_ACTIVE_GROUP_ID,
        targetGroupId: SESSION_STATUS_DONE_GROUP_ID
      })
    ).toBe(false)
    expect(
      canDropSessionItemInDisplayGroup({
        mode: 'status',
        sourceGroupId: SESSION_STATUS_ACTIVE_GROUP_ID,
        targetGroupId: getSessionCustomGroupId('cg-1')
      })
    ).toBe(true)
    expect(
      canDropSessionItemInDisplayGroup({
        mode: 'status',
        manualOrder: true,
        sourceGroupId: SESSION_STATUS_ACTIVE_GROUP_ID,
        targetGroupId: SESSION_STATUS_ACTIVE_GROUP_ID
      })
    ).toBe(true)
  })
})
