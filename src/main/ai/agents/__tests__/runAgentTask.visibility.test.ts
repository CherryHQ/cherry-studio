import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionService } from '@data/services/AgentSessionService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import type { JobContext } from '@main/core/job/types'
import type { AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

import { type AgentTaskInput, runAgentTask } from '../runAgentTask'

const { startRun } = vi.hoisted(() => ({ startRun: vi.fn() }))
vi.mock('@main/ai/streamManager/api/startAgentSessionRun', () => ({ startAgentSessionRun: startRun }))

describe('scheduled session visibility', () => {
  const dbh = setupTestDatabase()

  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'task-execution-'))
    vi.spyOn(application, 'getPath').mockReturnValue(root)
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'provider', name: 'Provider', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'provider::model',
        providerId: 'provider',
        modelId: 'model',
        name: 'Model',
        capabilities: ['function-call'],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent',
        type: 'claude-code',
        model: 'provider::model',
        name: 'Agent',
        instructions: '',
        orderKey: 'a0'
      })
      .run()
    const container = application.getContainer()
    const get = container.get.bind(container)
    vi.spyOn(container, 'get').mockImplementation(((name: string) =>
      name === 'ChannelManager' ? { getAdapter: () => undefined } : get(name as never)) as typeof container.get)
    startRun.mockReset().mockResolvedValue({ mode: 'not-started', reason: 'busy' })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  async function run(prompt: string, workspace?: AgentSessionWorkspaceSource, existingScheduleId?: string) {
    const input: AgentTaskInput = {
      agentId: 'agent',
      prompt,
      timeoutMinutes: 0,
      ...(workspace ? { workspace } : {}),
      reuseRevision: 0
    }
    const schedule = existingScheduleId
      ? jobScheduleService.getById(existingScheduleId)!
      : jobScheduleService.create({
          type: 'agent.task',
          name: 'scheduled-check',
          trigger: { kind: 'interval', ms: 60_000 },
          jobInputTemplate: input,
          catchUpPolicy: { kind: 'skip-missed' }
        })
    const job = jobService.create({
      type: 'agent.task',
      status: 'running',
      queue: 'agent:agent',
      scheduledAt: Date.now(),
      input,
      scheduleId: schedule.id
    })
    const context: JobContext<AgentTaskInput> = {
      jobId: job.id,
      parentId: null,
      input,
      attempt: 0,
      signal: new AbortController().signal,
      metadata: {},
      patchMetadata: async () => {},
      reportProgress: () => {},
      logger: loggerService.withContext('test')
    }
    // The start stub never starts a turn, so every run that opens a session fails to start.
    await runAgentTask(context).catch((error: Error) => expect(error.message).toContain('could not start'))
    return dbh.db.select().from(agentSessionTable).all()
  }

  // AC1: catches a task run surfacing as a conversation of any list.
  it('runs every fire of a task in its own background session of the task', async () => {
    const sessions = await run('summarize the project')
    expect(sessions).toMatchObject([{ type: 'background' }])
    expect(sessions[0].taskId).toBeTruthy()
    const repeated = await run('summarize the project', undefined, sessions[0].taskId!)
    expect(repeated).toHaveLength(2)
    expect(repeated.every((row) => row.type === 'background' && row.taskId === sessions[0].taskId)).toBe(true)
    expect(agentSessionService.listByCursor({}).items).toEqual([])
    expect(agentSessionService.getLatestActive()).toBeNull()
    expect(agentSessionService.getById(sessions[0].id).workspace.type).toBe('system')
  })
})
