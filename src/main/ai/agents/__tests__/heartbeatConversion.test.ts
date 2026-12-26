import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { jobTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { agentTaskService, taskPauseReason, writeCircuitBreakerPaused } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import type { UpdateJobScheduleDto } from '@shared/data/api/schemas/jobs'

import { convertHeartbeatSchedules } from '../heartbeatConversion'

const HOUR = 3_600_000

describe('convertHeartbeatSchedules', () => {
  const dbh = setupTestDatabase()
  let root: string

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'heartbeat-conversion-')))
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.data' ? path.join(root, file ?? '') : getPath(key, file)
    )
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    MockApplicationUtils.setService('JobManager', {
      updateJobScheduleTx: (tx: DbOrTx, id: string, patch: UpdateJobScheduleDto) => {
        if (patch.name) jobScheduleService.assertValidName(patch.name)
        return jobScheduleService.updateTx(tx, id, patch)
      }
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    await rm(root, { recursive: true, force: true })
  })

  async function seedAgent(id: string, name: string, checklist?: string, deletedAt: number | null = null) {
    dbh.db.insert(agentTable).values({ id, type: 'claude-code', name, instructions: '', orderKey: id, deletedAt }).run()
    await mkdir(path.join(root, id))
    if (checklist !== undefined) await writeFile(path.join(root, id, 'heartbeat.md'), checklist)
  }

  function seedHeartbeat(
    agentId: string,
    options: { enabled?: boolean; metadata?: Record<string, unknown>; prompt?: string } = {}
  ) {
    return jobScheduleService.create({
      type: 'agent.task',
      name: `heartbeat_${agentId}`,
      trigger: { kind: 'interval', ms: HOUR },
      jobInputTemplate: {
        agentId,
        prompt: options.prompt ?? '__heartbeat__',
        timeoutMinutes: 7,
        workspace: { type: 'system' },
        reuseRevision: 0
      },
      catchUpPolicy: { kind: 'skip-missed' },
      enabled: options.enabled ?? true,
      metadata: options.metadata ?? {}
    })
  }

  function seedTask(agentId: string, name: string) {
    return jobScheduleService.create({
      type: 'agent.task',
      name,
      trigger: { kind: 'interval', ms: HOUR },
      jobInputTemplate: { agentId, prompt: 'Summarize', timeoutMinutes: 2, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' }
    })
  }

  function seedJob(id: string, scheduleId: string, prompt: string) {
    dbh.db
      .insert(jobTable)
      .values({
        id,
        type: 'agent.task',
        scheduleId,
        queue: 'agent:agent-a',
        status: 'pending',
        scheduledAt: 1000,
        createdAt: 1000,
        input: { agentId: 'agent-a', prompt, timeoutMinutes: 7, reuseRevision: 0 }
      })
      .run()
  }

  // AC18: catches a converted heartbeat that loses its checklist, interval, timeout or schedule identity.
  it('converts a heartbeat into a task that continues one conversation with its checklist', async () => {
    await seedAgent('agent-a', 'Agent A', '<!-- Add one task per line -->\n- Check the inbox\n\n\n- Water the plants\n')
    const heartbeat = seedHeartbeat('agent-a')

    await convertHeartbeatSchedules()

    const converted = jobScheduleService.getById(heartbeat.id)
    expect(converted).toMatchObject({
      id: heartbeat.id,
      name: 'Agent A heartbeat',
      trigger: { kind: 'interval', ms: HOUR },
      enabled: true,
      jobInputTemplate: {
        agentId: 'agent-a',
        prompt: '- Check the inbox\n\n- Water the plants',
        timeoutMinutes: 7,
        workspace: { type: 'system' },
        reuseRevision: 0
      },
      metadata: { reuse: { enabled: true, revision: 0 } }
    })
    expect(agentTaskService.getTaskById(heartbeat.id)).toMatchObject({ name: 'Agent A heartbeat', status: 'active' })
    expect(await readFile(path.join(root, 'agent-a', 'heartbeat.md'), 'utf-8')).toContain('- Check the inbox')
  })

  // AC18: catches a conversion that resumes a heartbeat the user, the breaker or an archived owner paused.
  it('keeps a paused heartbeat paused for the same reason', async () => {
    await seedAgent('agent-a', 'Agent A', '- Check the inbox')
    await seedAgent('agent-b', 'Agent B', '- Check the build', Date.now())
    const tripped = seedHeartbeat('agent-a', { enabled: false, metadata: writeCircuitBreakerPaused({}, true) })
    const archived = seedHeartbeat('agent-b', { enabled: false, metadata: { agentTrash: { resumeOnRestore: true } } })

    await convertHeartbeatSchedules()

    const breaker = jobScheduleService.getById(tripped.id)!
    expect(breaker.enabled).toBe(false)
    expect(taskPauseReason(breaker)).toBe('circuit-breaker')
    expect(jobScheduleService.getById(archived.id)).toMatchObject({
      enabled: false,
      name: 'Agent B heartbeat',
      metadata: { agentTrash: { resumeOnRestore: true }, reuse: { enabled: true, revision: 0 } }
    })
  })

  // AC18: catches an empty or missing checklist turned into a task that now calls the model every interval.
  it.each([
    ['only comments and blank lines', '<!-- Add one task per line -->\n\n  \n'],
    // A task carrying it would be converted again at every startup.
    ['only the reserved prompt', '<!-- Add one task per line -->\n__heartbeat__\n'],
    ['no checklist file', undefined]
  ])('deletes a heartbeat with %s and leaves the file in place', async (_case, checklist) => {
    await seedAgent('agent-a', 'Agent A', checklist)
    const heartbeat = seedHeartbeat('agent-a')

    await convertHeartbeatSchedules()

    expect(jobScheduleService.getById(heartbeat.id)).toBeNull()
    if (checklist !== undefined) {
      expect(await readFile(path.join(root, 'agent-a', 'heartbeat.md'), 'utf-8')).toBe(checklist)
    }
  })

  // Catches a reserved prompt with stray whitespace left unconverted, which would reach the model as the instruction.
  it('converts a heartbeat whose reserved prompt has stray whitespace', async () => {
    await seedAgent('agent-a', 'Agent A', '- Check the inbox')
    const heartbeat = seedHeartbeat('agent-a', { prompt: ' __heartbeat__\n' })

    await convertHeartbeatSchedules()

    expect(jobScheduleService.getById(heartbeat.id)?.jobInputTemplate).toMatchObject({ prompt: '- Check the inbox' })
  })

  // Catches a heartbeat orphaned by a deleted Agent row converted into a task no Agent owns.
  it('deletes a heartbeat whose Agent no longer exists', async () => {
    await mkdir(path.join(root, 'gone'))
    await writeFile(path.join(root, 'gone', 'heartbeat.md'), '- Check the inbox')
    const heartbeat = seedHeartbeat('gone')

    await convertHeartbeatSchedules()

    expect(jobScheduleService.getById(heartbeat.id)).toBeNull()
  })

  // Catches a converted name colliding with a user task or another Agent of the same name.
  it('gives each converted task a name no other task has', async () => {
    await seedAgent('agent-a', 'Twin', '- Check the inbox')
    await seedAgent('agent-b', 'Twin', '- Check the build')
    const userTask = seedTask('agent-a', 'Twin heartbeat')
    const first = seedHeartbeat('agent-a')
    const second = seedHeartbeat('agent-b')

    await convertHeartbeatSchedules()

    expect(jobScheduleService.getById(userTask.id)?.name).toBe('Twin heartbeat')
    expect([jobScheduleService.getById(first.id)?.name, jobScheduleService.getById(second.id)?.name].sort()).toEqual([
      'Twin heartbeat (2)',
      'Twin heartbeat (3)'
    ])
  })

  // Catches an Agent named with a leading `__` failing conversion on every launch: schedule names reserve that prefix.
  it.each([
    ['__Team', 'Team heartbeat'],
    ['__ __Team', 'Team heartbeat'],
    ['____', 'heartbeat']
  ])('converts the heartbeat of an Agent named %s into a valid schedule name', async (agentName, expectedName) => {
    await seedAgent('agent-a', agentName, '- Check the inbox')
    const heartbeat = seedHeartbeat('agent-a')

    await convertHeartbeatSchedules()

    expect(agentTaskService.getTaskById(heartbeat.id)).toMatchObject({ name: expectedName })
  })

  // Catches the name limit cutting a surrogate pair in half and persisting a lone surrogate.
  it('keeps surrogate pairs intact when truncating a long Agent name', async () => {
    await seedAgent('agent-a', `${'a'.repeat(199)}😀more`, '- Check the inbox')
    const heartbeat = seedHeartbeat('agent-a')

    await convertHeartbeatSchedules()

    expect(jobScheduleService.getById(heartbeat.id)?.name).toBe('a'.repeat(199))
  })

  // Catches a heartbeat job queued before the upgrade running the reserved prompt as an instruction.
  it('cancels heartbeat jobs a previous launch left unfinished, and only those', async () => {
    await seedAgent('agent-a', 'Agent A', '- Check the inbox')
    const heartbeat = seedHeartbeat('agent-a')
    const task = seedTask('agent-a', 'Daily summary')
    seedJob('job-heartbeat', heartbeat.id, '__heartbeat__')
    seedJob('job-task', task.id, 'Summarize')

    await convertHeartbeatSchedules()

    expect(jobService.getById('job-heartbeat')).toMatchObject({
      status: 'cancelled',
      error: { code: 'JOB_CANCELLED', retryable: false }
    })
    expect(jobService.getById('job-task')?.status).toBe('pending')
  })

  // AC18: catches a later startup converting a task again or touching an ordinary one.
  it('changes nothing on a second run', async () => {
    await seedAgent('agent-a', 'Agent A', '- Check the inbox')
    const heartbeat = seedHeartbeat('agent-a')
    const task = seedTask('agent-a', 'Daily summary')
    await convertHeartbeatSchedules()
    const before = jobScheduleService.listAll({ type: 'agent.task' })
    await writeFile(path.join(root, 'agent-a', 'heartbeat.md'), '- Something else')

    await convertHeartbeatSchedules()

    expect(jobScheduleService.listAll({ type: 'agent.task' })).toEqual(before)
    expect(before.map((row) => row.id).sort()).toEqual([heartbeat.id, task.id].sort())
  })
})
