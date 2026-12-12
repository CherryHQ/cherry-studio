import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { AiService } from '@main/ai/AiService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeCommand, AgentRuntimeConnectInput, AgentRuntimeEvent } from '@main/ai/runtime/types'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { AsyncEventQueue } from '@shared/utils/async'

import { AgentJobsService } from '../AgentJobsService'

describe('scheduled task context isolation', () => {
  const dbh = setupTestDatabase()
  let directory: string
  let scheduler: SchedulerService
  let jobManager: JobManager
  let jobs: AgentJobsService
  let streamManager: AiStreamManager
  let runtime: AgentSessionRuntimeService
  const connectionEvents: string[] = []
  const connects: AgentRuntimeConnectInput[] = []
  const sends: AgentRuntimeCommand[] = []

  beforeEach(async () => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    connectionEvents.length = connects.length = sends.length = 0
    directory = await mkdtemp(join(tmpdir(), 'scheduled-isolation-'))
    vi.mocked(application.getPath).mockImplementation((key, file) => join(directory, key, ...(file ? [file] : [])))
    scheduler = new SchedulerService()
    jobManager = new JobManager()
    jobs = new AgentJobsService()
    streamManager = new AiStreamManager()
    runtime = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('SchedulerService', scheduler)
    MockApplicationUtils.setService('JobManager', jobManager)
    MockApplicationUtils.setService('AgentJobsService', jobs)
    MockApplicationUtils.setService('AiStreamManager', streamManager)
    MockApplicationUtils.setService('AiService', new AiService())
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    MockApplicationUtils.setService('ChannelManager', { getAdapter: () => undefined })

    await scheduler._doInit()
    await jobManager._doInit()
    await jobs._doInit()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      void jobManager._doAllReady()
      await vi.advanceTimersByTimeAsync(60_000)
      await (jobManager as unknown as { _recoveryDone: Promise<void> })._recoveryDone
    } finally {
      vi.useRealTimers()
    }
    dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'test::scripted',
        providerId: 'test',
        modelId: 'scripted',
        name: 'Scripted',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent',
        type: 'claude-code',
        name: 'Agent',
        instructions: '',
        model: 'test::scripted',
        orderKey: 'a0'
      })
      .run()
    runtimeDriverRegistry.register({
      type: 'claude-code',
      validateSession: async () => {},
      async connect(input) {
        connects.push(input)
        const number = connects.length
        connectionEvents.push(`connect:${number}`)
        const nativeId = `native-${number}`
        const context = prepareClaudeBranch(input.sessionId, directory, nativeId, input.branchHead)
        const events = new AsyncEventQueue<AgentRuntimeEvent>()
        return {
          contextId: context.id,
          retainWhileIdle: true,
          events,
          reconcile: async () => 'current',
          send(command) {
            sends.push(command)
            contexts.activateContext(context.id, nativeId, { supersedeSession: false })
            messages.bindInputContextTx(dbh.db, input.sessionId, command.message.id, context.id)
            events.push({ type: 'resume-token', token: nativeId })
            events.push({
              type: 'message-projection',
              projection: {
                contextId: context.id,
                messages: [
                  {
                    id: `reply-${number}`,
                    role: 'assistant',
                    parts: [{ type: 'text', text: `A${number}`, state: 'done' }]
                  }
                ],
                live: [`reply-${number}`],
                removed: [],
                replaces: {}
              }
            })
            events.push({ type: 'turn-complete' })
          },
          close() {
            connectionEvents.push(`close:${number}`)
            events.close()
          }
        }
      }
    })
  })

  afterEach(async () => {
    await jobs._doStop()
    await jobManager._doStop()
    await scheduler._doStop()
    for (const { id } of listSessions()) await runtime.closeSession(id)
    await streamManager._doStop()
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
    await rm(directory, { recursive: true, force: true })
  })

  function listSessions() {
    return agentSessionService.listByCursor({ scope: 'all-conversations', agentId: 'agent' }).items
  }

  function createTask(reuseSession?: boolean) {
    return jobs.createTask('agent', {
      name: 'daily task',
      prompt: 'U1',
      trigger: { kind: 'interval', ms: 3_600_000 },
      workspace: { type: 'system' },
      ...(reuseSession === undefined ? {} : { reuseSession })
    })
  }

  async function fire(taskId: string, count: number) {
    expect(await jobs.runTask('agent', taskId)).toBe(true)
    await vi.waitFor(
      () => {
        const { runs } = agentTaskService.listTaskRuns(taskId, { limit: 10 })
        expect(runs).toHaveLength(count)
        expect(runs.map(({ status, error }) => ({ status, error }))).toEqual(
          Array.from({ length: count }, () => ({ status: 'completed', error: null }))
        )
      },
      { timeout: 5000 }
    )
    return agentTaskService.listTaskRuns(taskId, { limit: 10 }).runs
  }

  async function fireTwice(taskId: string) {
    await fire(taskId, 1)
    jobs.updateTask('agent', taskId, { prompt: 'U2' })
    return fire(taskId, 2)
  }

  function expectHistory(sessionId: string) {
    const history = messages.listSessionMessages(sessionId).items
    expect(
      [...history]
        .reverse()
        .map(({ role, data }) => [
          role,
          data.parts?.flatMap((part) =>
            part.type === 'text' ? [part.text] : part.type === 'data-clear' ? ['data-clear'] : []
          )
        ])
    ).toEqual([
      ['user', [expect.stringContaining('U1')]],
      ['assistant', ['A1']],
      ['system', ['data-clear']],
      ['user', [expect.stringContaining('U2')]],
      ['assistant', ['A2']]
    ])
  }

  it('AC1: two consecutive fires of a reuseSession task add one session and both listTaskRuns entries resolve to that readable session', async () => {
    const before = listSessions().length
    const runs = await fireTwice(createTask(true).id)
    const sessions = listSessions()
    expect(sessions.length - before).toBe(1)
    expect(new Set(runs.map(({ id }) => id)).size).toBe(2)
    expect(runs.map(({ resultLocation }) => resultLocation)).toEqual([
      { kind: 'session', sessionId: sessions[0].id },
      { kind: 'session', sessionId: sessions[0].id }
    ])
    expectHistory(sessions[0].id)
  })

  it('AC3 & AC5: reuseSession defaults to false and two fires produce two distinct readable sessions', async () => {
    const before = listSessions().length
    const task = createTask()
    expect(task.reuseSession).toBe(false)
    const runs = await fireTwice(task.id)
    const sessions = listSessions()
    expect(sessions.length - before).toBe(2)
    expect(runs.map(({ resultLocation }) => resultLocation)).toEqual(
      expect.arrayContaining(sessions.map(({ id }) => ({ kind: 'session', sessionId: id })))
    )
  })

  it('cold-connect across data-clear resets resumeToken/nativeSessionId and preserves prior history', async () => {
    const task = createTask(true)
    await fire(task.id, 1)
    const [{ id }] = listSessions()
    expect(connectionEvents).toEqual(['connect:1'])
    expect(messages.getLastRuntimeResumeToken(id)).toBe('native-1')
    expect(messages.getNativeSessionId(id)).toBe('native-1')
    jobs.updateTask('agent', task.id, { prompt: 'U2' })
    await fire(task.id, 2)

    expect(connectionEvents).toEqual(['connect:1', 'close:1', 'connect:2'])
    expect(connects[1].resumeToken).toBeUndefined()
    expect(connects[1].nativeSessionId).toBeUndefined()
    expect(sends[1].context).toBeUndefined()
    expectHistory(id)
  })
})
