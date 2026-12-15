import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { jobTable } from '@data/db/schemas/job'
import { agentService } from '@data/services/AgentService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import type { AiUsageRecordSourceType } from '@shared/data/types/aiUsageRecord'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 10, 13, 12)

let usageSequence = 0
const usageRow = (sourceType: AiUsageRecordSourceType, sourceId: string, totalTokens: number, createdAt: number) => ({
  requestId: `usage-${++usageSequence}`,
  recordKind: 'invocation' as const,
  requestCount: 1,
  providerId: 'provider-1',
  modelId: 'model-1',
  modality: 'language' as const,
  apiKeyAttribution: 'unknown' as const,
  sourceType,
  sourceId,
  sourceName: sourceId,
  totalTokens,
  createdAt
})

describe('Agent stats', () => {
  const dbh = setupTestDatabase()

  function seedAgent(id: string) {
    dbh.db.insert(agentTable).values({ id, type: 'claude-code', name: id, instructions: '', orderKey: id }).run()
  }

  function seedWorkspace() {
    dbh.db.insert(agentWorkspaceTable).values({ id: 'ws', name: 'Workspace', path: '/tmp/ws', orderKey: 'a0' }).run()
  }

  function seedSession(id: string, agentId: string, extra: Partial<typeof agentSessionTable.$inferInsert> = {}) {
    dbh.db
      .insert(agentSessionTable)
      .values({ id, agentId, name: id, workspaceId: 'ws', orderKey: id, ...extra })
      .run()
  }

  function seedTask(name: string, agentId: string, prompt = `Prompt for ${name}`): string {
    return jobScheduleService.create({
      type: 'agent.task',
      name,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId, prompt, timeoutMinutes: 2, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
  }

  let runSequence = 0
  function seedRun(scheduleId: string, startedAt: number | null, agentId = 'reviewer', prompt = 'Review') {
    dbh.db
      .insert(jobTable)
      .values({
        id: `run-${++runSequence}`,
        type: 'agent.task',
        scheduleId,
        queue: 'agent:queue',
        status: startedAt === null ? 'pending' : 'completed',
        scheduledAt: startedAt ?? NOW,
        startedAt,
        finishedAt: startedAt,
        input: { agentId, prompt, timeoutMinutes: 2 },
        createdAt: startedAt ?? NOW
      })
      .run()
  }

  it('counts only the conversations, recent task runs and recent tokens of that Agent', () => {
    seedAgent('reviewer')
    seedAgent('writer')
    seedWorkspace()
    const daily = seedTask('daily', 'reviewer')
    const otherAgentTask = seedTask('other', 'writer')
    seedSession('s-1', 'reviewer')
    seedSession('s-2', 'reviewer')
    seedSession('s-deleted', 'reviewer', { deletedAt: NOW })
    seedSession('s-task-run', 'reviewer', { taskId: daily })
    seedSession('s-background', 'reviewer', { type: 'background' })
    seedSession('s-other', 'writer')
    seedRun(daily, NOW - DAY)
    seedRun(daily, NOW - 6 * DAY)
    seedRun(daily, NOW - 8 * DAY)
    seedRun(daily, null)
    seedRun(otherAgentTask, NOW - DAY, 'writer')
    seedRun(daily, NOW + DAY)
    dbh.db
      .insert(aiUsageRecordTable)
      .values([
        usageRow('agent', 'reviewer', 1_000_000, NOW - DAY),
        usageRow('agent', 'reviewer', 200_000, NOW - 2 * DAY),
        usageRow('agent', 'reviewer', 50, NOW - 9 * DAY),
        usageRow('agent', 'writer', 7, NOW - DAY),
        usageRow('assistant', 'reviewer', 9, NOW - DAY)
      ])
      .run()

    expect(agentService.getStats('reviewer', NOW)).toEqual({
      sessionCount: 2,
      recentTaskRunCount: 2,
      recentTokens: 1_200_000
    })
  })

  it('does not count heartbeat runs as task runs', () => {
    seedAgent('reviewer')
    const heartbeat = seedTask('heartbeat', 'reviewer', '__heartbeat__')
    seedRun(heartbeat, NOW - DAY, 'reviewer', '__heartbeat__')

    expect(agentService.getStats('reviewer', NOW)?.recentTaskRunCount).toBe(0)
  })

  it('counts recent task executions after schedule deletion and count-based cleanup', () => {
    seedAgent('reviewer')
    const schedule = seedTask('frequent', 'reviewer')
    for (let run = 0; run < 101; run++) seedRun(schedule, NOW - DAY + run)
    jobScheduleService.delete(schedule)

    jobService.pruneTerminalKeepLatestPerSchedule(100, ['agent.task'])

    expect(agentService.getStats('reviewer', NOW)?.recentTaskRunCount).toBe(101)
  })

  it('returns nothing for an unknown Agent', () => {
    expect(agentService.getStats('missing', NOW)).toBeNull()
  })
})
