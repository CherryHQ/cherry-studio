import { describe, expect, it } from 'vitest'

import {
  agentAuthorizationSchema,
  agentMethods,
  attentionItemSchema,
  attentionMethods,
  sessionSchema
} from '../src/agent'
import { connectionMethods } from '../src/index'

const time = '2026-12-28T12:00:00.000Z'
const digest = 'a'.repeat(64)

describe('Attention and catalog sync protocol contract', () => {
  it('advertises optional positive integer agentAttentionVersion in connection.hello', () => {
    const hello = connectionMethods(agentAuthorizationSchema)['connection.hello'].result
    const legacy = { protocolVersion: 1, limits: {}, heartbeatMs: 20_000 }
    expect(hello.parse(legacy)).not.toHaveProperty('agentAttentionVersion')
    expect(hello.parse({ ...legacy, agentAttentionVersion: 1 }).agentAttentionVersion).toBe(1)
    for (const agentAttentionVersion of [0, -1, 1.5, '1']) {
      expect(hello.safeParse({ ...legacy, agentAttentionVersion }).success).toBe(false)
    }
  })

  it('adds optional nonnegative pendingInteractionCount to sessionSchema without breaking legacy payloads', () => {
    const base = {
      sessionId: 's1',
      agentId: 'a1',
      workspaceId: 'w1',
      title: 'Session',
      updatedAt: time,
      historyRevision: '1'
    }
    expect(sessionSchema.parse(base)).not.toHaveProperty('pendingInteractionCount')
    expect(sessionSchema.parse({ ...base, pendingInteractionCount: 0 }).pendingInteractionCount).toBe(0)
    expect(sessionSchema.parse({ ...base, pendingInteractionCount: 3 }).pendingInteractionCount).toBe(3)
    for (const pendingInteractionCount of [-1, 1.5, '2']) {
      expect(sessionSchema.safeParse({ ...base, pendingInteractionCount }).success).toBe(false)
    }
  })

  it('validates agent.attention.list params and discriminated attention items', () => {
    const list = agentMethods['agent.attention.list']
    expect(attentionMethods['agent.attention.list']).toBe(list)
    expect(list.params.safeParse({}).success).toBe(true)
    expect(list.params.safeParse({ agentId: 'a1', kinds: ['interaction'], limit: 20 }).success).toBe(true)
    expect(list.params.safeParse({ kinds: ['interaction', 'execution'], cursor: '0', limit: 100 }).success).toBe(true)
    expect(list.params.safeParse({ kinds: [] }).success).toBe(false)
    expect(list.params.safeParse({ kinds: ['interaction', 'execution', 'interaction'] }).success).toBe(false)
    expect(list.params.safeParse({ kinds: ['unknown'] }).success).toBe(false)
    expect(list.params.safeParse({ extraField: true }).success).toBe(false)

    const interactionItem = {
      kind: 'interaction',
      sessionId: 's1',
      agentId: 'a1',
      sessionTitle: 'Deploy',
      updatedAt: time,
      requestedAt: time,
      interaction: {
        interactionId: 'ap-1',
        revision: '10',
        executionId: 'exec-1',
        toolCallId: 'tc-1',
        status: 'pending',
        summary: 'bash',
        kind: 'decision',
        toolName: 'bash',
        hasForm: true,
        inputDigest: digest
      }
    }
    const executionItem = {
      kind: 'execution',
      sessionId: 's2',
      agentId: 'a1',
      sessionTitle: 'Research',
      updatedAt: time,
      executionId: 'exec-2',
      status: 'running',
      pendingInteractionCount: 1
    }
    expect(attentionItemSchema.safeParse(interactionItem).success).toBe(true)
    expect(attentionItemSchema.safeParse(executionItem).success).toBe(true)
    expect(attentionItemSchema.safeParse({ ...executionItem, status: 'completed' }).success).toBe(false)
    expect(attentionItemSchema.safeParse({ ...interactionItem, requestedAt: undefined }).success).toBe(false)

    const page = {
      items: [interactionItem, executionItem],
      nextCursor: null,
      catalogEpoch: 'epoch-1',
      catalogRevision: '42',
      attentionRevision: '7',
      summary: { pendingInteractionCount: 1, activeExecutionCount: 1 },
      futureField: 'ok'
    }
    expect(list.result.safeParse(page).success).toBe(true)
    expect(list.result.safeParse({ ...page, summary: undefined }).success).toBe(true)
    expect(list.result.safeParse({ ...page, catalogRevision: '-1' }).success).toBe(false)
    expect(list.result.safeParse({ ...page, attentionRevision: 'abc' }).success).toBe(false)
  })

  it('validates agent.catalog.sync params and bounded delta results', () => {
    const sync = agentMethods['agent.catalog.sync']
    expect(attentionMethods['agent.catalog.sync']).toBe(sync)
    expect(sync.params.safeParse({}).success).toBe(true)
    expect(sync.params.safeParse({ catalogEpoch: 'e1', sinceRevision: '0', agentId: 'a1' }).success).toBe(true)
    expect(sync.params.safeParse({ sinceRevision: '-1' }).success).toBe(false)
    expect(sync.params.safeParse({ unknown: true }).success).toBe(false)

    const unchanged = {
      catalogEpoch: 'e1',
      catalogRevision: '5',
      attentionRevision: '2',
      changed: false,
      domains: [],
      pendingInteractionCount: 0,
      activeExecutionCount: 0
    }
    expect(sync.result.safeParse(unchanged).success).toBe(true)

    const delta = {
      ...unchanged,
      changed: true,
      domains: ['sessions', 'attention'],
      pendingInteractionCount: 2,
      activeExecutionCount: 1,
      changedSessionIds: ['s1', 's2']
    }
    expect(sync.result.safeParse(delta).success).toBe(true)
    expect(sync.result.safeParse({ ...delta, truncated: true, changedSessionIds: undefined }).success).toBe(true)
    expect(sync.result.safeParse({ ...delta, domains: ['invalid'] }).success).toBe(false)
    expect(
      sync.result.safeParse({ ...delta, changedSessionIds: Array.from({ length: 257 }, (_, i) => `s${i}`) }).success
    ).toBe(false)
  })
})
