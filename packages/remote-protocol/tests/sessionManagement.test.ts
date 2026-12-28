import { describe, expect, it } from 'vitest'

import {
  agentAuthorizationSchema,
  agentMethods,
  encodeAgentCommand,
  sessionManagementMethods,
  sessionSchema
} from '../src/agent'
import { connectionMethods } from '../src/index'

const time = '2026-12-28T12:00:00.000Z'

const baseSession = {
  sessionId: 'session-1',
  agentId: 'agent-1',
  workspaceId: 'workspace-1',
  workspaceKind: 'registered' as const,
  title: 'Session title',
  updatedAt: time,
  historyRevision: '1700000000000',
  idleRevision: '1700000000000'
}

describe('session management protocol contract', () => {
  it('advertises optional positive integer agentSessionManagementVersion on connection.hello', () => {
    const hello = connectionMethods(agentAuthorizationSchema)['connection.hello'].result
    const legacy = { protocolVersion: 1, limits: {}, heartbeatMs: 20_000 }
    expect(hello.parse(legacy)).not.toHaveProperty('agentSessionManagementVersion')
    expect(hello.parse({ ...legacy, agentSessionManagementVersion: 1 }).agentSessionManagementVersion).toBe(1)
    for (const agentSessionManagementVersion of [0, -1, 1.5, '1', true]) {
      expect(hello.safeParse({ ...legacy, agentSessionManagementVersion }).success).toBe(false)
    }
  })

  it('extends sessionSchema additively with lifecycle and organization metadata', () => {
    expect(sessionSchema.parse(baseSession)).toEqual(baseSession)
    const enriched = {
      ...baseSession,
      pinned: true,
      completedAt: time,
      linkedSource: 'scheduled' as const,
      lastActivityAt: time,
      deletedAt: time,
      futureField: 'ignored-by-older-clients'
    }
    expect(sessionSchema.parse(enriched)).toEqual(enriched)
    expect(sessionSchema.parse({ ...baseSession, completedAt: null, linkedSource: 'channel' }).completedAt).toBeNull()
    expect(sessionSchema.safeParse({ ...baseSession, pinned: 'yes' }).success).toBe(false)
    expect(sessionSchema.safeParse({ ...baseSession, linkedSource: 'unknown' }).success).toBe(false)
    expect(sessionSchema.safeParse({ ...baseSession, completedAt: 'not-a-timestamp' }).success).toBe(false)
    expect(sessionSchema.safeParse({ ...baseSession, lastActivityAt: 123 }).success).toBe(false)
    expect(sessionSchema.safeParse({ ...baseSession, deletedAt: null }).success).toBe(false)
  })

  it('adds optional search and inTrash filters to agent.sessions.list', () => {
    const params = agentMethods['agent.sessions.list'].params
    expect(params.parse({})).toEqual({})
    expect(params.parse({ search: 'deploy 🚀', inTrash: true, agentId: 'agent-1', limit: 20 })).toEqual({
      search: 'deploy 🚀',
      inTrash: true,
      agentId: 'agent-1',
      limit: 20
    })
    expect(params.safeParse({ search: 'x'.repeat(257) }).success).toBe(false)
    expect(params.safeParse({ search: '\uD800' }).success).toBe(false)
    expect(params.safeParse({ inTrash: 'true' }).success).toBe(false)
    expect(params.safeParse({ extra: true }).success).toBe(false)
  })

  it('validates agent.sessions.update as a non-empty bounded metadata patch', () => {
    const { params, result, kind } = sessionManagementMethods['agent.sessions.update']
    expect(kind).toBe('query')
    expect(agentMethods['agent.sessions.update']).toBe(sessionManagementMethods['agent.sessions.update'])

    expect(params.parse({ sessionId: 's1', title: 'Renamed' })).toEqual({ sessionId: 's1', title: 'Renamed' })
    expect(params.parse({ sessionId: 's1', title: '' })).toEqual({ sessionId: 's1', title: '' })
    expect(params.parse({ sessionId: 's1', pinned: true })).toEqual({ sessionId: 's1', pinned: true })
    expect(params.parse({ sessionId: 's1', completed: false })).toEqual({ sessionId: 's1', completed: false })
    expect(params.parse({ sessionId: 's1', title: 'All', pinned: true, completed: true })).toEqual({
      sessionId: 's1',
      title: 'All',
      pinned: true,
      completed: true
    })

    expect(params.safeParse({ sessionId: 's1' }).success).toBe(false)
    expect(params.safeParse({ sessionId: 's1', title: 'x'.repeat(256) }).success).toBe(false)
    expect(params.safeParse({ sessionId: 's1', title: '\uD800' }).success).toBe(false)
    expect(params.safeParse({ sessionId: 's1', autoRename: true }).success).toBe(false)
    expect(result.parse({ session: baseSession }).session).toEqual(baseSession)
  })

  it('validates agent.sessions.delete and agent.sessions.restore as strict command methods', () => {
    expect(sessionManagementMethods['agent.sessions.delete'].kind).toBe('command')
    expect(sessionManagementMethods['agent.sessions.restore'].kind).toBe('command')

    for (const method of ['agent.sessions.delete', 'agent.sessions.restore'] as const) {
      const schema = agentMethods[method].params
      expect(schema.parse({ commandId: 'cmd-1', sessionId: 's1' })).toEqual({ commandId: 'cmd-1', sessionId: 's1' })
      expect(schema.safeParse({ sessionId: 's1' }).success).toBe(false)
      expect(schema.safeParse({ commandId: 'cmd-1', sessionId: 's1', permanent: true }).success).toBe(false)

      const encoded = encodeAgentCommand(method, { commandId: 'cmd-1', sessionId: 's1' })
      expect(encodeAgentCommand(method, { commandId: 'cmd-2', sessionId: 's1' })).toEqual(encoded)
      expect(encodeAgentCommand(method, { commandId: 'cmd-1', sessionId: 's2' })).not.toEqual(encoded)
    }
  })

  it('validates agent.sessions.setWorkspace with explicit workspace selections', () => {
    const { params, result, kind } = sessionManagementMethods['agent.sessions.setWorkspace']
    expect(kind).toBe('query')
    expect(params.parse({ sessionId: 's1', workspace: { kind: 'system' } })).toEqual({
      sessionId: 's1',
      workspace: { kind: 'system' }
    })
    expect(params.parse({ sessionId: 's1', workspace: { kind: 'registered', id: 'ws-1' } })).toEqual({
      sessionId: 's1',
      workspace: { kind: 'registered', id: 'ws-1' }
    })
    expect(params.safeParse({ sessionId: 's1', workspace: { kind: 'registered' } }).success).toBe(false)
    expect(params.safeParse({ sessionId: 's1', workspace: { kind: 'system', id: 'ws-1' } }).success).toBe(false)
    expect(params.safeParse({ sessionId: 's1', workspace: { kind: 'path', path: '/tmp' } }).success).toBe(false)
    expect(result.parse({ session: baseSession }).session).toEqual(baseSession)
  })
})
