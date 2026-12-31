import { insertAgentSessionMessages, setupTestDatabase, seedSessionRoot } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { paintingFileRefTable } from '@data/db/schemas/fileRelations'
import { paintingTable } from '@data/db/schemas/painting'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { jobService } from '@data/services/JobService'
import { paintingService } from '@data/services/PaintingService'
import type { JobContext } from '@main/core/job/types'

const {
  agentJobsServiceMock,
  agentSessionDeliveryServiceMock,
  fileManagerMock,
  notifyDataApiDataChangeMock,
  sweepAgentOrphansMock
} = vi.hoisted(() => ({
  agentJobsServiceMock: { reconcileAgentSchedules: vi.fn(async () => 0) },
  agentSessionDeliveryServiceMock: { purgeExpiredSessions: vi.fn(), purgeExpiredAgents: vi.fn() },
  fileManagerMock: {
    runSweep: vi.fn(async () => ({
      outcome: 'completed',
      entryCleanup: { outcome: 'completed', candidates: 0, deleted: 0, hasPendingWork: false }
    }))
  },
  notifyDataApiDataChangeMock: vi.fn(),
  sweepAgentOrphansMock: vi.fn(async () => ({ removed: [], failedDrivers: [] }))
}))

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

// Mock the agent-dir sweep so its post-commit failure path can be exercised
// without touching the real filesystem; the default resolves (clean run) so
// existing tests behave identically.
vi.mock('@main/ai/agents/agentOrphanSweep', () => ({ sweepAgentOrphans: sweepAgentOrphansMock }))

// The unified application mock does not carry feature services (FileManager is
// not in defaultServiceInstances) — route it locally, everything else falls
// through to the standard infrastructure mocks.
vi.mock('@application', async () => {
  const { createMockApplication } = await import('@test-mocks/main/application')
  const application = createMockApplication()
  const container = application.getContainer()
  application.get.mockImplementation((name: string) => {
    if (name === 'AgentJobsService') return agentJobsServiceMock
    if (name === 'AgentLifecycleService')
      return {
        ...agentSessionDeliveryServiceMock,
        reconcile: agentJobsServiceMock.reconcileAgentSchedules,
        sweepOrphans: sweepAgentOrphansMock
      }
    if (name === 'FileManager') return fileManagerMock
    return container.get(name)
  })
  return { application, serviceList: [] }
})

const { trashPurgeJobHandler } = await import('../trashPurgeJobHandler')

const DAY = 86_400_000
/** Older than the default 30-day retention. */
const OLD = Date.now() - 40 * DAY
/** Trashed, but still inside the retention window. */
const RECENT = Date.now() - 1 * DAY

function makeCtx(input: { emptyAll?: boolean } = {}, createdAt = Date.now()): JobContext<{ emptyAll?: boolean }> {
  const job = jobService.create({
    type: 'trash.purge',
    queue: 'trash.purge',
    status: 'running',
    input,
    createdAt,
    scheduledAt: createdAt
  })
  return {
    jobId: job.id,
    input,
    attempt: 1,
    parentId: null,
    signal: new AbortController().signal,
    metadata: {},
    patchMetadata: vi.fn(async () => undefined),
    reportProgress: vi.fn(),
    logger: mockMainLoggerService as never
  }
}

describe('trashPurgeJobHandler', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    agentJobsServiceMock.reconcileAgentSchedules.mockClear()
    agentJobsServiceMock.reconcileAgentSchedules.mockImplementation(async () => 0)
    agentSessionDeliveryServiceMock.purgeExpiredAgents.mockImplementation(async (cutoffMs: number, limit: number) => {
      const impact = dbh.db.transaction((tx) => agentService.purgeExpiredTx(tx, cutoffMs, limit))
      agentService.notifyPurged(impact)
      return { purgedIds: impact.purgedIds, hasMore: impact.purgedIds.length === limit }
    })
    agentSessionDeliveryServiceMock.purgeExpiredSessions.mockClear()
    agentSessionDeliveryServiceMock.purgeExpiredSessions.mockImplementation(async (cutoffMs: number, limit: number) => {
      const ids = agentSessionService.listExpiredTrashIds(cutoffMs, limit)
      const purgedIds = dbh.db.transaction((tx) => agentSessionService.purgeExpiredByIdsTx(tx, ids, cutoffMs))
      agentSessionService.notifyPurged(purgedIds)
      return { purgedIds, hasMore: ids.length === limit, deferredWorkspacePaths: [] }
    })
    fileManagerMock.runSweep.mockClear()
    fileManagerMock.runSweep.mockImplementation(async () => ({
      outcome: 'completed',
      entryCleanup: { outcome: 'completed', candidates: 0, deleted: 0, hasPendingWork: false }
    }))
    sweepAgentOrphansMock.mockClear()
    sweepAgentOrphansMock.mockImplementation(async () => ({ removed: [], failedDrivers: [] }))
    notifyDataApiDataChangeMock.mockClear()
    MockMainPreferenceServiceUtils.resetMocks()
  })

  async function seedFileEntry(id: string, deletedAt: number | null, origin: 'internal' | 'external' = 'internal') {
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin,
      name: id,
      ext: 'txt',
      size: origin === 'internal' ? 1 : null,
      externalPath: origin === 'external' ? `/Users/me/${id}.txt` : null,
      deletedAt,
      createdAt: 1,
      updatedAt: 1
    })
  }

  /** Seeds one expired + one recently-trashed + one active row per domain. */
  async function seedWorld() {
    // --- agents + sessions + session messages ---
    await dbh.db.insert(agentTable).values([
      { id: 'agent-live', type: 'claude-code', name: 'live', instructions: 'i', orderKey: 'a0' },
      { id: 'agent-expired', type: 'claude-code', name: 'expired', instructions: 'i', orderKey: 'a1', deletedAt: OLD }
    ])
    await dbh.db.insert(agentWorkspaceTable).values([
      { id: 'ws-expired', name: 'ws-expired', path: '/tmp/trash-purge-test/ws-expired', orderKey: 'a0' },
      { id: 'ws-recent', name: 'ws-recent', path: '/tmp/trash-purge-test/ws-recent', orderKey: 'a1' }
    ])
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-expired',
        agentId: 'agent-live',
        name: 'expired',
        workspaceId: 'ws-expired',
        orderKey: 'a0',
        deletedAt: OLD
      },
      {
        id: 'session-recent',
        agentId: 'agent-live',
        name: 'recent',
        workspaceId: 'ws-recent',
        orderKey: 'a1',
        deletedAt: RECENT
      }
    ])
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'session-expired'),
      id: 'asm-expired',
      sessionId: 'session-expired',
      role: 'user',
      data: { parts: [] },
      status: 'success'
    })

    // --- paintings + output refs ---
    await dbh.db.insert(paintingTable).values([
      { id: 'painting-expired', providerId: 'p', prompt: 'x', orderKey: 'a0', deletedAt: OLD },
      { id: 'painting-recent', providerId: 'p', prompt: 'y', orderKey: 'a1', deletedAt: RECENT }
    ])
    await seedFileEntry('019606a0-0000-7000-8000-00000000bb01', null)
    await seedFileEntry('019606a0-0000-7000-8000-00000000bb02', null)
    await dbh.db.insert(paintingFileRefTable).values([
      {
        id: 'pfr-expired',
        fileEntryId: '019606a0-0000-7000-8000-00000000bb01',
        sourceId: 'painting-expired',
        role: 'output'
      },
      {
        id: 'pfr-recent',
        fileEntryId: '019606a0-0000-7000-8000-00000000bb02',
        sourceId: 'painting-recent',
        role: 'output'
      }
    ])

    // --- file entries ---
    await seedFileEntry('019606a0-0000-7000-8000-00000000cc01', OLD)
    await seedFileEntry('019606a0-0000-7000-8000-00000000cc02', RECENT)
    await seedFileEntry('019606a0-0000-7000-8000-00000000cc03', null, 'external')
  }

  const allIds = (rows: Array<{ id: string }>) => rows.map((row) => row.id)

  it('purges expired rows across all domains, keeps unexpired ones, and fires FK cascades', async () => {
    await seedWorld()

    let expiredPaintingRowsAtSweepTime = -1
    let expiredAgentRowsAtScheduleSweepTime = -1
    agentJobsServiceMock.reconcileAgentSchedules.mockImplementation(async () => {
      expiredAgentRowsAtScheduleSweepTime = dbh.db
        .select({ id: agentTable.id })
        .from(agentTable)
        .where(eq(agentTable.id, 'agent-expired'))
        .all().length
      return 0
    })
    fileManagerMock.runSweep.mockImplementation(async () => {
      // Captures ordering: by the time the file sweep runs, the DB purge of
      // every domain must already be committed.
      expiredPaintingRowsAtSweepTime = dbh.db
        .select({ id: paintingTable.id })
        .from(paintingTable)
        .where(eq(paintingTable.id, 'painting-expired'))
        .all().length
      return {
        outcome: 'completed',
        entryCleanup: { outcome: 'completed', candidates: 0, deleted: 0, hasPendingWork: false }
      }
    })

    const ctx = makeCtx({})
    const result = await trashPurgeJobHandler.execute(ctx)

    expect(result).toEqual({
      skipped: false,
      reclaimed: true,
      retainedReferencedFileCount: 0,
      purged: {
        session: 1,
        agent: 1,
        painting: 1,
        fileEntry: 1
      }
    })

    // sessions: expired gone with its messages cascaded, recent retained
    expect(allIds(dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all())).toEqual([
      'session-recent'
    ])
    expect(dbh.db.select().from(agentSessionMessageTable).all()).toEqual([])

    // agents
    expect(allIds(dbh.db.select({ id: agentTable.id }).from(agentTable).all())).toEqual(['agent-live'])

    // paintings: expired gone with its ref cascaded, recent keeps its ref
    expect(allIds(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all())).toEqual(['painting-recent'])
    expect(allIds(dbh.db.select({ id: paintingFileRefTable.id }).from(paintingFileRefTable).all())).toEqual([
      'pfr-recent'
    ])

    // file entries: expired internal gone; recent internal + external retained
    const fileIds = allIds(dbh.db.select({ id: fileEntryTable.id }).from(fileEntryTable).all())
    expect(fileIds).not.toContain('019606a0-0000-7000-8000-00000000cc01')
    expect(fileIds).toContain('019606a0-0000-7000-8000-00000000cc02')
    expect(fileIds).toContain('019606a0-0000-7000-8000-00000000cc03')

    // disk sweep ran after all DB purge transactions committed
    expect(agentJobsServiceMock.reconcileAgentSchedules).toHaveBeenCalledTimes(1)
    expect(expiredAgentRowsAtScheduleSweepTime).toBe(0)
    expect(fileManagerMock.runSweep).toHaveBeenCalledTimes(1)
    expect(expiredPaintingRowsAtSweepTime).toBe(0)
    expect(ctx.reportProgress).toHaveBeenLastCalledWith(100)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        { endpoint: '/agent-sessions/:sessionId/messages', kind: 'membership' },
        { endpoint: '/agent-sessions/:sessionId/messages/:messageId' },
        { endpoint: '/ai-usage-records/local', kind: 'membership' },
        { endpoint: '/agent-sessions/:sessionId/cost', routeParams: { sessionId: 'session-expired' } }
      ])
    )
  })

  it('purges domains in RFC §6 order: session → agent → painting → file entry', async () => {
    const { fileEntryService } = await import('@data/services/FileEntryService')

    const serviceSpies = [
      vi.spyOn(agentService, 'purgeExpiredTx'),
      vi.spyOn(paintingService, 'purgeExpiredTx'),
      vi.spyOn(fileEntryService, 'purgeExpiredTx')
    ]
    try {
      await trashPurgeJobHandler.execute(makeCtx({}))

      const firstCallOrder = [
        agentSessionDeliveryServiceMock.purgeExpiredSessions.mock.invocationCallOrder[0],
        ...serviceSpies.map((spy) => spy.mock.invocationCallOrder[0])
      ]
      expect(firstCallOrder.every((order) => order !== undefined)).toBe(true)
      expect(firstCallOrder).toEqual([...firstCallOrder].sort((a, b) => a - b))
    } finally {
      for (const spy of serviceSpies) spy.mockRestore()
    }
  })

  it('keeps draining a domain in batches until a batch comes back short', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({
      id: `painting-bulk-${String(i).padStart(4, '0')}`,
      providerId: 'p',
      prompt: 'bulk',
      orderKey: `a${i}`,
      deletedAt: OLD
    }))
    for (let i = 0; i < rows.length; i += 100) {
      await dbh.db.insert(paintingTable).values(rows.slice(i, i + 100))
    }

    const spy = vi.spyOn(paintingService, 'purgeExpiredTx')
    try {
      const result = await trashPurgeJobHandler.execute(makeCtx({}))

      // 501 expired rows with batch size 500 → one full batch + one short batch.
      expect(spy).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject({ skipped: false, purged: expect.objectContaining({ painting: 501 }) })
      expect(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all()).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it('publishes a committed batch even if the next batch fails', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: `painting-partial-${String(i).padStart(4, '0')}`,
      providerId: 'p',
      prompt: 'partial',
      orderKey: `a${i}`,
      deletedAt: OLD
    }))
    for (let i = 0; i < rows.length; i += 100) {
      await dbh.db.insert(paintingTable).values(rows.slice(i, i + 100))
    }

    const purgeExpiredTx = paintingService.purgeExpiredTx.bind(paintingService)
    const spy = vi
      .spyOn(paintingService, 'purgeExpiredTx')
      .mockImplementationOnce(purgeExpiredTx)
      .mockImplementationOnce(() => {
        throw new Error('second painting batch failed')
      })
    try {
      await expect(trashPurgeJobHandler.execute(makeCtx({}))).rejects.toThrow('second painting batch failed')

      expect(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all()).toEqual([])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('publishes session and channel projections detached by an Agent retention batch', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'agent-impact-expired',
      type: 'claude-code',
      name: 'expired',
      instructions: 'i',
      orderKey: 'a0',
      deletedAt: OLD
    })
    await dbh.db.insert(agentWorkspaceTable).values({
      id: 'workspace-agent-impact',
      name: 'Workspace',
      path: '/tmp/trash-purge-test/workspace-agent-impact',
      orderKey: 'a0'
    })
    await dbh.db.insert(agentSessionTable).values({
      id: 'session-agent-impact',
      agentId: 'agent-impact-expired',
      name: 'Session',
      workspaceId: 'workspace-agent-impact',
      orderKey: 'a0'
    })
    await dbh.db.insert(agentChannelTable).values({
      id: 'channel-agent-impact',
      type: 'telegram',
      name: 'Channel',
      agentId: 'agent-impact-expired',
      workspace: { type: 'system' },
      config: {}
    })
    notifyDataApiDataChangeMock.mockClear()

    await trashPurgeJobHandler.execute(makeCtx({}))

    expect(
      dbh.db
        .select({ agentId: agentSessionTable.agentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, 'session-agent-impact'))
        .get()
    ).toEqual({ agentId: null })
    expect(
      dbh.db
        .select({ agentId: agentChannelTable.agentId })
        .from(agentChannelTable)
        .where(eq(agentChannelTable.id, 'channel-agent-impact'))
        .get()
    ).toEqual({ agentId: null })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['session-agent-impact'] },
      {
        endpoint: '/agent-sessions',
        kind: 'order',
        dimension: 'lastActivityAt',
        entityIds: ['session-agent-impact']
      },
      { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-agent-impact'] },
      { endpoint: '/agent-sessions/latest' }
    ])
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agent-channels', kind: 'projection', entityIds: ['channel-agent-impact'] },
      { endpoint: '/agent-channels/:channelId', entityIds: ['channel-agent-impact'] }
    ])
  })

  it('continues Session pagination when a full candidate page purges fewer rows', async () => {
    const firstPage = Array.from({ length: 499 }, (_, index) => `session-first-${index}`)
    agentSessionDeliveryServiceMock.purgeExpiredSessions
      .mockResolvedValueOnce({ purgedIds: firstPage, hasMore: true, deferredWorkspacePaths: [] })
      .mockResolvedValueOnce({ purgedIds: ['session-tail'], hasMore: false, deferredWorkspacePaths: [] })

    const result = await trashPurgeJobHandler.execute(makeCtx({}))

    expect(agentSessionDeliveryServiceMock.purgeExpiredSessions).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ purged: expect.objectContaining({ session: 500 }) })
  })

  it('swallows post-commit disk-sweep failures (RFC §6: logged, never thrown)', async () => {
    await seedWorld()
    // Both post-commit reclamation sweeps blow up; the handler must still
    // resolve with the committed purge counts rather than reject.
    fileManagerMock.runSweep.mockRejectedValueOnce(new Error('disk unlink failed'))
    sweepAgentOrphansMock.mockRejectedValueOnce(new Error('rmdir failed'))

    const ctx = makeCtx({})
    const result = await trashPurgeJobHandler.execute(ctx)

    // DB purge stays committed even though disk reclamation errored.
    expect(result).toMatchObject({ skipped: false, purged: expect.objectContaining({ painting: 1 }) })
    expect(allIds(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all())).not.toContain('painting-expired')
    // Both sweeps were attempted, and progress still reached 100%.
    expect(fileManagerMock.runSweep).toHaveBeenCalledTimes(1)
    expect(sweepAgentOrphansMock).toHaveBeenCalledTimes(1)
    expect(ctx.reportProgress).toHaveBeenLastCalledWith(100)
  })

  it('keeps every row when retention is 0, but still reclaims disk residue', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('data.trash.retention_days', 0)
    await dbh.db
      .insert(paintingTable)
      .values({ id: 'painting-expired', providerId: 'p', prompt: 'expired', orderKey: 'a0', deletedAt: OLD })

    const result = await trashPurgeJobHandler.execute(makeCtx({}))

    expect(result).toMatchObject({ skipped: true, purged: {} })
    expect(allIds(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all())).toEqual(['painting-expired'])
    // Retention 0 disables the row purge only — permanent deletes still strand runtime
    // state, and it would otherwise never be reclaimed.
    expect(fileManagerMock.runSweep).toHaveBeenCalledTimes(1)
    expect(sweepAgentOrphansMock).toHaveBeenCalledTimes(1)
    expect(agentJobsServiceMock.reconcileAgentSchedules).toHaveBeenCalledTimes(1)
  })

  it('emptyAll purges previously trashed rows regardless of retention, sparing active rows', async () => {
    // retention 0 would normally disable the purge — emptyAll must override it.
    MockMainPreferenceServiceUtils.setPreferenceValue('data.trash.retention_days', 0)
    await dbh.db.insert(paintingTable).values([
      {
        id: 'painting-just-trashed',
        providerId: 'p',
        prompt: 'fresh trash',
        orderKey: 'a0',
        deletedAt: Date.now() - 1000
      },
      { id: 'painting-active', providerId: 'p', prompt: 'active', orderKey: 'a1' }
    ])

    const result = await trashPurgeJobHandler.execute(makeCtx({ emptyAll: true }))

    expect(result).toMatchObject({ skipped: false, purged: expect.objectContaining({ painting: 1 }) })
    expect(allIds(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all())).toEqual(['painting-active'])
    expect(fileManagerMock.runSweep).toHaveBeenCalledTimes(1)
    expect(agentSessionDeliveryServiceMock.purgeExpiredAgents).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      {
        cascadeCustomAcpOrphans: false
      }
    )
  })

  it('passes cascadeCustomAcpOrphans: true for scheduled retention purges', async () => {
    await trashPurgeJobHandler.execute(makeCtx({ emptyAll: false }))
    expect(agentSessionDeliveryServiceMock.purgeExpiredAgents).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      {
        cascadeCustomAcpOrphans: true
      }
    )
  })

  it('refuses an unbounded manual purge when its saved job cannot be found', async () => {
    await dbh.db
      .insert(paintingTable)
      .values({ id: 'keep-trash', providerId: 'p', prompt: 'keep', orderKey: 'a0', deletedAt: OLD })
    const ctx = makeCtx({ emptyAll: true })
    ctx.jobId = 'missing-job-id'

    await expect(trashPurgeJobHandler.execute(ctx)).rejects.toThrow('Missing Empty Archive job')
    expect(allIds(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all())).toEqual(['keep-trash'])
  })

  it('emptyAll with a persisted cutoff spares rows trashed after the confirmation', async () => {
    // The replay contract: a manual empty-all interrupted and retried after a
    // restart must delete only what was in the Bin at confirmation time — rows
    // trashed later require a fresh confirmation.
    MockMainPreferenceServiceUtils.setPreferenceValue('data.trash.retention_days', 0)
    const confirmedAt = Date.now() - 60_000
    await dbh.db.insert(paintingTable).values([
      { id: 'painting-before-confirm', providerId: 'p', prompt: 'old', orderKey: 'a0', deletedAt: confirmedAt - 1000 },
      { id: 'painting-after-confirm', providerId: 'p', prompt: 'new', orderKey: 'a1', deletedAt: confirmedAt + 1000 },
      { id: 'painting-active', providerId: 'p', prompt: 'active', orderKey: 'a2' }
    ])

    const result = await trashPurgeJobHandler.execute(makeCtx({ emptyAll: true }, confirmedAt))

    expect(result).toMatchObject({ skipped: false, purged: expect.objectContaining({ painting: 1 }) })
    expect(allIds(dbh.db.select({ id: paintingTable.id }).from(paintingTable).all()).sort()).toEqual([
      'painting-active',
      'painting-after-confirm'
    ])
  })

  it('emptyAll keeps referenced trashed files and reports how many remain', async () => {
    const held = '019606a0-0000-7000-8000-00000000dd01'
    const free = '019606a0-0000-7000-8000-00000000dd02'
    const later = '019606a0-0000-7000-8000-00000000dd03'
    const now = Date.now()
    await dbh.db
      .insert(paintingTable)
      .values({ id: 'painting-file-holder', providerId: 'p', prompt: 'holder', orderKey: 'a0' })
    await seedFileEntry(held, OLD)
    await seedFileEntry(free, OLD)
    await seedFileEntry(later, now)
    await dbh.db.insert(paintingFileRefTable).values({
      id: 'pfr-trash-held',
      fileEntryId: held,
      sourceId: 'painting-file-holder',
      role: 'output'
    })

    const result = await trashPurgeJobHandler.execute(makeCtx({ emptyAll: true }, now))

    expect(result).toMatchObject({
      purged: expect.objectContaining({ fileEntry: 1 }),
      retainedReferencedFileCount: 1
    })
    expect(allIds(dbh.db.select({ id: fileEntryTable.id }).from(fileEntryTable).all()).sort()).toEqual([held, later])
  })

  it('reports reclaimed: false when session purge defers workspace cleanup', async () => {
    agentSessionDeliveryServiceMock.purgeExpiredSessions.mockResolvedValueOnce({
      purgedIds: ['session-1'],
      hasMore: false,
      deferredWorkspacePaths: ['/mock/workspaces/session-1']
    })

    const result = await trashPurgeJobHandler.execute(makeCtx({}))

    expect(result).toMatchObject({
      purged: expect.objectContaining({ session: 1 }),
      reclaimed: false
    })
  })

  it('does not report reclamation complete when entry cleanup still has pending work', async () => {
    fileManagerMock.runSweep.mockImplementationOnce(async () => ({
      outcome: 'completed',
      entryCleanup: { outcome: 'completed', candidates: 100, deleted: 100, hasPendingWork: true }
    }))

    const result = await trashPurgeJobHandler.execute(makeCtx({ emptyAll: true }))

    expect(result).toMatchObject({ reclaimed: false })
  })
})
