import { describe, expect, it } from 'vitest'

import {
  agentAuthorizationSchema,
  agentMethods,
  encodeAgentCommand,
  followupAttachmentSchema,
  followupItemSchema,
  followupSummarySchema,
  sessionSchema
} from '../src/agent'
import { connectionMethods } from '../src/index'

const digest = 'a'.repeat(64)
const time = '2026-12-28T11:41:06.000Z'

describe('Follow-up public contract', () => {
  it('advertises optional, positive integer agentFollowupsVersion in connection.hello', () => {
    const hello = connectionMethods(agentAuthorizationSchema)['connection.hello'].result
    const legacy = { protocolVersion: 1, limits: {}, heartbeatMs: 20_000 }
    expect(hello.parse(legacy)).not.toHaveProperty('agentFollowupsVersion')
    expect(hello.parse({ ...legacy, agentFollowupsVersion: 1 }).agentFollowupsVersion).toBe(1)
    for (const agentFollowupsVersion of [0, -1, 1.5, '1']) {
      expect(hello.safeParse({ ...legacy, agentFollowupsVersion }).success).toBe(false)
    }
  })

  it('carries an optional bounded followups summary on sessionSchema', () => {
    const base = {
      sessionId: 's1',
      agentId: 'a1',
      workspaceId: 'w1',
      title: 'Session',
      updatedAt: time,
      historyRevision: '1'
    }
    expect(sessionSchema.parse(base)).not.toHaveProperty('followups')

    const summary = {
      revision: '3',
      count: 2,
      paused: false,
      persistence: 'durable' as const,
      canPause: false,
      canSteer: true
    }
    expect(followupSummarySchema.parse({ ...summary, futureField: 1 })).toMatchObject(summary)
    expect(sessionSchema.parse({ ...base, followups: summary }).followups).toEqual(summary)

    for (const invalid of [
      { ...summary, revision: '-1' },
      { ...summary, count: -1 },
      { ...summary, count: 1.5 },
      { ...summary, persistence: 'sqlite' },
      { ...summary, canPause: 'no' }
    ]) {
      expect(followupSummarySchema.safeParse(invalid).success).toBe(false)
    }
  })

  it('validates opaque attachment metadata and follow-up item states', () => {
    const attachment = {
      attachmentId: 'file:entry-1',
      filename: 'spec.md',
      mediaType: 'text/markdown',
      byteLength: '128',
      sha256: digest
    }
    expect(followupAttachmentSchema.parse(attachment)).toEqual(attachment)
    expect(
      followupAttachmentSchema.parse({
        attachmentId: 'queued:1',
        filename: 'note.txt',
        mediaType: 'text/plain'
      })
    ).not.toHaveProperty('byteLength')
    expect(followupAttachmentSchema.safeParse({ ...attachment, sha256: 'not-a-digest' }).success).toBe(false)
    expect(followupAttachmentSchema.safeParse({ ...attachment, byteLength: '-5' }).success).toBe(false)

    const item = {
      followupId: 'f1',
      revision: '0',
      text: 'Please also add tests',
      attachments: [attachment],
      state: 'queued' as const
    }
    expect(followupItemSchema.parse(item)).toEqual(item)
    for (const state of ['queued', 'editing', 'sending'] as const) {
      expect(followupItemSchema.safeParse({ ...item, state }).success).toBe(true)
    }
    expect(followupItemSchema.safeParse({ ...item, state: 'failed' }).success).toBe(false)
  })

  it('validates agent.followups.list params and extended page response', () => {
    const { params, result } = agentMethods['agent.followups.list']
    expect(params.parse({ sessionId: 's1', limit: 20 })).toEqual({ sessionId: 's1', limit: 20 })
    expect(params.safeParse({ sessionId: 's1', topicId: 'private' }).success).toBe(false)

    const page = {
      items: [],
      nextCursor: null,
      queueRevision: '0',
      paused: false,
      persistence: 'memory' as const,
      canPause: true,
      canSteer: false
    }
    expect(result.parse(page)).toEqual(page)
    expect(result.safeParse({ ...page, queueRevision: 'abc' }).success).toBe(false)
  })

  it('enforces non-empty refinements and strict fields on enqueue and edit', () => {
    const enqueue = agentMethods['agent.followups.enqueue'].params
    expect(enqueue.safeParse({ commandId: 'c1', sessionId: 's1', text: 'Next step', mode: 'queue' }).success).toBe(true)
    expect(
      enqueue.safeParse({
        commandId: 'c2',
        sessionId: 's1',
        text: '',
        attachments: [{ uploadId: 'u1' }],
        selectionId: 'sel-1',
        mode: 'steer',
        expectedExecutionId: 'exec-1'
      }).success
    ).toBe(true)
    expect(enqueue.safeParse({ commandId: 'c3', sessionId: 's1', text: '   ' }).success).toBe(false)
    expect(enqueue.safeParse({ commandId: 'c4', sessionId: 's1', text: 'hi', mode: 'invalid' }).success).toBe(false)
    expect(enqueue.safeParse({ commandId: 'c5', sessionId: 's1', text: 'hi', path: '/etc/passwd' }).success).toBe(false)

    const edit = agentMethods['agent.followups.edit'].params
    expect(
      edit.safeParse({
        commandId: 'e1',
        sessionId: 's1',
        followupId: 'f1',
        expectedRevision: '1',
        text: 'Revised'
      }).success
    ).toBe(true)
    expect(
      edit.safeParse({
        commandId: 'e2',
        sessionId: 's1',
        followupId: 'f1',
        expectedRevision: '1',
        text: '',
        retainAttachmentIds: ['file:1']
      }).success
    ).toBe(true)
    expect(
      edit.safeParse({
        commandId: 'e3',
        sessionId: 's1',
        followupId: 'f1',
        expectedRevision: '1',
        text: '',
        addAttachments: [{ uploadId: 'u2' }]
      }).success
    ).toBe(true)
    expect(
      edit.safeParse({
        commandId: 'e4',
        sessionId: 's1',
        followupId: 'f1',
        expectedRevision: '1',
        text: '   ',
        retainAttachmentIds: []
      }).success
    ).toBe(false)
    expect(
      edit.safeParse({
        commandId: 'e5',
        sessionId: 's1',
        followupId: 'f1',
        expectedRevision: '1',
        text: 'ok',
        retainAttachmentIds: ['dup', 'dup']
      }).success
    ).toBe(false)
  })

  it('validates steer, reorder permutations, withdraw, setPaused, and canonical command encoding', () => {
    const steer = agentMethods['agent.followups.steer'].params
    expect(
      steer.safeParse({
        commandId: 'st1',
        sessionId: 's1',
        followupId: 'f1',
        expectedRevision: '0',
        expectedExecutionId: 'exec-1'
      }).success
    ).toBe(true)
    expect(
      steer.safeParse({ commandId: 'st2', sessionId: 's1', followupId: 'f1', expectedRevision: '0' }).success
    ).toBe(false)

    const reorder = agentMethods['agent.followups.reorder'].params
    expect(
      reorder.safeParse({ commandId: 'r1', sessionId: 's1', expectedOrder: ['a', 'b'], order: ['b', 'a'] }).success
    ).toBe(true)
    expect(
      reorder.safeParse({ commandId: 'r2', sessionId: 's1', expectedOrder: ['a', 'b'], order: ['a', 'c'] }).success
    ).toBe(false)
    expect(
      reorder.safeParse({ commandId: 'r3', sessionId: 's1', expectedOrder: ['a', 'a'], order: ['a', 'a'] }).success
    ).toBe(false)
    expect(reorder.safeParse({ commandId: 'r4', sessionId: 's1', expectedOrder: [], order: [] }).success).toBe(false)

    const withdraw = agentMethods['agent.followups.withdraw'].params
    expect(withdraw.safeParse({ commandId: 'w1', sessionId: 's1', followupId: 'f1' }).success).toBe(true)
    expect(
      withdraw.safeParse({ commandId: 'w2', sessionId: 's1', followupId: 'f1', expectedRevision: '2' }).success
    ).toBe(true)

    const setPaused = agentMethods['agent.followups.setPaused'].params
    expect(setPaused.safeParse({ commandId: 'p1', sessionId: 's1', paused: true }).success).toBe(true)
    expect(
      setPaused.safeParse({ commandId: 'p2', sessionId: 's1', paused: false, expectedQueueRevision: '4' }).success
    ).toBe(true)

    const a = encodeAgentCommand('agent.followups.setPaused', { commandId: 'cmd-1', sessionId: 's1', paused: true })
    const b = encodeAgentCommand('agent.followups.setPaused', { commandId: 'cmd-2', sessionId: 's1', paused: true })
    expect(a).toEqual(b)
  })
})
