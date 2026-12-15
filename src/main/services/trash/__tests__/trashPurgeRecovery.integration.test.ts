import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobTable } from '@data/db/schemas/job'
import { agentSessionService } from '@data/services/AgentSessionService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { runStartupRecovery } from '@main/core/job/runtime/recovery'
import type { JobContext, JobHandler } from '@main/core/job/types'

vi.mock('@application', async () => {
  const { createMockApplication } = await import('@test-mocks/main/application')
  const application = createMockApplication()
  const container = application.getContainer()
  application.get.mockImplementation((name: string) => {
    if (name === 'AgentLifecycleService') {
      return {
        purgeExpiredSessions: async (cutoffMs: number, limit: number) => {
          const ids = agentSessionService.listExpiredTrashIds(cutoffMs, limit)
          const dbService = application.get('DbService') as {
            withWriteTx: <T>(fn: (tx: Parameters<typeof agentSessionService.purgeExpiredByIdsTx>[0]) => T) => T
          }
          const purgedIds = dbService.withWriteTx((tx) => agentSessionService.purgeExpiredByIdsTx(tx, ids, cutoffMs))
          return { purgedIds, hasMore: ids.length === limit, deferredWorkspacePaths: [] }
        },
        purgeExpiredAgents: async () => ({ purgedIds: [], hasMore: false, deferredWorkspacePaths: [] })
      }
    }
    return container.get(name)
  })
  return { application, serviceList: [] }
})

const { trashPurgeJobHandler } = await import('../trashPurgeJobHandler')

const purgeInputSchema = z.object({ emptyAll: z.boolean().optional() })

describe('trash purge startup recovery', () => {
  const dbh = setupTestDatabase()

  it('retains an interrupted empty-all request when a newer scheduled purge is queued', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('data.trash.retention_days', 30)
    const now = Date.now()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', type: 'user', name: 'Workspace', path: '/tmp/recovery', orderKey: 'a0' })
      .run()
    const [manual, scheduled] = dbh.db
      .insert(jobTable)
      .values([
        {
          type: 'trash.purge',
          queue: 'trash.purge',
          status: 'running',
          scheduledAt: now - 2000,
          createdAt: now - 2000,
          input: { emptyAll: true }
        },
        {
          type: 'trash.purge',
          queue: 'trash.purge',
          status: 'pending',
          scheduledAt: now - 1000,
          createdAt: now - 1000,
          input: {}
        }
      ])
      .returning()
      .all()
    const laterSessionId = 'trashed-after-empty-request'
    dbh.db
      .insert(agentSessionTable)
      .values([
        {
          id: 'trashed-before-empty-request',
          workspaceId: 'ws-1',
          name: 'before',
          orderKey: 'a0',
          deletedAt: now - 3000
        },
        { id: laterSessionId, workspaceId: 'ws-1', name: 'after', orderKey: 'a1', deletedAt: now - 1000 }
      ])
      .run()

    const recoveryHandler: JobHandler = {
      recovery: trashPurgeJobHandler.recovery,
      execute: (context) => trashPurgeJobHandler.execute({ ...context, input: purgeInputSchema.parse(context.input) })
    }
    runStartupRecovery(new Map([['trash.purge', recoveryHandler]]), () => false)
    const recovered = jobService.getActiveByType('trash.purge')
    for (const row of recovered) {
      const controller = new AbortController()
      const context: JobContext<{ emptyAll?: boolean }> = {
        jobId: row.id,
        input: purgeInputSchema.parse(row.input),
        attempt: 1,
        parentId: null,
        signal: controller.signal,
        metadata: {},
        patchMetadata: vi.fn(async () => undefined),
        // The session phase proves the deletion scope; later domain/runtime sweeps are outside this reproduction.
        reportProgress: () => controller.abort(new Error('session phase checked')),
        logger: loggerService
      }
      await expect(trashPurgeJobHandler.execute(context)).rejects.toThrow('session phase checked')
    }

    const remainingSessionIds = dbh.db
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .all()
      .map((row) => row.id)
    const recoveryState = {
      manualStatus: jobService.getById(manual.id)?.status,
      scheduledStatus: jobService.getById(scheduled.id)?.status
    }
    expect(remainingSessionIds, JSON.stringify(recoveryState)).toEqual([laterSessionId])
  })
})
