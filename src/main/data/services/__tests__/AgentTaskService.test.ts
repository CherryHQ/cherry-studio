/**
 * Read-side behaviour tests for AgentTaskService (list / get / logs and the
 * snapshot → entity mapping). Task mutations live on AgentJobsService and are
 * covered by its integration suite.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { JobScheduleSnapshot } from '@shared/data/api/schemas/jobs'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))
vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: {
    getSubscribedChannels: vi.fn()
  }
}))
vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    getByTaskScheduleId: vi.fn(),
    getTaskSessionIdsByScheduleIds: vi.fn()
  }
}))
vi.mock('@data/services/JobScheduleService', () => ({
  jobScheduleService: { getById: vi.fn(), listAll: vi.fn(), listAllTx: vi.fn(), updateTx: vi.fn() }
}))
vi.mock('@data/services/JobService', () => ({
  jobService: { getRunStatesByScheduleIds: vi.fn() }
}))

import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'

import { agentChannelService } from '@data/services/AgentChannelService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'

import {
  agentTaskService,
  readTaskSessionReuse,
  taskPauseReason,
  writeCircuitBreakerPaused,
  writeTaskSessionReuse
} from '../AgentTaskService'

const AGENT_ID = 'agent-a1'
const TASK_ID = 'sched-1'

const validTrigger = { kind: 'interval' as const, ms: 60_000 }
const taskWorkspace = { type: 'user' as const, workspaceId: 'ws-task' }

function makeSnapshot(overrides: Partial<JobScheduleSnapshot> = {}): JobScheduleSnapshot {
  return {
    id: TASK_ID,
    type: 'agent.task',
    name: 'daily-report',
    trigger: validTrigger,
    jobInputTemplate: { agentId: AGENT_ID, prompt: 'Summarise yesterday', timeoutMinutes: 5, workspace: taskWorkspace },
    enabled: true,
    nextRun: '2026-05-20T01:00:00.000Z',
    lastRun: null,
    catchUpPolicy: { kind: 'skip-missed' },
    metadata: {},
    createdAt: '2026-05-20T00:00:00.000Z',
    updatedAt: '2026-05-20T00:00:00.000Z',
    ...overrides
  }
}

/**
 * What the v1→v2 migration actually writes for an agent heartbeat: the reserved
 * prompt survives verbatim, the `heartbeat` name does not — `job_schedule` is
 * UNIQUE on (type, name), so every agent past the first is renamed `task_<v1Id>`.
 */
function makeHeartbeatSnapshot(overrides: Partial<JobScheduleSnapshot> = {}): JobScheduleSnapshot {
  return makeSnapshot({
    name: 'task_v1-7',
    jobInputTemplate: { agentId: AGENT_ID, prompt: '__heartbeat__', timeoutMinutes: 2, workspace: taskWorkspace },
    metadata: { migratedFrom: 'v1.agentTask', v1Id: 'v1-7' },
    ...overrides
  })
}

describe('AgentTaskService (read side)', () => {
  beforeEach(() => {
    MockMainDbServiceUtils.resetMocks()
    MockMainDbServiceUtils.setDb({
      select: () => ({
        from: () => ({
          where: () => ({
            all: () => [{ id: AGENT_ID }, { id: 'other-agent' }, { id: 'other' }]
          })
        })
      })
    })
    notifyDataApiDataChangeMock.mockReset()
    vi.mocked(agentChannelService.getSubscribedChannels).mockReset()
    vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValue([])
    vi.mocked(agentSessionService.getByTaskScheduleId).mockReset()
    vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValue(null)
    vi.mocked(agentSessionService.getTaskSessionIdsByScheduleIds).mockReset()
    vi.mocked(agentSessionService.getTaskSessionIdsByScheduleIds).mockReturnValue(new Map())
    vi.mocked(jobScheduleService.getById).mockReset()
    vi.mocked(jobScheduleService.listAll).mockReset()
    vi.mocked(jobService.getRunStatesByScheduleIds).mockReset()
    vi.mocked(jobService.getRunStatesByScheduleIds).mockReturnValue(new Map())
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('owns and publishes every task read-model projection', () => {
    agentTaskService.notifyReadModelChange([TASK_ID, TASK_ID])
    agentTaskService.notifyReadModelChange([])

    expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agent-tasks', kind: 'projection', entityIds: [TASK_ID] },
      { endpoint: '/agents/:agentId/tasks', kind: 'projection', entityIds: [TASK_ID] },
      { endpoint: '/agent-tasks/:taskId', entityIds: [TASK_ID] },
      { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [TASK_ID] },
      { endpoint: '/agent-workspaces', kind: 'membership' }
    ])
  })

  it.each(['membership', 'projection'] as const)(
    'publishes task and run-log effects in one %s notification',
    (kind) => {
      agentTaskService.notifyRunChange(TASK_ID, 'job-1', kind)

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-tasks', kind: 'projection', entityIds: [TASK_ID] },
        { endpoint: '/agents/:agentId/tasks', kind: 'projection', entityIds: [TASK_ID] },
        { endpoint: '/agent-tasks/:taskId', entityIds: [TASK_ID] },
        { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [TASK_ID] },
        {
          endpoint: '/agents/:agentId/tasks/:taskId/logs',
          kind,
          routeParams: { taskId: TASK_ID },
          entityIds: ['job-1']
        }
      ])
    }
  )

  describe('getTask', () => {
    it('returns a task by id without requiring the owning agent id', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSnapshot())

      expect(agentTaskService.getTaskById(TASK_ID)).toMatchObject({ id: TASK_ID, agentId: AGENT_ID })
    })

    it('projects the sticky session from the constrained relation, not schedule metadata', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(
        makeSnapshot({ metadata: { reuse: { enabled: true, sessionId: 'stale-json', revision: 0 } } })
      )
      vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValueOnce({ id: 'sess-relation' } as never)

      expect(agentTaskService.getTaskById(TASK_ID)).toMatchObject({
        reuseSession: true,
        reuseSessionId: 'sess-relation'
      })
    })

    it('returns the entity when agentId matches the snapshot template', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSnapshot())

      const result = agentTaskService.getTask(AGENT_ID, TASK_ID)

      expect(result).toMatchObject({ id: TASK_ID, agentId: AGENT_ID, enabled: true, status: 'active' })
    })

    it('treats legacy task templates without workspace as system workspace tasks', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(
        makeSnapshot({
          jobInputTemplate: { agentId: AGENT_ID, prompt: 'legacy task', timeoutMinutes: 2 }
        })
      )

      const result = agentTaskService.getTask(AGENT_ID, TASK_ID)

      expect(result).toMatchObject({
        id: TASK_ID,
        agentId: AGENT_ID,
        workspace: { type: 'system' }
      })
    })

    it('returns null when agentId does not match', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(
        makeSnapshot({
          jobInputTemplate: { agentId: 'other-agent', prompt: 'x', timeoutMinutes: 2, workspace: taskWorkspace }
        })
      )

      expect(agentTaskService.getTask(AGENT_ID, TASK_ID)).toBeNull()
    })

    it('returns null when the schedule is not an agent.task', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSnapshot({ type: 'knowledge.ingest' }))

      expect(agentTaskService.getTask(AGENT_ID, TASK_ID)).toBeNull()
    })

    it('returns null when the schedule does not exist', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(null)

      expect(agentTaskService.getTask(AGENT_ID, TASK_ID)).toBeNull()
    })

    it('hides a heartbeat row from the by-id lookups, including the v1-migrated shape', () => {
      // The list side excludes heartbeat rows; a known schedule id must not
      // let ordinary task commands reach the row the heartbeat sync owns.
      vi.mocked(jobScheduleService.getById).mockReturnValue(makeHeartbeatSnapshot())

      try {
        expect(agentTaskService.getTaskById(TASK_ID)).toBeNull()
        expect(agentTaskService.getTask(AGENT_ID, TASK_ID)).toBeNull()
      } finally {
        vi.mocked(jobScheduleService.getById).mockReset()
      }
    })

    it('derives status=paused when the schedule is disabled', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSnapshot({ enabled: false }))

      expect(agentTaskService.getTask(AGENT_ID, TASK_ID)).toMatchObject({ enabled: false, status: 'paused' })
    })

    it('derives status=completed for an exhausted once trigger', () => {
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(
        makeSnapshot({
          trigger: { kind: 'once', at: 0 },
          enabled: true,
          nextRun: null,
          lastRun: '2026-05-20T00:00:01.000Z'
        })
      )

      expect(agentTaskService.getTask(AGENT_ID, TASK_ID)).toMatchObject({ status: 'completed' })
    })
  })

  describe('listTasks', () => {
    it('filters by agentId and excludes heartbeat tasks by default', () => {
      vi.mocked(jobScheduleService.listAll).mockReturnValueOnce([
        makeSnapshot({ id: 's1', name: 'a' }),
        makeSnapshot({
          id: 's2',
          name: 'b',
          jobInputTemplate: { agentId: 'other', prompt: 'x', timeoutMinutes: 2, workspace: taskWorkspace }
        }),
        makeHeartbeatSnapshot({ id: 's3' })
      ])

      const result = agentTaskService.listTasks(AGENT_ID)

      expect(result.tasks).toHaveLength(1)
      expect(result.total).toBe(1)
      expect(result.tasks[0].id).toBe('s1')
      expect(result.tasks[0]).not.toHaveProperty('runSummary')
    })

    it('lists a user task that merely happens to be named heartbeat', () => {
      vi.mocked(jobScheduleService.listAll).mockReturnValueOnce([makeSnapshot({ id: 's1', name: 'heartbeat' })])

      const result = agentTaskService.listTasks(AGENT_ID)

      expect(result.tasks.map((t) => t.id)).toEqual(['s1'])
    })

    it('returns heartbeat tasks when includeHeartbeat=true', () => {
      vi.mocked(jobScheduleService.listAll).mockReturnValueOnce([
        makeSnapshot({ id: 's1', name: 'a' }),
        makeHeartbeatSnapshot({ id: 's3' })
      ])

      const result = agentTaskService.listTasks(AGENT_ID, { includeHeartbeat: true })

      expect(result.tasks).toHaveLength(2)
    })
  })

  describe('listAllTasks', () => {
    it('returns tasks across agents, excludes heartbeat tasks, and paginates after sorting', () => {
      vi.mocked(jobScheduleService.listAll).mockReturnValueOnce([
        makeSnapshot({ id: 'older', createdAt: '2026-05-20T00:00:00.000Z' }),
        makeSnapshot({
          id: 'newer',
          createdAt: '2026-05-22T00:00:00.000Z',
          jobInputTemplate: { agentId: 'other', prompt: 'x', timeoutMinutes: 2, workspace: taskWorkspace }
        }),
        makeHeartbeatSnapshot({ id: 'heartbeat', createdAt: '2026-05-23T00:00:00.000Z' })
      ])

      const result = agentTaskService.listAllTasks({ limit: 1, offset: 0 })

      expect(result.total).toBe(2)
      expect(result.tasks).toHaveLength(1)
      expect(result.tasks[0]).toMatchObject({ id: 'newer', agentId: 'other' })
    })

    it('projects running and unfinished Job states for task cards', () => {
      const running = makeSnapshot({ id: 'running-task', name: 'running-task' })
      const unfinished = makeSnapshot({ id: 'unfinished-task', name: 'unfinished-task' })
      vi.mocked(jobScheduleService.listAll).mockReturnValueOnce([running, unfinished])
      vi.mocked(jobService.getRunStatesByScheduleIds).mockReturnValueOnce(
        new Map([
          [running.id, { kind: 'running' }],
          [unfinished.id, { kind: 'unfinished' }]
        ])
      )

      const result = agentTaskService.listAllTasks()

      expect(result.tasks.find((task) => task.id === running.id)?.runSummary).toEqual({ status: 'running' })
      expect(result.tasks.find((task) => task.id === unfinished.id)?.runSummary).toEqual({ status: 'queued' })
    })

    it('projects the newest terminal run and leaves tasks without jobs empty', () => {
      const withJobs = makeSnapshot({ id: 'terminal-task', name: 'terminal-task' })
      const withoutJobs = makeSnapshot({ id: 'empty-task', name: 'empty-task' })
      vi.mocked(jobScheduleService.listAll).mockReturnValueOnce([withJobs, withoutJobs])
      const now = Date.now()
      vi.mocked(jobService.getRunStatesByScheduleIds).mockReturnValueOnce(
        new Map([[withJobs.id, { kind: 'terminal', status: 'cancelled', finishedAt: now - 100 }]])
      )

      const result = agentTaskService.listAllTasks()

      expect(result.tasks.find((task) => task.id === withJobs.id)?.runSummary).toEqual({
        status: 'cancelled',
        finishedAt: new Date(now - 100).toISOString()
      })
      expect(result.tasks.find((task) => task.id === withoutJobs.id)?.runSummary).toBeNull()
    })
  })

  describe('session reuse metadata', () => {
    it.each([
      ['absent', {}],
      ['null', { reuse: null }],
      ['a primitive', { reuse: 'yes' }],
      ['an array', { reuse: ['enabled'] }]
    ])('reads %s reuse metadata as disabled and unbound', (_label, metadata) => {
      expect(readTaskSessionReuse(metadata as Record<string, unknown>)).toEqual({
        enabled: false,
        revision: 0
      })
    })

    it.each([undefined, -1, 1.5, Number.NaN, '1'])('normalizes a missing or corrupt revision to zero', (revision) => {
      expect(readTaskSessionReuse({ reuse: { enabled: true, revision } }).revision).toBe(0)
    })

    it('preserves a valid reuse revision', () => {
      expect(readTaskSessionReuse({ reuse: { enabled: true, revision: 4 } }).revision).toBe(4)
    })

    it('preserves unrelated keys and replaces only the reuse block', () => {
      const merged = writeTaskSessionReuse(
        { unrelated: 'keep', reuse: { enabled: false } },
        { enabled: true, revision: 3 }
      )

      expect(merged).toEqual({ unrelated: 'keep', reuse: { enabled: true, revision: 3 } })
    })

    // A JSON column can legally hold an array; spreading it would produce numeric keys.
    it('does not spread a non-record metadata column', () => {
      const merged = writeTaskSessionReuse(['junk'] as unknown as Record<string, unknown>, {
        enabled: true,
        revision: 0
      })

      expect(merged).toEqual({ reuse: { enabled: true, revision: 0 } })
    })
  })

  // Catches the Agent reporting a breaker or owner pause as its user's choice, or a firing task as paused.
  it.each<[string, Partial<JobScheduleSnapshot>, ReturnType<typeof taskPauseReason>]>([
    ['an active task', {}, null],
    ['a task its user paused', { enabled: false }, 'user'],
    [
      'a task the circuit breaker paused',
      { enabled: false, metadata: writeCircuitBreakerPaused({}, true) },
      'circuit-breaker'
    ],
    ['a task resumed after a breaker pause', { metadata: writeCircuitBreakerPaused({}, true) }, null],
    [
      'a task its archived Agent suspended',
      { enabled: false, metadata: { agentTrash: { resumeOnRestore: true } } },
      'owner-unavailable'
    ],
    ['a missed one-shot', { enabled: false, metadata: { missed: { reason: 'agent_archived', at: 1 } } }, 'missed'],
    [
      'a completed one-shot',
      { enabled: false, trigger: { kind: 'once', at: 1000 }, lastRun: '2026-05-20T00:00:00.000Z' },
      null
    ]
  ])('derives the pause reason of %s', (_label, overrides, expected) => {
    expect(taskPauseReason(makeSnapshot(overrides))).toBe(expected)
  })
})
