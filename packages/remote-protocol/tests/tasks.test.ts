import { describe, expect, it } from 'vitest'

import {
  agentMethods,
  encodeAgentCommand,
  taskDetailSchema,
  taskRunSchema,
  taskSummarySchema,
  taskTimeoutMinutesInputSchema
} from '../src/agent'

const time = '2026-11-12T00:00:00.000Z'
const run = {
  runId: 'run',
  taskId: 'task',
  createdAt: time,
  scheduledAt: time,
  summary: null,
  resultLocation: { kind: 'none' }
}

describe('Task public contract', () => {
  it('accepts task-scoped session discovery while retaining existing requests', () => {
    const schema = agentMethods['agent.sessions.list'].params
    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ taskId: 'task', agentId: 'agent', workspaceId: 'workspace', limit: 1 }).success).toBe(
      true
    )
    for (const taskId of ['', 'x'.repeat(257), '\uD800']) expect(schema.safeParse({ taskId }).success).toBe(false)
  })

  it('rejects invalid filters, unbounded reads and private request fields', () => {
    const list = agentMethods['agent.tasks.list'].params
    expect(list.safeParse({ statuses: [] }).success).toBe(false)
    expect(list.safeParse({ statuses: ['running'] }).success).toBe(false)
    expect(list.safeParse({ includeHeartbeat: true }).success).toBe(false)
    expect(list.safeParse({ limit: 101 }).success).toBe(false)
    expect(list.safeParse({ cursor: 'x'.repeat(257) }).success).toBe(false)
    const content = { taskId: 'task', contentId: 'prompt', revision: '1', offset: '0', maxBytes: 24_576 }
    const read = agentMethods['agent.tasks.content.read'].params
    expect(read.safeParse(content).success).toBe(true)
    expect(read.safeParse({ ...content, maxBytes: 24_577 }).success).toBe(false)
    expect(read.safeParse({ ...content, offset: '-1' }).success).toBe(false)
    expect(read.safeParse({ ...content, path: '/private/file' }).success).toBe(false)
  })

  it('requires real run facts without treating cancellation requests or queue times as completion', () => {
    const queued = { ...run, status: 'queued', startedAt: null, cancelRequested: true }
    expect(taskRunSchema.safeParse(queued).success).toBe(true)
    expect(taskRunSchema.safeParse({ ...queued, startedAt: time }).success).toBe(false)
    expect(taskRunSchema.safeParse({ ...run, status: 'running', startedAt: time }).success).toBe(false)
    const terminal = { ...run, startedAt: null, finishedAt: time }
    expect(taskRunSchema.safeParse({ ...terminal, status: 'completed' }).success).toBe(false)
    expect(taskRunSchema.safeParse({ ...terminal, status: 'completed', outcome: 'skipped' }).success).toBe(true)
    expect(taskRunSchema.safeParse({ ...terminal, status: 'failed' }).success).toBe(false)
    expect(taskRunSchema.safeParse({ ...terminal, status: 'cancelled' }).success).toBe(true)
  })

  it('keeps task results extensible while preserving required detail and content bounds', () => {
    const detail = {
      taskId: 'task',
      agentId: 'agent',
      name: 'Report',
      status: 'active',
      nextRunAt: null,
      createdAt: time,
      updatedAt: time,
      prompt: { text: 'Summarize' },
      trigger: { kind: 'interval', ms: 60_000 },
      timeoutMinutes: 2,
      workspace: { kind: 'system' },
      reuse: { kind: 'fresh' },
      futureField: true
    }
    expect(taskDetailSchema.safeParse(detail).success).toBe(true)
    expect(taskDetailSchema.parse({ ...detail, timeoutMinutes: 0 }).timeoutMinutes).toBe(0)
    for (const timeoutMinutes of [-1, Number.POSITIVE_INFINITY, Number.NaN])
      expect(taskDetailSchema.safeParse({ ...detail, timeoutMinutes }).success).toBe(false)
    expect(taskSummarySchema.safeParse(detail).success).toBe(true)
    expect(taskSummarySchema.safeParse({ ...detail, trigger: undefined }).success).toBe(false)
    expect(taskSummarySchema.safeParse({ ...detail, updatedAt: undefined }).success).toBe(false)
    expect(taskDetailSchema.safeParse({ ...detail, prompt: { text: 'x'.repeat(4097) } }).success).toBe(false)
    expect(taskDetailSchema.safeParse({ ...detail, trigger: { kind: 'cron' } }).success).toBe(false)
    expect(taskDetailSchema.safeParse({ ...detail, reuse: { kind: 'reuse' } }).success).toBe(false)
  })

  it('bounds display summaries without permitting broken Unicode', () => {
    const completed = { ...run, status: 'completed', outcome: 'executed', startedAt: time, finishedAt: time }
    expect(taskRunSchema.safeParse({ ...completed, summary: '🚀'.repeat(100) }).success).toBe(true)
    expect(taskRunSchema.safeParse({ ...completed, summary: 'x'.repeat(201) }).success).toBe(false)
    expect(taskRunSchema.safeParse({ ...completed, summary: '\uD83D' }).success).toBe(false)
  })

  it('validates strict task mutation inputs, timeout bounds, and private field rejection', () => {
    const create = agentMethods['agent.tasks.create'].params
    const baseCreate = {
      commandId: 'cmd-1',
      agentId: 'agent-1',
      name: 'Morning digest',
      prompt: 'Summarize unread updates',
      trigger: { kind: 'interval' as const, ms: 60_000 },
      workspace: { kind: 'system' as const }
    }
    expect(create.safeParse(baseCreate).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, timeoutMinutes: 0 }).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, timeoutMinutes: 1 }).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, timeoutMinutes: 10_080 }).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, reuse: { kind: 'fresh' } }).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, reuse: { kind: 'reuse' } }).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, reuse: { kind: 'reuse', sessionId: null } }).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, reuse: { kind: 'reuse', sessionId: 'sess-1' } }).success).toBe(true)
    expect(create.safeParse({ ...baseCreate, workspace: { kind: 'registered', id: 'ws-1' } }).success).toBe(true)
    expect(
      create.safeParse({ ...baseCreate, trigger: { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC', limit: 5 } })
        .success
    ).toBe(true)
    expect(create.safeParse({ ...baseCreate, trigger: { kind: 'once', at: 0 } }).success).toBe(true)

    // Invalid names, prompts, triggers, timeouts, private fields
    for (const name of ['', ' leading', 'trailing ', '__reserved', 'line\nbreak', 'tab\there', 'x'.repeat(201)]) {
      expect(create.safeParse({ ...baseCreate, name }).success).toBe(false)
    }
    for (const prompt of ['', '   ', 'x'.repeat(32_769), '\uD800']) {
      expect(create.safeParse({ ...baseCreate, prompt }).success).toBe(false)
    }
    for (const trigger of [
      { kind: 'interval', ms: 0 },
      { kind: 'interval', ms: 2_147_483_648 },
      { kind: 'interval', ms: 1.5 },
      { kind: 'cron', expr: '   ' },
      { kind: 'cron', expr: '* * * * *', timezone: '' },
      { kind: 'cron', expr: '* * * * *', limit: 0 },
      { kind: 'once', at: -1 },
      { kind: 'external', driver: 'foo' }
    ]) {
      expect(create.safeParse({ ...baseCreate, trigger }).success).toBe(false)
    }
    for (const timeoutMinutes of [-1, 0.5, 10_081, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(taskTimeoutMinutesInputSchema.safeParse(timeoutMinutes).success).toBe(false)
      expect(create.safeParse({ ...baseCreate, timeoutMinutes }).success).toBe(false)
    }
    expect(create.safeParse({ ...baseCreate, channelIds: ['ch-1'] }).success).toBe(false)
    expect(create.safeParse({ ...baseCreate, extra: true }).success).toBe(false)

    // All seven task mutations are command methods requiring commandId
    for (const m of [
      'agent.tasks.pause',
      'agent.tasks.resume',
      'agent.tasks.run',
      'agent.tasks.runs.cancel',
      'agent.tasks.create',
      'agent.tasks.update',
      'agent.tasks.delete'
    ] as const) {
      expect(agentMethods[m].kind).toBe('command')
    }

    // Update requires commandId + at least one mutable field and rejects agentId/channelIds
    const update = agentMethods['agent.tasks.update'].params
    expect(update.safeParse({ taskId: 'task-1', name: 'Missing commandId' }).success).toBe(false)
    expect(update.safeParse({ commandId: 'cmd-1', taskId: 'task-1' }).success).toBe(false)
    expect(update.safeParse({ commandId: 'cmd-1', taskId: 'task-1', expectedUpdatedAt: time }).success).toBe(false)
    expect(
      update.safeParse({ commandId: 'cmd-1', taskId: 'task-1', expectedUpdatedAt: time, name: 'Renamed' }).success
    ).toBe(true)
    expect(update.safeParse({ commandId: 'cmd-1', taskId: 'task-1', timeoutMinutes: 0 }).success).toBe(true)
    expect(
      update.safeParse({ commandId: 'cmd-1', taskId: 'task-1', name: 'Renamed', agentId: 'agent-1' }).success
    ).toBe(false)
    expect(update.safeParse({ commandId: 'cmd-1', taskId: 'task-1', name: 'Renamed', channelIds: [] }).success).toBe(
      false
    )

    // By-taskId execution controls require commandId and reject client-supplied agentId
    for (const [m, body] of [
      ['agent.tasks.pause', { commandId: 'cmd-1', taskId: 'task-1' }],
      ['agent.tasks.resume', { commandId: 'cmd-1', taskId: 'task-1' }],
      ['agent.tasks.run', { commandId: 'cmd-1', taskId: 'task-1' }],
      ['agent.tasks.runs.cancel', { commandId: 'cmd-1', taskId: 'task-1', runId: 'run-1' }],
      ['agent.tasks.delete', { commandId: 'cmd-1', taskId: 'task-1', deleteConversations: true }]
    ] as const) {
      expect(agentMethods[m].params.safeParse(body).success).toBe(true)
      const { commandId: _, ...withoutCommandId } = body
      expect(agentMethods[m].params.safeParse(withoutCommandId).success).toBe(false)
      expect(agentMethods[m].params.safeParse({ ...body, agentId: 'agent-1' }).success).toBe(false)
    }
  })

  it('encodes canonical command identities for all task mutations independent of commandId', () => {
    const createA = encodeAgentCommand('agent.tasks.create', {
      commandId: 'cmd-a',
      agentId: 'agent-1',
      name: 'Digest',
      prompt: 'Check',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { kind: 'system' },
      timeoutMinutes: 0
    })
    const createB = encodeAgentCommand('agent.tasks.create', {
      commandId: 'cmd-b',
      workspace: { kind: 'system' },
      timeoutMinutes: 0,
      trigger: { ms: 60_000, kind: 'interval' },
      prompt: 'Check',
      name: 'Digest',
      agentId: 'agent-1'
    })
    const createC = encodeAgentCommand('agent.tasks.create', {
      commandId: 'cmd-a',
      agentId: 'agent-1',
      name: 'Digest 2',
      prompt: 'Check',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { kind: 'system' },
      timeoutMinutes: 0
    })
    expect(Buffer.from(createA).equals(Buffer.from(createB))).toBe(true)
    expect(Buffer.from(createA).equals(Buffer.from(createC))).toBe(false)

    // pause & resume canonical identities depend on taskId and ignore commandId
    expect(
      Buffer.from(encodeAgentCommand('agent.tasks.pause', { commandId: 'c1', taskId: 't1' })).equals(
        Buffer.from(encodeAgentCommand('agent.tasks.pause', { commandId: 'c2', taskId: 't1' }))
      )
    ).toBe(true)
    expect(
      Buffer.from(encodeAgentCommand('agent.tasks.pause', { commandId: 'c1', taskId: 't1' })).equals(
        Buffer.from(encodeAgentCommand('agent.tasks.pause', { commandId: 'c1', taskId: 't2' }))
      )
    ).toBe(false)
    expect(
      Buffer.from(encodeAgentCommand('agent.tasks.resume', { commandId: 'c1', taskId: 't1' })).equals(
        Buffer.from(encodeAgentCommand('agent.tasks.resume', { commandId: 'c2', taskId: 't1' }))
      )
    ).toBe(true)

    // update canonical identity includes expectedUpdatedAt and patch fields, independent of commandId & key order
    const updateA = encodeAgentCommand('agent.tasks.update', {
      commandId: 'c1',
      taskId: 't1',
      expectedUpdatedAt: time,
      name: 'Renamed',
      timeoutMinutes: 0
    })
    const updateB = encodeAgentCommand('agent.tasks.update', {
      timeoutMinutes: 0,
      name: 'Renamed',
      expectedUpdatedAt: time,
      taskId: 't1',
      commandId: 'c2'
    })
    const updateDifferentPrecondition = encodeAgentCommand('agent.tasks.update', {
      commandId: 'c1',
      taskId: 't1',
      expectedUpdatedAt: '2026-11-12T00:00:01.000Z',
      name: 'Renamed',
      timeoutMinutes: 0
    })
    expect(Buffer.from(updateA).equals(Buffer.from(updateB))).toBe(true)
    expect(Buffer.from(updateA).equals(Buffer.from(updateDifferentPrecondition))).toBe(false)

    expect(
      Buffer.from(encodeAgentCommand('agent.tasks.run', { commandId: 'c1', taskId: 't1' })).equals(
        Buffer.from(encodeAgentCommand('agent.tasks.run', { commandId: 'c2', taskId: 't1' }))
      )
    ).toBe(true)
    expect(
      Buffer.from(encodeAgentCommand('agent.tasks.runs.cancel', { commandId: 'c1', taskId: 't1', runId: 'r1' })).equals(
        Buffer.from(encodeAgentCommand('agent.tasks.runs.cancel', { commandId: 'c2', taskId: 't1', runId: 'r1' }))
      )
    ).toBe(true)
    expect(
      Buffer.from(
        encodeAgentCommand('agent.tasks.delete', { commandId: 'c1', taskId: 't1', deleteConversations: false })
      ).equals(
        Buffer.from(
          encodeAgentCommand('agent.tasks.delete', { commandId: 'c2', taskId: 't1', deleteConversations: true })
        )
      )
    ).toBe(false)
  })
})
