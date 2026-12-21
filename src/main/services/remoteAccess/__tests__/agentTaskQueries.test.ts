import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { taskMethods } from '@cherrystudio/remote-protocol/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { pinTable } from '@data/db/schemas/pin'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'

import { PAGE_ITEM_BYTES } from '../agentPagination'
import { listSessions, sha256 } from '../agentQueries'
import { getTask, getTaskRun, listTasks, listTaskRuns, readTaskContent } from '../agentTaskQueries'

describe('remote task queries', () => {
  const dbh = setupTestDatabase()
  beforeEach(() => {
    for (const id of ['owner', 'other'])
      dbh.db
        .insert(agentTable)
        .values({
          id,
          type: 'claude-code',
          name: id,
          instructions: '',
          orderKey: id
        })
        .run()
  })
  function task(name: string, prompt = 'Summarize', agentId = 'owner') {
    return jobScheduleService.create({
      type: 'agent.task',
      name,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId, prompt, timeoutMinutes: 2, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' }
    })
  }
  function run(taskId: string, id: string, values: Partial<typeof jobTable.$inferInsert> = {}) {
    dbh.db
      .insert(jobTable)
      .values({
        id,
        type: 'agent.task',
        scheduleId: taskId,
        status: 'completed',
        queue: 'agent:owner',
        scheduledAt: 1000,
        createdAt: 1000,
        finishedAt: 2000,
        input: { agentId: 'owner', prompt: 'Summarize', timeoutMinutes: 2, reuseRevision: 0 },
        ...values
      })
      .run()
  }
  /** Bring audit records in line with the seeded job rows, as startup reconciliation does. */
  function reconcileRuns() {
    dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
  }
  function record(taskId: string, id: string, values: Partial<typeof agentTaskRunTable.$inferInsert> = {}) {
    dbh.db
      .insert(agentTaskRunTable)
      .values({
        id,
        taskId,
        agentId: 'owner',
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: 1000,
        finishedAt: 2000,
        ...values
      })
      .run()
  }

  it('filters business visibility before paging and binds cursors to normalized filters', () => {
    const a = task('a')
    const b = task('b')
    task('missing', 'secret', 'missing')
    task('trashed', 'secret', 'other')
    jobScheduleService.update(a.id, { enabled: false })
    jobScheduleService.update(b.id, { enabled: false })
    dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, 'other')).run()
    dbh.db.update(jobScheduleTable).set({ createdAt: 1000 }).run()
    const first = listTasks({ agentId: 'owner', statuses: ['paused', 'active'], limit: 1 })
    const second = listTasks({
      agentId: 'owner',
      statuses: ['active', 'paused', 'paused'],
      limit: 1,
      cursor: first.nextCursor!
    })
    expect([...first.items, ...second.items].map((item) => item.taskId)).toEqual([a.id, b.id].sort().reverse())
    expect(second.nextCursor).toBeNull()
    expect(listTasks({ agentId: 'missing' })).toEqual({ items: [], nextCursor: null })
    expect(() => listTasks({ statuses: ['paused'], cursor: first.nextCursor! })).toThrow('Invalid task page cursor')
    expect(() => listTaskRuns({ taskId: a.id, cursor: first.nextCursor! })).toThrow('Invalid task page cursor')
    expect(() => listTasks({ cursor: 'garbage' })).toThrow('Invalid task page cursor')
  })

  // Catches an unbound conversation dropping out of its task's remote list (the remote protocol README promise).
  it('paginates task conversations after Job cleanup and unbinding without leaking other tasks or hidden sessions', () => {
    const source = task('session history')
    const otherTask = task('other task')
    const create = (name: string, agentId = 'owner', type: 'conversation' | 'background' = 'conversation') =>
      agentSessionService.create({ agentId, name, workspace: { type: 'system' } }, type)
    const pinned = create('pinned')
    const secondPin = create('second pin')
    const fresh = create('fresh')
    const reused = create('reused')
    const trashed = create('trashed')
    const background = create('background', 'owner', 'background')
    const foreign = create('foreign', 'other')
    const unrelated = create('other task')
    dbh.db.update(agentSessionTable).set({ taskId: source.id }).where(eq(agentSessionTable.id, background.id)).run()
    dbh.db.transaction((tx) => {
      for (const session of [pinned, secondPin, fresh, trashed, foreign]) {
        agentTaskConversationService.linkTx(tx, source.id, session.id)
      }
      agentTaskConversationService.bindTx(tx, source.id, reused.id)
      agentTaskConversationService.linkTx(tx, source.id, reused.id)
      agentTaskConversationService.linkTx(tx, otherTask.id, unrelated.id)
    })
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, trashed.id)).run()
    dbh.db
      .insert(pinTable)
      .values(
        [unrelated, background, foreign, trashed, pinned, secondPin].map((session, i) => ({
          entityType: 'session' as const,
          entityId: session.id,
          orderKey: `a${i}`
        }))
      )
      .run()
    run(source.id, 'collected', { metadata: { sessionId: fresh.id } })
    dbh.db.delete(jobTable).run()
    expect(listTaskRuns({ taskId: source.id }).items).toEqual([])

    const found: string[] = []
    let cursor: string | undefined
    do {
      const page = listSessions({ taskId: source.id, limit: 1, cursor })
      found.push(...page.items.map((session) => session.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(found.slice(0, 2)).toEqual([pinned.id, secondPin.id])
    expect(found).toHaveLength(4)
    expect(new Set(found)).toEqual(new Set([pinned.id, secondPin.id, fresh.id, reused.id]))
    dbh.db.transaction((tx) => agentSessionService.clearTaskScheduleTx(tx, source.id))
    expect(new Set(listSessions({ taskId: source.id }).items.map((session) => session.id))).toEqual(new Set(found))
    expect(
      listSessions({ taskId: source.id, agentId: 'owner', workspaceId: fresh.workspaceId }).items.map(
        (session) => session.id
      )
    ).toEqual([fresh.id])
    expect(listSessions({ taskId: source.id, agentId: 'other' })).toEqual({ items: [], nextCursor: null })
    expect(listSessions({ taskId: source.id, workspaceId: 'missing' })).toEqual({ items: [], nextCursor: null })
    expect(listSessions({ taskId: 'missing' })).toEqual({ items: [], nextCursor: null })
    dbh.db.update(jobScheduleTable).set({ type: 'other.job' }).where(eq(jobScheduleTable.id, source.id)).run()
    expect(listSessions({ taskId: source.id })).toEqual({ items: [], nextCursor: null })
    dbh.db.update(jobScheduleTable).set({ type: 'agent.task' }).where(eq(jobScheduleTable.id, source.id)).run()
    dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, 'owner')).run()
    expect(listSessions({ taskId: source.id })).toEqual({ items: [], nextCursor: null })
  })

  it('exposes the current schedule and business update time in both list and detail', () => {
    const source = task('schedule')
    expect(listTasks({}).items[0].trigger).toEqual({ kind: 'interval', ms: 60_000 })
    jobScheduleService.update(source.id, {
      trigger: { kind: 'cron', exprs: ['0 9 * * *', '30 18 * * *'], timezone: 'Asia/Shanghai', limit: 3 }
    })
    dbh.db.update(jobScheduleTable).set({ updatedAt: 2000 }).where(eq(jobScheduleTable.id, source.id)).run()
    // The wire format holds one expression: a multi-rule task projects its first rule.
    const trigger = { kind: 'cron', expr: '0 9 * * *', timezone: 'Asia/Shanghai', limit: 3 }
    const expected = { taskId: source.id, trigger, updatedAt: '1970-01-01T00:00:02.000Z' }
    expect(listTasks({}).items[0]).toMatchObject(expected)
    expect(getTask(source.id)).toMatchObject(expected)
    taskMethods['agent.tasks.list'].result.parse(listTasks({}))
  })

  it('advances by the number actually returned when the byte budget shortens task pages', () => {
    const ids = Array.from({ length: 100 }, (_, i) => task(`${'界'.repeat(195)}${i}`).id)
    const found: string[] = []
    let cursor: string | undefined
    do {
      const page = listTasks({ limit: 100, cursor })
      taskMethods['agent.tasks.list'].result.parse(page)
      expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThanOrEqual(PAGE_ITEM_BYTES + 2)
      found.push(...page.items.map((item) => item.taskId))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(found).toHaveLength(ids.length)
    expect(new Set(found)).toEqual(new Set(ids))
  })

  it('round-trips UTF-8 prompt chunks and expires old references even within the same millisecond', () => {
    const prompt = '你好🚀'.repeat(2048)
    const source = task('long prompt', prompt)
    const detail = getTask(source.id)
    taskMethods['agent.tasks.get'].result.parse({ task: detail })
    if (!('ref' in detail.prompt)) throw new Error('Long prompt must use a reference')
    const ref = detail.prompt.ref
    const chunks: Buffer[] = []
    let offset = '0'
    for (;;) {
      const part = readTaskContent({
        taskId: source.id,
        contentId: ref.contentId,
        revision: ref.revision,
        offset,
        maxBytes: 1023
      })
      taskMethods['agent.tasks.content.read'].result.parse(part)
      chunks.push(Buffer.from(part.dataBase64, 'base64'))
      expect(part.sha256).toBe(ref.sha256)
      offset = part.nextOffset
      if (part.eof) break
    }
    expect(Buffer.concat(chunks).toString('utf8')).toBe(prompt)
    expect(sha256(Buffer.concat(chunks))).toBe(ref.sha256)
    expect(offset).toBe(ref.byteLength)
    const read = { taskId: source.id, contentId: ref.contentId, revision: ref.revision, offset: '0', maxBytes: 1023 }
    expect(() => readTaskContent({ ...read, offset: '9999999999999999999999' })).toThrow(
      'Offset exceeds content length'
    )
    dbh.db
      .update(jobScheduleTable)
      .set({
        jobInputTemplate: {
          agentId: 'owner',
          prompt: `${prompt}!`,
          timeoutMinutes: 2,
          workspace: { type: 'system' }
        }
      })
      .where(eq(jobScheduleTable.id, source.id))
      .run()
    expect(() => readTaskContent(read)).toThrow('Task prompt changed')
    expect(getTask(source.id).prompt).not.toEqual(detail.prompt)
    expect(getTask(task('inline', 'x'.repeat(4096)).id).prompt).toEqual({ text: 'x'.repeat(4096) })
  })

  it('bounds summaries at Unicode boundaries and never serializes run output', () => {
    const source = task('summaries')
    record(source.id, 'long', { summary: `${'x'.repeat(198)}🚀tail` })
    record(source.id, 'split', { summary: `${'x'.repeat(199)}🚀tail` })
    record(source.id, 'malformed', { summary: 'old\uD83Dtext' })
    record(source.id, 'skip-reason', { status: 'skipped', reason: 'Skipped (session busy)' })
    run(source.id, 'raw', { output: { kind: 'executed', result: 'legacy reply', other: 'private' } })
    record(source.id, 'absent')
    reconcileRuns()
    expect(getTaskRun(source.id, 'long').summary).toBe(`${'x'.repeat(198)}🚀`)
    expect(getTaskRun(source.id, 'split').summary).toBe('x'.repeat(199))
    expect(getTaskRun(source.id, 'malformed').summary).toBe('old\uFFFDtext')
    expect(getTaskRun(source.id, 'skip-reason').summary).toBe('Skipped (session busy)')
    expect(getTaskRun(source.id, 'raw').summary).toBe('legacy reply')
    expect(getTaskRun(source.id, 'absent').summary).toBeNull()
    const page = listTaskRuns({ taskId: source.id })
    taskMethods['agent.tasks.runs.list'].result.parse(page)
    expect(JSON.stringify(page)).not.toContain('private')
  })

  // Catches an audit status the published schema lacks reaching remote clients unmapped.
  it('maps audit-only statuses onto published run states and keeps missed fires out', () => {
    const source = task('audit statuses')
    record(source.id, 'coalesced', { status: 'coalesced', reasonCode: 'previous-run-active', reason: 'Still running' })
    record(source.id, 'interrupted', { status: 'interrupted', reason: 'Task interrupted' })
    record(source.id, 'missed', { trigger: 'missed', status: 'missed', missedCount: 2, finishedAt: null })
    expect(getTaskRun(source.id, 'coalesced')).toMatchObject({
      status: 'completed',
      outcome: 'skipped',
      summary: 'Still running'
    })
    expect(getTaskRun(source.id, 'interrupted')).toMatchObject({ status: 'failed', failure: { retryable: false } })
    expect(() => getTaskRun(source.id, 'missed')).toThrow('Resource not found')
    const page = listTaskRuns({ taskId: source.id })
    expect(page.items.map((item) => item.runId)).toEqual(['interrupted', 'coalesced'])
    taskMethods['agent.tasks.runs.list'].result.parse(page)
  })

  // Catches a projection that reports every failure as final, though a provider outage is worth retrying.
  it('reports handler failures and timeouts as retryable and other failures as final', () => {
    const source = task('retryable')
    record(source.id, 'threw', { status: 'failed', reasonCode: 'JOB_HANDLER_THREW', reason: '503 Service Unavailable' })
    record(source.id, 'timed-out', { status: 'failed', reasonCode: 'timeout', reason: 'Timed out' })
    record(source.id, 'lost', { status: 'interrupted', reasonCode: 'job-lost', reason: 'Task interrupted' })
    expect(getTaskRun(source.id, 'threw')).toMatchObject({ status: 'failed', failure: { retryable: true } })
    expect(getTaskRun(source.id, 'timed-out')).toMatchObject({ status: 'failed', failure: { retryable: true } })
    expect(getTaskRun(source.id, 'lost')).toMatchObject({ status: 'failed', failure: { retryable: false } })
  })

  // Catches a run that points remote clients at its hidden run session instead of the conversation holding its report.
  it('points a run with a delivered report at the conversation that received it', () => {
    const source = task('reported')
    const runSession = agentSessionService.create(
      { agentId: 'owner', name: 'run', workspace: { type: 'system' } },
      'background',
      source.id
    )
    const conversation = agentSessionService.create({ agentId: 'owner', name: 'report', workspace: { type: 'system' } })
    run(source.id, 'reported', { metadata: { sessionId: runSession.id } })
    reconcileRuns()
    dbh.db
      .update(agentTaskRunTable)
      .set({ report: 'relayed', reportSessionId: conversation.id })
      .where(eq(agentTaskRunTable.id, 'reported'))
      .run()

    expect(getTaskRun(source.id, 'reported').resultLocation).toEqual({ kind: 'session', sessionId: conversation.id })
  })

  // Catches a run whose report conversation was deleted reading as a run that never had a result.
  it('reports the result of a run whose report conversation is gone as unavailable', () => {
    const source = task('report-gone')
    run(source.id, 'report-gone')
    reconcileRuns()
    dbh.db
      .update(agentTaskRunTable)
      .set({ report: 'relayed', reportSessionId: null })
      .where(eq(agentTaskRunTable.id, 'report-gone'))
      .run()

    expect(getTaskRun(source.id, 'report-gone').resultLocation).toEqual({ kind: 'unavailable' })
  })

  it('projects actual run states and verifies saved and legacy result locations against the owning Agent', () => {
    const source = task('runs')
    const readable = agentSessionService.create({ agentId: 'owner', name: 'result', workspace: { type: 'system' } })
    const background = agentSessionService.create(
      { agentId: 'owner', name: 'hidden', workspace: { type: 'system' } },
      'background'
    )
    const foreign = agentSessionService.create({ agentId: 'other', name: 'foreign', workspace: { type: 'system' } })
    run(source.id, 'running', {
      status: 'running',
      startedAt: 1500,
      finishedAt: null,
      metadata: { sessionId: readable.id }
    })
    run(source.id, 'delayed', { status: 'delayed', finishedAt: null, attempt: 2, cancelRequested: false })
    run(source.id, 'legacy', { output: { sessionId: readable.id, result: 'legacy', kind: 'executed' } })
    run(source.id, 'skipped', { output: { kind: 'skipped', result: 'done' } })
    run(source.id, 'unknown', { output: { result: 'skipped is only text' } })
    run(source.id, 'foreign', { metadata: { sessionId: foreign.id }, output: { sessionId: readable.id } })
    run(source.id, 'background', { metadata: { sessionId: background.id } })
    run(source.id, 'failed', {
      status: 'failed',
      error: {
        code: 'E',
        message: 'Failure in /Users/private/secret.txt',
        retryable: false,
        params: { token: 'secret' }
      }
    })
    reconcileRuns()
    // A stop requested after startup reconciliation; one requested before it settles there as cancelled.
    dbh.db
      .update(jobTable)
      .set({ cancelRequested: true, cancelRequestedAt: 1800 })
      .where(eq(jobTable.id, 'running'))
      .run()
    expect(getTaskRun(source.id, 'running')).toMatchObject({
      status: 'running',
      cancelRequested: true,
      startedAt: new Date(1500).toISOString(),
      resultLocation: { kind: 'session', sessionId: readable.id }
    })
    expect(getTaskRun(source.id, 'delayed')).toMatchObject({
      status: 'queued',
      startedAt: null,
      resultLocation: { kind: 'none' }
    })
    expect(getTaskRun(source.id, 'legacy')).toMatchObject({
      outcome: 'executed',
      resultLocation: { kind: 'session', sessionId: readable.id }
    })
    expect(getTaskRun(source.id, 'skipped')).toMatchObject({ outcome: 'skipped', summary: 'done', startedAt: null })
    expect(getTaskRun(source.id, 'unknown')).toMatchObject({ outcome: 'executed', summary: 'skipped is only text' })
    for (const id of ['foreign', 'background'])
      expect(getTaskRun(source.id, id).resultLocation).toEqual({ kind: 'unavailable' })
    const failed = getTaskRun(source.id, 'failed')
    expect(failed).toMatchObject({ status: 'failed', startedAt: null, failure: { retryable: false } })
    expect(JSON.stringify(failed)).not.toMatch(/secret|params|input|output/)
    const first = listTaskRuns({ taskId: source.id, limit: 5 })
    const second = listTaskRuns({ taskId: source.id, limit: 5, cursor: first.nextCursor! })
    expect([...first.items, ...second.items].map((item) => item.runId)).toEqual([
      'unknown',
      'skipped',
      'running',
      'legacy',
      'foreign',
      'failed',
      'delayed',
      'background'
    ])
    taskMethods['agent.tasks.runs.list'].result.parse(first)
    taskMethods['agent.tasks.runs.list'].result.parse(second)
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, readable.id)).run()
    expect(agentTaskService.getTaskRun(source.id, 'legacy').resultLocation).toEqual({ kind: 'unavailable' })
    expect(() => getTaskRun(task('unrelated').id, 'running')).toThrow('Resource not found')
  })
})
