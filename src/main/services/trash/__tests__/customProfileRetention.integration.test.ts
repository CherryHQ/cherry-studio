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
import { agentProviderTable } from '@data/db/schemas/agentProvider'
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
    const base = await createAgent({
      type: 'local',
      name: 'Custom ACP Base',
      model: null,
      localRuntime: { enabled: true, executableOverride: 'custom-acp', args: ['--acp'], env: {} }
    })
    const profile = await createAgent({
      type: 'local',
      name: 'Independent profile',
      model: null,
      instructions: INSTRUCTIONS,
      localRuntime: { providerId: base.localRuntime!.providerId, enabled: true },
      configuration: { local_profile: true }
    })
    const soul = path.join(root, profile.id, 'SOUL.md')
    const memory = path.join(root, profile.id, 'memory', 'project.md')
    writeFileSync(soul, INSTRUCTIONS)
    writeFileSync(memory, MEMORY)
    const stale = (Date.now() - 60 * DAY) / 1000
    for (const target of [soul, memory, path.dirname(memory), path.join(root, profile.id)]) {
      utimesSync(target, stale, stale)
    }
    return { base, profile, soul, memory }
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

  it.each([7, 30])('retains an unarchived profile and its files after %s-day base expiry', async (days) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('data.trash.retention_days', days)
    const { base, profile, soul, memory } = await seedPair()
    const unrelated = await createAgent({
      type: 'local',
      name: 'Independent control',
      model: null,
      localRuntime: { enabled: true, executableOverride: 'independent-acp', args: [], env: {} }
    })
    await lifecycle.archiveAgent(base.id, { archiveSessions: false })
    expire(base.id, days + 1)
    const baseDeletedAt = persisted(base.id)!.deletedAt
    expect(persisted(profile.id)).toMatchObject({ deletedAt: null, instructions: INSTRUCTIONS })

    const result = await runPurge()

    expect(persisted(profile.id)).toMatchObject({ deletedAt: null, instructions: INSTRUCTIONS })
    expect(readFileSync(soul, 'utf8')).toBe(INSTRUCTIONS)
    expect(readFileSync(memory, 'utf8')).toBe(MEMORY)
    expect(persisted(base.id)).toMatchObject({ deletedAt: baseDeletedAt })
    expect(persisted(unrelated.id)?.deletedAt).toBeNull()
    expect(result).toMatchObject({ purged: { agent: 0 }, reclaimed: true })
    expect(await lifecycle.purgeExpiredAgents(Date.now(), 1)).toEqual({ purgedIds: [], hasMore: false })

    await lifecycle.restoreAgent(base.id)
    expect(persisted(base.id)?.deletedAt).toBeNull()
    expect(agentService.getAgent(profile.id)?.localRuntime?.enabled).toBe(true)
    expect(readFileSync(memory, 'utf8')).toBe(MEMORY)
  })

  it('continues purging eligible archived agents while a custom base is protected', async () => {
    const { base, profile, memory } = await seedPair()
    const disposable = await createAgent({
      type: 'local',
      name: 'Expired independent base',
      model: null,
      localRuntime: { enabled: true, executableOverride: 'disposable-acp', args: [], env: {} }
    })
    await lifecycle.archiveAgent(base.id, { archiveSessions: false })
    await lifecycle.archiveAgent(disposable.id, { archiveSessions: false })
    expire(base.id)
    expire(disposable.id)

    expect(await runPurge()).toMatchObject({ purged: { agent: 1 } })
    expect(persisted(disposable.id)).toBeUndefined()
    expect(existsSync(path.join(root, disposable.id))).toBe(false)
    expect(persisted(base.id)).toBeDefined()
    expect(persisted(profile.id)?.deletedAt).toBeNull()
    expect(readFileSync(memory, 'utf8')).toBe(MEMORY)
    expect(await runPurge()).toMatchObject({ purged: { agent: 0 } })
  })

  it('retains a separately archived profile until its own retention expires', async () => {
    const { base, profile, memory } = await seedPair()
    await lifecycle.archiveAgent(profile.id, { archiveSessions: false })
    await lifecycle.archiveAgent(base.id, { archiveSessions: false })
    expire(base.id)
    const profileDeletedAt = persisted(profile.id)!.deletedAt

    expect(await runPurge()).toMatchObject({ purged: { agent: 0 } })
    expect(persisted(profile.id)?.deletedAt).toBe(profileDeletedAt)
    expect(persisted(base.id)).toBeDefined()
    expect(readFileSync(memory, 'utf8')).toBe(MEMORY)

    expire(profile.id)
    expect(await lifecycle.purgeExpiredAgents(Date.now() - 30 * DAY, 1)).toEqual({
      purgedIds: [profile.id],
      hasMore: true
    })
    expect(persisted(profile.id)).toBeUndefined()
    expect(existsSync(memory)).toBe(false)
    expect(await lifecycle.purgeExpiredAgents(Date.now() - 30 * DAY, 1)).toEqual({
      purgedIds: [base.id],
      hasMore: true
    })
    expect(await lifecycle.purgeExpiredAgents(Date.now() - 30 * DAY, 1)).toEqual({ purgedIds: [], hasMore: false })
    expect(dbh.db.select().from(agentProviderTable).all()).toEqual([])
  })

  it('keeps explicit purge protection and lets Empty Archive remove independently archived profiles first', async () => {
    const { base, profile, memory } = await seedPair()
    await lifecycle.archiveAgent(base.id, { archiveSessions: false })
    expire(base.id, 1)
    await expect(lifecycle.purgeAgent(base.id)).rejects.toMatchObject({ code: 'INVALID_OPERATION' })
    expect(await runPurge(true)).toMatchObject({ purged: { agent: 0 } })
    expect(persisted(profile.id)?.deletedAt).toBeNull()
    expect(readFileSync(memory, 'utf8')).toBe(MEMORY)

    await lifecycle.archiveAgent(profile.id, { archiveSessions: false })
    expire(profile.id, 1)
    expect(await runPurge(true)).toMatchObject({ purged: { agent: 2 } })
    expect(persisted(profile.id)).toBeUndefined()
    expect(persisted(base.id)).toBeUndefined()
    expect(existsSync(memory)).toBe(false)
    expect(dbh.db.select().from(agentProviderTable).all()).toEqual([])
  })
})
