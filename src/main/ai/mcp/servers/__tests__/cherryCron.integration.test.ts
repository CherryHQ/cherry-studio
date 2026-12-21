import '@data/services/AgentSessionMessageService'
import type { Client } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable } from '@data/db/schemas/job'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService, writeCircuitBreakerPaused } from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { AgentJobsService } from '@main/ai/agents/AgentJobsService'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'

import { registerAutonomyTools } from '../cherryAutonomyTools'

vi.mock('@main/ai/agents/runAgentTask', () => ({ runAgentTask: vi.fn(async () => ({})) }))

const AGENT_ID = 'cron-owner'
const OTHER_AGENT_ID = 'cron-other'
const CHANNEL_ID = 'cron-channel'
const FUTURE_TIME = Date.now() + 3_600_000

type Result = { isError?: boolean; content: Array<{ type: string; text?: string }> }
const clients: Client[] = []

async function createTools(agentId = AGENT_ID, channelIds: string[] = [], sessionId = 'cron-session') {
  const client = await connectMcpTestClient(() => {
    const server = new McpServer({ name: 'cherry-tools', version: '1.0.0' })
    registerAutonomyTools(server, {
      agentId,
      sessionId,
      workspaceSource: { type: 'system' },
      workspacePath: '/tmp/cherry-cron-test',
      trustedNotifyChannels: channelIds.map((id) => ({ id, type: 'telegram' })),
      allowAnyOwnedNotifyChannel: false
    })
    return server
  })
  clients.push(client)
  return {
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args }) as Promise<Result>,
    listTools: () => client.listTools()
  }
}

function resultText(result: Result): string {
  return result.content.flatMap((item) => (item.type === 'text' ? [item.text ?? ''] : [])).join('\n')
}

describe('cron tool persisted task contract', () => {
  const dbh = setupTestDatabase()
  let scheduler: SchedulerService
  let jobs: JobManager
  let tasks: AgentJobsService
  const getInteractionState = vi.fn()

  beforeEach(async () => {
    BaseService.resetInstances()
    scheduler = new SchedulerService()
    jobs = new JobManager()
    tasks = new AgentJobsService()
    getInteractionState.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
    MockApplicationUtils.setService('SchedulerService', scheduler)
    MockApplicationUtils.setService('JobManager', jobs)
    MockApplicationUtils.setService('AgentJobsService', tasks)
    MockApplicationUtils.setService('AgentSessionRuntimeService', { getInteractionState })
    await scheduler._doInit()
    await jobs._doInit()
    jobs.registerHandler('agent.task', { recovery: 'abandon', execute: async () => ({}) })
    dbh.db
      .insert(agentTable)
      .values(
        [AGENT_ID, OTHER_AGENT_ID].map((id) => ({
          id,
          type: 'claude-code' as const,
          name: id,
          instructions: '',
          orderKey: id
        }))
      )
      .run()
    dbh.db
      .insert(agentChannelTable)
      .values({
        id: CHANNEL_ID,
        type: 'telegram',
        name: 'Reports',
        agentId: AGENT_ID,
        workspace: { type: 'system' },
        config: {}
      })
      .run()
  })

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
    await jobs._doStop()
    await scheduler._doStop()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  function createTask(overrides = {}) {
    return tasks.createTask(AGENT_ID, {
      name: 'daily-report',
      prompt: 'Old instructions',
      trigger: { kind: 'interval', ms: 3_600_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 10,
      reuseSession: true,
      channelIds: [CHANNEL_ID],
      ...overrides
    })
  }

  it.each([
    ['add', { timeoutMinutes: 15 }, 'timeoutMinutes'],
    ['update', { prompt: 'v2'.repeat(1536) }, 'prompt'],
    ['update', { prompt: 'v2'.repeat(4096), message: 'Valid new instructions' }, 'prompt'],
    ['update', { timeoutMinutes: 15, timeout_minutes: 20 }, 'timeoutMinutes']
  ])('rejects unknown keys on %s without changing saved tasks (%s)', async (action, patch, invalidKey) => {
    const task = createTask()
    const before = dbh.db.select().from(jobScheduleTable).all()
    const args =
      action === 'add'
        ? { action, name: 'new-task', message: 'New instructions', every: '1h', ...patch }
        : { action, id: task.id, ...patch }
    const result = await (await createTools()).call('cron', args)

    expect.soft(result.isError, resultText(result)).toBe(true)
    expect.soft(resultText(result)).toContain(invalidKey)
    expect(dbh.db.select().from(jobScheduleTable).all()).toEqual(before)
  })

  it('persists message and timeout_minutes on add and update with large instructions', async () => {
    const { call } = await createTools()
    const added = await call('cron', {
      action: 'add',
      name: 'new-task',
      message: 'v1'.repeat(1536),
      every: '1h',
      timeout_minutes: 15
    })
    expect(added.isError, resultText(added)).not.toBe(true)
    const list = await call('cron', { action: 'list' })
    const task = JSON.parse(resultText(list)).find((item: { name: string }) => item.name === 'new-task')
    expect(agentTaskService.getTask(AGENT_ID, task.id)).toMatchObject({
      prompt: 'v1'.repeat(1536),
      timeoutMinutes: 15
    })

    const message = 'v2'.repeat(4096)
    const updated = await call('cron', { action: 'update', id: task.id, message, timeout_minutes: 20 })
    expect(updated.isError, resultText(updated)).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, task.id)).toMatchObject({ prompt: message, timeoutMinutes: 20 })
    expect(resultText(updated)).toContain(message)
  })

  it('advertises update, pause, resume, runs and reuse_session to the Agent', async () => {
    const { tools } = await (await createTools()).listTools()
    const schema = tools.find((tool) => tool.name === 'cron')!.inputSchema
    expect(schema.properties?.action).toMatchObject({
      enum: ['add', 'update', 'list', 'remove', 'pause', 'resume', 'runs']
    })
    expect(schema.properties?.reuse_session).toMatchObject({ type: 'boolean' })
  })

  it('keeps schedules unchanged on a channel turn and accepts an authorized follow-up update', async () => {
    const task = createTask()
    const before = dbh.db.select().from(jobScheduleTable).all()
    const { call } = await createTools()
    getInteractionState.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
    const update = { action: 'update', id: task.id, message: 'Edit workspace files' }
    for (const args of [
      { action: 'add', name: 'follow-up', message: 'Edit workspace files', every: '1h' },
      update,
      { action: 'remove', id: task.id }
    ]) {
      const result = await call('cron', args)
      expect.soft(result.isError, args.action).toBe(true)
      expect.soft(resultText(result)).toContain('cannot create, update, pause, resume, or remove scheduled tasks')
      expect.soft(dbh.db.select().from(jobScheduleTable).all()).toEqual(before)
    }
    const list = await call('cron', { action: 'list' })
    expect(resultText(list)).toContain(task.name)

    getInteractionState.mockReturnValue({
      currentTurn: 'headless',
      userResponse: 'unavailable',
      autoApproveHeadlessTools: true
    })
    const result = await call('cron', update)
    expect(result.isError, resultText(result)).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.prompt).toBe(update.message)
  })

  it('updates the prompt in place while preserving the schedule, workspace, timeout, reuse and recipients', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/cherry-cron-saved-workspace')
    const source = { type: 'user' as const, workspaceId: workspace.id }
    const task = createTask({ workspace: source })
    const session = agentSessionService.create({ agentId: AGENT_ID, name: 'Recurring report', workspace: source })
    expect(
      tasks.bindTaskSessionReuse({
        scheduleId: task.id,
        sessionId: session.id,
        agentId: AGENT_ID,
        workspace: source,
        reuseRevision: 0
      })
    ).toBe(true)
    const before = jobScheduleService.getById(task.id)!
    const result = await (
      await createTools()
    ).call('cron', { action: 'update', id: task.id, message: 'New instructions' })
    expect(result.isError, resultText(result)).not.toBe(true)
    expect(resultText(result)).toContain('Job updated:')
    expect(agentTaskService.getTask(AGENT_ID, task.id)).toMatchObject({
      id: task.id,
      name: task.name,
      prompt: 'New instructions',
      trigger: task.trigger,
      workspace: source,
      timeoutMinutes: 10,
      reuseSession: true,
      reuseSessionId: session.id,
      channelIds: [CHANNEL_ID]
    })
    expect(jobScheduleService.getById(task.id)).toMatchObject({
      id: task.id,
      trigger: before.trigger,
      nextRun: before.nextRun,
      metadata: before.metadata
    })
    expect(agentTaskService.listTasks(AGENT_ID).tasks).toHaveLength(1)
  })

  it.each([true, false, undefined])('persists reuse_session=%s on add', async (reuseSession) => {
    const result = await (
      await createTools()
    ).call('cron', {
      action: 'add',
      name: 'reuse-option',
      message: 'Run report',
      every: '1h',
      reuse_session: reuseSession
    })
    expect(result.isError, resultText(result)).not.toBe(true)
    expect(agentTaskService.listTasks(AGENT_ID).tasks).toMatchObject([
      { name: 'reuse-option', prompt: 'Run report', reuseSession: reuseSession !== false }
    ])
  })

  // #21190: a task the Agent creates from a conversation reports back to that conversation, by default.
  it('binds the calling conversation on add, also when another task binds it', async () => {
    const texts = new Map<string, string>()
    const add = async (sessionId: string, name: string, reuse?: boolean) => {
      const result = await (
        await createTools(AGENT_ID, [], sessionId)
      ).call('cron', { action: 'add', name, message: 'Run report', every: '1h', reuse_session: reuse })
      expect(result.isError, resultText(result)).not.toBe(true)
      texts.set(name, resultText(result))
      return agentTaskService.listTasks(AGENT_ID).tasks.find((task) => task.name === name)!
    }
    const conversation = agentSessionService.create({
      agentId: AGENT_ID,
      name: 'Planning',
      workspace: { type: 'system' }
    })

    expect(await add(conversation.id, 'first')).toMatchObject({ reuseSession: true, reuseSessionId: conversation.id })
    expect(await add(conversation.id, 'second', true)).toMatchObject({
      reuseSession: true,
      reuseSessionId: conversation.id
    })
    expect(texts.get('first')).not.toContain('Note:')
    expect(texts.get('second')).not.toContain('Note:')
    expect(agentTaskService.listTasks(AGENT_ID).tasks.find((task) => task.name === 'first')?.reuseSessionId).toBe(
      conversation.id
    )
  })

  // The Agent offers "send the results here"; turning reuse on must bind this conversation, not just flip the flag.
  it('binds the calling conversation when update asks for results, also when another task binds it', async () => {
    const conversation = (name: string) =>
      agentSessionService.create({ agentId: AGENT_ID, name, workspace: { type: 'system' } })
    const update = async (sessionId: string, id: string) => {
      const result = await (
        await createTools(AGENT_ID, [], sessionId)
      ).call('cron', { action: 'update', id, reuse_session: true })
      expect(result.isError, resultText(result)).not.toBe(true)
      return { task: agentTaskService.getTask(AGENT_ID, id), text: resultText(result) }
    }
    const task = createTask()
    const first = conversation('Digest')
    const second = conversation('Moved digest')
    const busy = conversation('Vitamins')
    await (
      await createTools(AGENT_ID, [], busy.id)
    ).call('cron', {
      action: 'add',
      name: 'vitamins',
      message: 'Remind me',
      every: '1d'
    })

    const bound = await update(first.id, task.id)
    expect(bound.task?.reuseSessionId).toBe(first.id)
    expect(bound.text).not.toContain('Note:')
    expect((await update(second.id, task.id)).task?.reuseSessionId).toBe(second.id)

    const shared = await update(busy.id, task.id)
    expect(shared.task?.reuseSessionId).toBe(busy.id)
    expect(shared.text).not.toContain('Note:')
  })

  it("binds a conversation the Agent names, also one another task binds, but never another Agent's", async () => {
    const conversation = (name: string, agentId = AGENT_ID) =>
      agentSessionService.create({ agentId, name, workspace: { type: 'system' } })
    const tools = await createTools()
    const call = (args: Record<string, unknown>) => tools.call('cron', args)
    const target = conversation('Digest')
    const moved = conversation('Moved digest')

    const added = await call({
      action: 'add',
      name: 'digest',
      message: 'Summarize',
      every: '1d',
      session_id: target.id
    })
    expect(resultText(added)).not.toContain('Note:')
    const task = agentTaskService.listTasks(AGENT_ID).tasks.find((item) => item.name === 'digest')!
    expect(task).toMatchObject({ reuseSession: true, reuseSessionId: target.id })

    await call({ action: 'update', id: task.id, session_id: moved.id })
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.reuseSessionId).toBe(moved.id)

    const foreign = await call({ action: 'update', id: task.id, session_id: conversation('Theirs', OTHER_AGENT_ID).id })
    expect(foreign.isError).toBe(true)
    expect(resultText(foreign)).toContain('Conversation not found')
    const other = createTask({ name: 'other', channelIds: [] })
    const shared = await call({ action: 'update', id: other.id, session_id: moved.id })
    expect(shared.isError, resultText(shared)).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, other.id)?.reuseSessionId).toBe(moved.id)
    expect((await call({ action: 'update', id: task.id, session_id: target.id, reuse_session: false })).isError).toBe(
      true
    )
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.reuseSessionId).toBe(moved.id)
  })

  it('can toggle reuse without replacing the task or changing its prompt', async () => {
    const task = createTask()
    for (const enabled of [false, true]) {
      const result = await (await createTools()).call('cron', { action: 'update', id: task.id, reuse_session: enabled })
      expect(result.isError, resultText(result)).not.toBe(true)
      expect(agentTaskService.getTask(AGENT_ID, task.id)).toMatchObject({
        id: task.id,
        prompt: task.prompt,
        reuseSession: enabled
      })
    }
  })

  it.each([
    { cron: '0 9 * * 1-5', trigger: { kind: 'cron', exprs: ['0 9 * * 1-5'] } },
    { every: '1h30m', trigger: { kind: 'interval', ms: 5_400_000 } },
    { at: new Date(FUTURE_TIME).toISOString(), trigger: { kind: 'once', at: FUTURE_TIME } }
  ])('updates a schedule using $trigger.kind', async ({ trigger, ...schedule }) => {
    const task = createTask()
    const result = await (
      await createTools()
    ).call('cron', {
      action: 'update',
      id: task.id,
      name: 'renamed',
      timeout_minutes: 20,
      ...schedule
    })
    expect(result.isError, resultText(result)).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, task.id)).toMatchObject({ name: 'renamed', trigger, timeoutMinutes: 20 })
  })

  it('keeps several cron expressions on one task, lists them, and replaces them as a list', async () => {
    const tools = await createTools()
    const added = await tools.call('cron', {
      action: 'add',
      name: 'twice-daily',
      message: 'Run report',
      cron: ['0 9 * * *', '30 18 * * *']
    })
    expect(added.isError, resultText(added)).not.toBe(true)
    const [task] = agentTaskService.listTasks(AGENT_ID).tasks.filter(({ name }) => name === 'twice-daily')
    expect(task.trigger).toEqual({ kind: 'cron', exprs: ['0 9 * * *', '30 18 * * *'] })
    expect(resultText(await tools.call('cron', { action: 'list' }))).toContain('30 18 * * *')

    const updated = await tools.call('cron', { action: 'update', id: task.id, cron: ['0 10 * * *'] })
    expect(updated.isError, resultText(updated)).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.trigger).toEqual({ kind: 'cron', exprs: ['0 10 * * *'] })
  })

  it('clears notification subscriptions only when an empty array is supplied', async () => {
    const task = createTask()
    const tools = await createTools(AGENT_ID, [CHANNEL_ID])
    const result = await tools.call('cron', { action: 'update', id: task.id, channel_ids: [] })
    expect(result.isError, resultText(result)).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.channelIds).toEqual([])
    const restored = await tools.call('cron', { action: 'update', id: task.id, channel_ids: [CHANNEL_ID] })
    expect(restored.isError).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.channelIds).toEqual([CHANNEL_ID])
  })

  it('supports an explicit unlimited timeout', async () => {
    const task = createTask()
    const result = await (await createTools()).call('cron', { action: 'update', id: task.id, timeout_minutes: null })
    expect(result.isError, resultText(result)).not.toBe(true)
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.timeoutMinutes).toBe(0)
  })

  // AC14: catches an Agent reading another Agent's runs, or a paused job that hides why it paused.
  it("lets an Agent read its own job's runs and pause reason, and nothing of another Agent's", async () => {
    const task = createTask()
    jobScheduleService.update(task.id, {
      enabled: false,
      metadata: writeCircuitBreakerPaused(jobScheduleService.getById(task.id)!.metadata, true)
    })
    const run = { taskId: task.id, agentId: AGENT_ID, trigger: 'schedule' as const }
    dbh.db
      .insert(agentTaskRunTable)
      .values([
        { ...run, id: 'failed-run', status: 'failed', reason: 'Model quota exhausted', scheduledAt: 3000 },
        { ...run, id: 'missed-run', trigger: 'missed', status: 'missed', missedCount: 3, scheduledAt: 2000 },
        { ...run, id: 'before-move', agentId: OTHER_AGENT_ID, status: 'completed', scheduledAt: 1000 }
      ])
      .run()
    const owner = await createTools()
    const read = async (args: Record<string, unknown>) => JSON.parse(resultText(await owner.call('cron', args)))

    expect(await read({ action: 'list' })).toMatchObject([
      { id: task.id, status: 'paused', pauseReason: 'circuit-breaker' }
    ])
    expect(await read({ action: 'runs', id: task.id })).toMatchObject({
      runs: [
        { id: 'failed-run', status: 'failed', reason: 'Model quota exhausted' },
        { id: 'missed-run', status: 'missed', missedCount: 3 }
      ],
      next_cursor: null
    })
    expect((await read({ action: 'runs', id: task.id, status: ['missed'] })).runs).toMatchObject([{ id: 'missed-run' }])
    const foreign = await (await createTools(OTHER_AGENT_ID)).call('cron', { action: 'runs', id: task.id })
    expect(foreign.isError).toBe(true)
    expect(resultText(foreign)).toContain('not found')
  })

  it("pauses and resumes the Agent's own job in place, and not another Agent's", async () => {
    const task = createTask()
    const owner = await createTools()
    const list = async () => JSON.parse(resultText(await owner.call('cron', { action: 'list' })))

    expect(resultText(await owner.call('cron', { action: 'pause', id: task.id }))).toMatch(/^Job paused:/)
    expect(jobScheduleService.getById(task.id)?.enabled).toBe(false)
    expect(await list()).toMatchObject([{ id: task.id, status: 'paused', pauseReason: 'user' }])

    const foreign = await createTools(OTHER_AGENT_ID)
    const foreignResume = await foreign.call('cron', { action: 'resume', id: task.id })
    expect(foreignResume.isError).toBe(true)
    expect(resultText(foreignResume)).toContain('not found')
    expect(jobScheduleService.getById(task.id)?.enabled).toBe(false)

    expect(resultText(await owner.call('cron', { action: 'resume', id: task.id }))).toMatch(/^Job resumed:/)
    expect(jobScheduleService.getById(task.id)?.enabled).toBe(true)
    expect(await list()).toMatchObject([{ id: task.id, status: 'active', prompt: task.prompt }])

    const foreignPause = await foreign.call('cron', { action: 'pause', id: task.id })
    expect(foreignPause.isError).toBe(true)
    expect(jobScheduleService.getById(task.id)?.enabled).toBe(true)
  })

  it('refuses to resume a job that has no schedule left to resume', async () => {
    const missed = createTask()
    jobScheduleService.update(missed.id, {
      enabled: false,
      metadata: { ...jobScheduleService.getById(missed.id)!.metadata, missed: { reason: 'agent_archived', at: 1 } }
    })
    const completed = createTask({ name: 'one-time', trigger: { kind: 'once', at: FUTURE_TIME } })
    jobScheduleService.update(completed.id, { enabled: false, trigger: { kind: 'once', at: 1000 } })
    jobScheduleService.markFired(completed.id, 2000, null)
    const { call } = await createTools()

    const resumeMissed = await call('cron', { action: 'resume', id: missed.id })
    expect(resumeMissed.isError).toBe(true)
    expect(resultText(resumeMissed)).toContain('Give it a new schedule with update')
    const resumeCompleted = await call('cron', { action: 'resume', id: completed.id })
    expect(resumeCompleted.isError).toBe(true)
    expect(resultText(resumeCompleted)).toContain('cannot resume')
    expect(jobScheduleService.getById(missed.id)?.enabled).toBe(false)
    expect(jobScheduleService.getById(completed.id)?.enabled).toBe(false)
  })

  it('rejects foreign task ids without changing the task', async () => {
    const task = createTask()
    const result = await (
      await createTools(OTHER_AGENT_ID)
    ).call('cron', {
      action: 'update',
      id: task.id,
      message: 'Hijacked'
    })
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('not found')
    expect(agentTaskService.getTask(AGENT_ID, task.id)).toEqual(task)
  })

  it.each([
    { id: undefined, message: 'Changed' },
    { id: 'missing-task', message: 'Changed' },
    { cron: '* * * * *', every: '1h' },
    { cron: [] },
    { cron: ['0 9 * * *', '0 9 * * *'] },
    { cron: ['0 9 * * *', '0 0 31 2 *'] },
    { at: 'invalid-date' },
    { reuse_session: 'false' },
    { message: '' },
    { timeout_minutes: -1 },
    { channel_ids: null },
    { channel_ids: [CHANNEL_ID] }
  ])('rejects invalid or unauthorized updates atomically: %j', async (patch) => {
    const task = createTask()
    const before = jobScheduleService.getById(task.id)
    const result = await (await createTools()).call('cron', { action: 'update', id: task.id, ...patch })
    expect(result.isError).toBe(true)
    expect(jobScheduleService.getById(task.id)).toEqual(before)
    expect(agentTaskService.getTask(AGENT_ID, task.id)?.channelIds).toEqual([CHANNEL_ID])
  })

  it.each(['add', 'update'])(
    'explains a hidden disabled task name conflict on %s and preserves both tasks',
    async (action) => {
      const occupied = createTask()
      await tasks.pauseTask(AGENT_ID, occupied.id)
      const ownTask = tasks.createTask(OTHER_AGENT_ID, {
        name: 'other-report',
        prompt: 'Keep this',
        trigger: { kind: 'interval', ms: 3_600_000 },
        workspace: { type: 'system' }
      })
      const tools = await createTools(OTHER_AGENT_ID)
      const listed = resultText(await tools.call('cron', { action: 'list' }))
      expect(listed).not.toContain(occupied.id)
      const result = await tools.call('cron', {
        action,
        id: ownTask.id,
        name: occupied.name,
        message: 'Changed',
        every: '1h'
      })
      expect(result.isError).toBe(true)
      for (const hint of [
        'JOB_SCHEDULE_NAME_CONFLICT',
        'all Agents',
        'disabled',
        'update',
        'different name',
        'Settings'
      ]) {
        expect(resultText(result)).toContain(hint)
      }
      expect(agentTaskService.getTask(OTHER_AGENT_ID, ownTask.id)).toEqual(ownTask)
      expect(agentTaskService.getTask(AGENT_ID, occupied.id)?.prompt).toBe(occupied.prompt)
      expect(dbh.db.select().from(jobScheduleTable).all()).toHaveLength(2)
    }
  )
})
