import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderTable, localRuntimeTable } from '@data/db/schemas/agentProvider'
import { agentService } from '@data/services/AgentService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { createAgent } from '@main/ai/agents/createAgent'
import type { JobContext } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle'

import { trashPurgeJobHandler } from '../trashPurgeJobHandler'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiStreamManager: { isWriteQuiesced: false },
    ChannelManager: { reconcileAgent: vi.fn() },
    AgentSessionRuntimeService: { recoverSessionForks: async () => undefined },
    AgentSessionDeliveryService: { pause: () => ({ dispose() {} }) },
    FileManager: {
      runSweep: async () => ({ outcome: 'completed', entryCleanup: { hasPendingWork: false } })
    }
  } as Parameters<typeof mockApplicationFactory>[0])
})

const DAY = 86_400_000
const INSTRUCTIONS = 'Keep this profile independent.'
const MEMORY = 'Remember the profile-specific project.'

describe('custom profile archive retention', () => {
  const dbh = setupTestDatabase()
  let root: string
  let lifecycle: AgentLifecycleService

  beforeEach(async () => {
    BaseService.resetInstances()
    root = await mkdtemp(path.join(tmpdir(), 'cs-profile-retention-'))
    vi.mocked(application.getPath).mockImplementation((key, filename) => {
      const directory = key === 'feature.agents.data' ? root : path.join(root, key)
      return filename ? path.join(directory, filename) : directory
    })
    lifecycle = new AgentLifecycleService()
    MockApplicationUtils.setService('AgentLifecycleService', lifecycle)
    MockMainPreferenceServiceUtils.resetMocks()
  })

  afterEach(async () => {
    MockApplicationUtils.clearService('AgentLifecycleService')
    await rm(root, { recursive: true, force: true })
    vi.mocked(application.getPath).mockReset()
    BaseService.resetInstances()
  })

  async function seedPair() {
    const runtime = agentService.createLocalRuntime({
      name: 'Custom ACP Runtime',
      settings: { executableOverride: 'custom-acp', args: ['--acp'], env: {} }
    })
    const first = await createAgent({
      type: 'local',
      name: 'Custom ACP First',
      model: null,
      localRuntime: { runtimeId: runtime.id, enabled: true }
    })
    const sibling = await createAgent({
      type: 'local',
      name: 'Independent sibling',
      model: null,
      instructions: INSTRUCTIONS,
      localRuntime: { runtimeId: runtime.id, enabled: true }
    })
    const soul = path.join(root, sibling.id, 'SOUL.md')
    const memory = path.join(root, sibling.id, 'memory', 'project.md')
    writeFileSync(soul, INSTRUCTIONS)
    writeFileSync(memory, MEMORY)
    const stale = (Date.now() - 60 * DAY) / 1000
    for (const target of [soul, memory, path.dirname(memory), path.join(root, sibling.id)]) {
      utimesSync(target, stale, stale)
    }
    return { runtime, first, sibling, soul, memory }
  }

  function expire(id: string, days = 40) {
    dbh.db
      .update(agentTable)
      .set({ deletedAt: Date.now() - days * DAY })
      .where(eq(agentTable.id, id))
      .run()
  }

  function persisted(id: string) {
    return dbh.db.select().from(agentTable).where(eq(agentTable.id, id)).get()
  }

  async function runPurge(emptyAll = false) {
    const input = { emptyAll }
    const now = Date.now()
    const job = jobService.create({
      type: 'trash.purge',
      queue: 'trash.purge',
      status: 'running',
      input,
      createdAt: now,
      scheduledAt: now
    })
    const ctx: JobContext<typeof input> = {
      jobId: job.id,
      input,
      attempt: 1,
      parentId: null,
      signal: new AbortController().signal,
      metadata: {},
      patchMetadata: async () => undefined,
      reportProgress: vi.fn(),
      logger: loggerService.withContext('ProfileRetentionTest')
    }
    return trashPurgeJobHandler.execute(ctx)
  }

  it.each([7, 30])(
    'purges an expired local agent independently while preserving its shared runtime and sibling files after %s days',
    async (days) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('data.trash.retention_days', days)
      const { runtime, first, sibling, soul, memory } = await seedPair()
      const unrelatedRuntime = agentService.createLocalRuntime({
        name: 'Independent control runtime',
        settings: { executableOverride: 'independent-acp', args: [], env: {} }
      })
      const unrelated = await createAgent({
        type: 'local',
        name: 'Independent control',
        model: null,
        localRuntime: { runtimeId: unrelatedRuntime.id, enabled: true }
      })
      await lifecycle.archiveAgent(first.id, { archiveSessions: false })
      expire(first.id, days + 1)
      expect(persisted(sibling.id)).toMatchObject({ deletedAt: null, instructions: INSTRUCTIONS })

      const result = await runPurge()

      expect(result).toMatchObject({ purged: { agent: 1 }, reclaimed: true })
      expect(persisted(first.id)).toBeUndefined()
      expect(existsSync(path.join(root, first.id))).toBe(false)
      expect(persisted(sibling.id)).toMatchObject({ deletedAt: null, instructions: INSTRUCTIONS })
      expect(readFileSync(soul, 'utf8')).toBe(INSTRUCTIONS)
      expect(readFileSync(memory, 'utf8')).toBe(MEMORY)
      expect(agentService.getAgent(sibling.id)?.localRuntime?.enabled).toBe(true)
      expect(agentService.getAgent(sibling.id)?.localRuntime?.runtimeId).toBe(runtime.id)
      expect(persisted(unrelated.id)?.deletedAt).toBeNull()
      expect(await lifecycle.purgeExpiredAgents(Date.now(), 1)).toEqual({ purgedIds: [], hasMore: false })
    }
  )

  it('retains a separately archived sibling until its own retention expires and prunes a deleted runtime after the last agent', async () => {
    const { runtime, first, sibling, memory } = await seedPair()
    await lifecycle.archiveAgent(sibling.id, { archiveSessions: false })
    await lifecycle.archiveAgent(first.id, { archiveSessions: false })
    expire(first.id)
    const siblingDeletedAt = persisted(sibling.id)!.deletedAt

    expect(await runPurge()).toMatchObject({ purged: { agent: 1 } })
    expect(persisted(first.id)).toBeUndefined()
    expect(persisted(sibling.id)?.deletedAt).toBe(siblingDeletedAt)
    expect(readFileSync(memory, 'utf8')).toBe(MEMORY)

    // Deleting the custom ACP runtime while sibling is still archived soft-deletes it until sibling is purged.
    agentService.deleteLocalRuntime(runtime.id)
    expect(dbh.db.select().from(localRuntimeTable).all()).toHaveLength(1)

    expire(sibling.id)
    expect(await runPurge()).toMatchObject({ purged: { agent: 1 } })
    expect(persisted(sibling.id)).toBeUndefined()
    expect(existsSync(memory)).toBe(false)
    expect(dbh.db.select().from(localRuntimeTable).all()).toEqual([])
    expect(dbh.db.select().from(agentProviderTable).all()).toEqual([])
  })

  it('Empty Archive purges only archived agents and preserves active siblings on the same runtime', async () => {
    const { runtime, first, sibling, memory } = await seedPair()
    await lifecycle.archiveAgent(first.id, { archiveSessions: false })
    expire(first.id, 1)

    expect(await runPurge(true)).toMatchObject({ purged: { agent: 1 } })
    expect(persisted(first.id)).toBeUndefined()
    expect(persisted(sibling.id)?.deletedAt).toBeNull()
    expect(agentService.getAgent(sibling.id)?.localRuntime?.enabled).toBe(true)
    expect(readFileSync(memory, 'utf8')).toBe(MEMORY)

    agentService.deleteLocalRuntime(runtime.id)
    await lifecycle.archiveAgent(sibling.id, { archiveSessions: false })
    expire(sibling.id, 1)
    expect(await runPurge(true)).toMatchObject({ purged: { agent: 1 } })
    expect(persisted(sibling.id)).toBeUndefined()
    expect(existsSync(memory)).toBe(false)
    expect(dbh.db.select().from(localRuntimeTable).all()).toEqual([])
    expect(dbh.db.select().from(agentProviderTable).all()).toEqual([])
  })
})
