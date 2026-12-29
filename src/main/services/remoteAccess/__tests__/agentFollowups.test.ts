import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockFileIntakeUtils } from '@test-mocks/main/FileIntakeService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { jsonRpcResponseSchema } from '@cherrystudio/remote-protocol'
import {
  agentEventBatchSchema as legacyBatchSchema,
  applyAgentEvents as applyLegacyEvents,
  installAgentCheckpoint as installLegacyCheckpoint
} from '@cherrystudio/remote-protocol-v0/agent'
import {
  agentUploadLimits,
  type AgentCheckpointPage,
  type AgentMethod,
  type AgentParams,
  type AgentResult,
  type AgentProjection,
  applyAgentEvents,
  installAgentCheckpoint
} from '@cherrystudio/remote-protocol/agent'
import { createDeviceIdentity, deviceIdentityId, type SecureChannel } from '@cherrystudio/remote-transport'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { ComposerFollowupQueueService } from '@main/ai/ComposerFollowupQueueService'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { FileIntakeService, FileManager } from '@main/services/file'
import {
  AGENT_SESSION_FOLLOWUPS_CACHE_KEY,
  type AgentSessionFollowup,
  type AgentSessionFollowupChange
} from '@shared/ai/agentSessionFollowups'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'

import { RemoteAgentHub } from '../agentJournal'
import { AttachmentPresenceService } from '../AttachmentPresenceService'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'
import { attachSessionSyncBridge } from '../sessionSyncBridge'

const streams = new Map<string, boolean>()
const followupsChanged = new Emitter<string>()
const durableRevisions = new Map<string, number>()
const steerableSessions = new Map<string, boolean>()
const activeTurns = new Map<string, string>()
const durableState = new Map<
  string,
  { items: AgentSessionFollowup[]; paused: boolean; editingIds: Set<string>; canSteer: boolean }
>()
const retainedEntries = new Map<string, { disposed: number }>()
const fake = {
  streams,
  followupsChanged,
  durableRevisions,
  steerableSessions,
  activeTurns,
  durableState,
  retainedEntries,
  dispatchCalls: [] as Array<{
    topicId: string
    followUp?: boolean
    requireBusy?: boolean
    requireNativeSteer?: boolean
    expectedTurnId?: string
    userMessageParts: CherryMessagePart[]
    userMessageId?: string
  }>,
  manager: {
    dispatch: vi.fn(async (_listener: unknown, req: any) => {
      fake.dispatchCalls.push({
        topicId: req.topicId,
        followUp: req.followUp,
        requireBusy: req.requireBusy,
        requireNativeSteer: req.requireNativeSteer,
        expectedTurnId: req.expectedTurnId,
        userMessageParts: req.userMessageParts,
        userMessageId: req.userMessageId
      })
      if (req.verifyExecution && !req.verifyExecution()) {
        return { mode: 'blocked' as const, reason: 'busy' as const }
      }
      const sessionId = String(req.topicId).replace(/^agent-session:/, '')
      if (req.expectedTurnId !== undefined && fake.activeTurns.get(sessionId) !== req.expectedTurnId) {
        return { mode: 'blocked' as const, reason: 'busy' as const }
      }
      if (req.requireNativeSteer && !fake.runtime.canSteerFollowups(sessionId)) {
        return { mode: 'blocked' as const, reason: 'busy' as const }
      }
      if (req.requireBusy && !fake.streams.get(req.topicId)) {
        return { mode: 'blocked' as const, reason: 'busy' as const }
      }
      return { mode: 'started' as const }
    }),
    withDispatchLock: vi.fn(async (_topic: string, run: () => Promise<unknown>) => run()),
    whenTerminalDispatchSettled: async () => {},
    isWriteQuiesced: false,
    hasLiveStream: (topicId: string) => Boolean(fake.streams.get(topicId)),
    hasUnsettledTopicWork: (topicId: string) => Boolean(fake.streams.get(topicId)),
    addListener: () => false
  },
  runtime: {
    onFollowupsChanged: followupsChanged.event,
    getFollowupQueueRevision: (sessionId: string) => durableRevisions.get(sessionId) ?? 0,
    getActiveSteerableTurnId: (sessionId: string) =>
      fake.runtime.canSteerFollowups(sessionId) ? fake.activeTurns.get(sessionId) : undefined,
    canSteerFollowups: (sessionId: string) => {
      if (durableState.has(sessionId)) return durableState.get(sessionId)!.canSteer
      return steerableSessions.get(sessionId) ?? false
    },
    getSessionBusyState: (sessionId: string) =>
      fake.streams.get(buildAgentSessionTopicId(sessionId))
        ? ({ busy: true, reason: 'foreground_busy' } as const)
        : ({ busy: false } as const),
    changeFollowups: vi.fn(async (topicId: string, change: AgentSessionFollowupChange) => {
      const sessionId = topicId.replace(/^agent-session:/, '')
      const state = durableState.get(sessionId)
      if (!state) return false
      if (change.type === 'resume') {
        state.paused = false
        syncDurableCache(sessionId)
        return true
      }
      if (change.type === 'reorder') {
        const current = state.items.map((item) => item.id)
        if (change.before.length !== current.length || change.before.some((id, idx) => id !== current[idx]))
          return false
        const byId = new Map(state.items.map((item) => [item.id, item]))
        state.items = change.after.map((id) => byId.get(id)!)
        syncDurableCache(sessionId)
        return true
      }
      if (change.type === 'withdraw') {
        const idx = state.items.findIndex((item) => item.id === change.inputId)
        if (idx === -1) return false
        state.items.splice(idx, 1)
        syncDurableCache(sessionId)
        return true
      }
      if (change.type === 'steer') {
        if (!state.canSteer) return false
        const idx = state.items.findIndex((item) => item.id === change.inputId)
        if (idx === -1 || state.editingIds.has(change.inputId)) return false
        state.items.splice(idx, 1)
        syncDurableCache(sessionId)
        return true
      }
      return false
    }),
    editFollowupAtomic: vi.fn(
      async (sessionId: string, inputId: string, expectedRevision: number, parts: CherryMessagePart[]) => {
        const state = durableState.get(sessionId)
        if (!state) return { ok: false as const, reason: 'unavailable' as const }
        const idx = state.items.findIndex((item) => item.id === inputId)
        if (idx === -1 || state.editingIds.has(inputId) || state.items[idx].revision !== expectedRevision) {
          return { ok: false as const, reason: 'conflict' as const }
        }
        state.items[idx] = {
          id: inputId,
          revision: expectedRevision + 1,
          parts
        }
        syncDurableCache(sessionId)
        return { ok: true as const }
      }
    )
  },
  files: {
    publishIntake: vi.fn(),
    getById: vi.fn(),
    createInternalEntry: vi.fn(),
    getUrl: vi.fn((id: string) => `file:///internal/${id}`),
    getPhysicalPath: vi.fn((id: string) => `/internal/${id}`),
    getMetadata: vi.fn(async () => ({ kind: 'file' as const, mime: 'text/plain', size: 4, mtimeMs: 1 })),
    retainTemporaryEntry: vi.fn((id: string) => {
      const record = fake.retainedEntries.get(id) ?? { disposed: 0 }
      fake.retainedEntries.set(id, record)
      return {
        dispose: () => {
          record.disposed += 1
        }
      }
    })
  },
  windows: {
    onWindowDestroyed: vi.fn(() => ({ dispose: vi.fn() })),
    onWindowReleasedToPool: vi.fn(() => ({ dispose: vi.fn() }))
  }
}

function syncDurableCache(sessionId: string): void {
  const state = fake.durableState.get(sessionId)
  if (!state) return
  const topicId = buildAgentSessionTopicId(sessionId)
  application.get('CacheService').setShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(topicId), {
    items: state.items.map((item) => ({
      ...item,
      ...(state.editingIds.has(item.id) ? { editing: true as const } : {})
    })),
    paused: state.paused
  })
  fake.durableRevisions.set(sessionId, (fake.durableRevisions.get(sessionId) ?? 0) + 1)
  fake.followupsChanged.fire(sessionId)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('Remote Access follow-up queue and steering RPCs (#30657)', () => {
  const dbh = setupTestDatabase()
  let tempDir: string
  let hub: RemoteAgentHub
  let channel: SecureChannel
  let connection: RemoteConnection
  let composerQueue: ComposerFollowupQueueService
  let presence: AttachmentPresenceService
  let intake: FileIntakeService
  let syncBridge: { dispose(): void }
  let outbound: unknown[]
  let composerSessionId: string
  let durableSessionId: string
  let deviceId: string

  async function call<M extends AgentMethod>(method: M, params: AgentParams<M>): Promise<AgentResult<M>> {
    const raw = await connection.rpc.receive({ jsonrpc: '2.0', id: randomUUID(), method, params }, undefined)
    const parsed = jsonRpcResponseSchema.parse(raw)
    if ('error' in parsed) throw parsed.error
    return parsed.result as AgentResult<M>
  }

  async function callRaw(method: string, params: unknown) {
    const raw = await connection.rpc.receive({ jsonrpc: '2.0', id: randomUUID(), method, params }, undefined)
    return jsonRpcResponseSchema.parse(raw)
  }

  async function uploadTextFile(
    filename: string,
    content: string
  ): Promise<{ uploadId: string; sha256: string; bytes: Buffer }> {
    const bytes = Buffer.from(content, 'utf8')
    const digest = sha256Hex(bytes)
    const uploadId = randomUUID()
    const prepared = await call('agent.uploads.prepare', {
      uploadId,
      filename,
      mediaType: 'text/plain',
      byteLength: bytes.length,
      checksumAlgorithm: 'sha256'
    })
    await connection.receiveUpload({
      kind: 'upload',
      uploadId,
      writerEpoch: prepared.writerEpoch,
      offset: '0',
      requestId: randomUUID(),
      bytes
    })
    await call('agent.uploads.complete', {
      uploadId,
      writerEpoch: prepared.writerEpoch,
      expectedSha256: digest
    })
    await expect.poll(async () => (await call('agent.uploads.get', { uploadId })).state).toBe('ready')
    return { uploadId, sha256: digest, bytes }
  }

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    MockApplicationUtils.resetServices()
    fake.streams.clear()
    fake.durableRevisions.clear()
    fake.steerableSessions.clear()
    fake.activeTurns.clear()
    fake.durableState.clear()
    fake.retainedEntries.clear()
    fake.dispatchCalls.length = 0
    vi.clearAllMocks()

    tempDir = await mkdtemp(path.join(tmpdir(), 'cherry-remote-followups-'))

    const peerIdentity = deviceIdentityId(await createDeviceIdentity())
    channel = {
      protocolVersion: 1,
      offeredVersions: [1],
      remoteIdentity: peerIdentity,
      read: async () => {
        throw new Error('not used')
      },
      write: async (value) => {
        outbound.push(value)
      },
      close: async () => {},
      abort: () => {}
    }
    outbound = []

    const files = new FileManager()
    Object.assign(fake.files, { intakes: files.intakes })
    MockApplicationUtils.setService('AiStreamManager', fake.manager)
    MockApplicationUtils.setService('AgentSessionRuntimeService', fake.runtime)
    MockApplicationUtils.setService('FileManager', fake.files)
    MockApplicationUtils.setService('WindowManager', fake.windows)
    MockApplicationUtils.setService('AgentSessionDeliveryService', { kick: vi.fn() })
    MockApplicationUtils.setService('IpcApiService', { broadcast: vi.fn() })
    vi.spyOn(application, 'getPath').mockImplementation((...args: unknown[]) => {
      const key = typeof args[0] === 'string' ? args[0] : 'files'
      const filename = typeof args[1] === 'string' ? args[1] : undefined
      return filename ? path.join(tempDir, key, filename) : path.join(tempDir, key)
    })
    await mkdir(application.getPath('feature.files.data'), { recursive: true })
    fake.files.publishIntake.mockImplementation((input) => files.publishIntake(input))
    fake.files.getById.mockImplementation((id) => files.getById(id))
    fake.files.getPhysicalPath.mockImplementation((id) => files.getPhysicalPath(id))
    fake.files.getUrl.mockImplementation((id) => pathToFileURL(files.getPhysicalPath(id)).href)
    fake.files.retainTemporaryEntry.mockImplementation((id: string) => {
      const real = files.retainTemporaryEntry(id)
      const record = fake.retainedEntries.get(id) ?? { disposed: 0 }
      fake.retainedEntries.set(id, record)
      return {
        dispose: () => {
          record.disposed += 1
          real.dispose()
        }
      }
    })

    intake = new FileIntakeService()
    MockFileIntakeUtils.setImplementation(intake)
    MockApplicationUtils.setService('FileIntakeService', intake)

    presence = new AttachmentPresenceService()
    ;(presence as unknown as { onInit(): void }).onInit()
    MockApplicationUtils.setService('AttachmentPresenceService', presence)

    composerQueue = new ComposerFollowupQueueService()
    ;(composerQueue as unknown as { onInit(): void }).onInit()
    MockApplicationUtils.setService('ComposerFollowupQueueService', composerQueue)

    dbh.db
      .insert(agentTable)
      .values([
        { id: 'agent-composer', name: 'Claude Agent', type: 'claude-code', instructions: '', orderKey: 'a0' },
        { id: 'agent-durable', name: 'Pi Durable Agent', type: 'pi-durable', instructions: '', orderKey: 'a1' }
      ])
      .run()

    composerSessionId = agentSessionService.create({
      agentId: 'agent-composer',
      name: 'Composer Session',
      workspace: { type: 'system' }
    }).id
    durableSessionId = agentSessionService.create({
      agentId: 'agent-durable',
      name: 'Durable Session',
      workspace: { type: 'system' }
    }).id

    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Phone',
      platform: 'ios',
      peerIdentity,
      capabilities: ['agent']
    })
    deviceId = device.id

    hub = new RemoteAgentHub()
    syncBridge = attachSessionSyncBridge(hub)
    connection = new RemoteConnection(
      channel,
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop-1', endpoints: [], relay: null })
    )

    const hello = await callRaw('connection.hello', { protocolVersions: [1] })
    expect('result' in hello).toBe(true)
    const auth = await callRaw('connection.authenticate', { deviceId })
    expect('result' in auth).toBe(true)
  })

  afterEach(async () => {
    syncBridge?.dispose()
    connection?.dispose()
    hub?.dispose()
    ;(composerQueue as unknown as { onStop(): void })?.onStop()
    if (tempDir) await rm(tempDir, { recursive: true, force: true })
  })

  it('supports all 7 RPCs on ComposerFollowupQueueService with attachments, revisions, guards, and idempotency', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    fake.steerableSessions.set(composerSessionId, true)
    fake.activeTurns.set(composerSessionId, 'turn-composer-1')
    const executionId = hub.journal(composerSessionId).ensureExecution('exec-composer-1').executionId

    // Initial summary & list.
    const initial = await call('agent.sessions.get', { sessionId: composerSessionId })
    expect(initial.session.followups).toEqual({
      revision: '0',
      count: 0,
      paused: false,
      persistence: 'memory',
      canPause: true,
      canSteer: true
    })

    // Enqueue #1 with uploaded attachment and selectionId presence tracking.
    const file1 = await uploadTextFile('plan.txt', 'step 1')
    const selectionId = randomUUID()
    await call('agent.attachments.present', {
      selectionId,
      sessionId: composerSessionId,
      sequence: '1',
      items: [
        {
          attachmentId: 'sel-att-1',
          uploadId: file1.uploadId,
          filename: 'plan.txt',
          mediaType: 'text/plain',
          byteLength: file1.bytes.length
        }
      ]
    })

    const enqueueCmd1 = randomUUID()
    const enqueueParams1: AgentParams<'agent.followups.enqueue'> = {
      commandId: enqueueCmd1,
      sessionId: composerSessionId,
      text: 'First follow-up',
      attachments: [{ uploadId: file1.uploadId }],
      selectionId,
      mode: 'queue',
      expectedExecutionId: executionId
    }
    const receipt1 = await call('agent.followups.enqueue', enqueueParams1)
    expect(receipt1.status).toBe('applied')
    const f1Id = (receipt1.result as { followupId: string }).followupId

    // Replay same commandId with same body -> returns exact same receipt without duplicating.
    const replay1 = await call('agent.followups.enqueue', enqueueParams1)
    expect(replay1).toEqual(receipt1)

    // Same commandId with different body -> IDEMPOTENCY_CONFLICT.
    const conflictReplay = await callRaw('agent.followups.enqueue', { ...enqueueParams1, text: 'Tampered' })
    expect('error' in conflictReplay && conflictReplay.error.data).toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' })

    // Verify FileManager temporary entry retention was acquired.
    expect(fake.files.retainTemporaryEntry).toHaveBeenCalledTimes(1)
    const retainedId1 = fake.files.retainTemporaryEntry.mock.calls[0][0]
    expect(fake.retainedEntries.get(retainedId1)?.disposed).toBe(0)

    // Enqueue #2 (plain text) and verify list pagination + opaque attachment metadata (no host paths).
    const receipt2 = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Second follow-up',
      expectedExecutionId: executionId
    })
    const f2Id = (receipt2.result as { followupId: string }).followupId

    const page1 = await call('agent.followups.list', { sessionId: composerSessionId, limit: 1 })
    expect(page1.items).toHaveLength(1)
    expect(page1.nextCursor).toBeTruthy()
    expect(page1.persistence).toBe('memory')
    expect(page1.canPause).toBe(true)
    expect(page1.canSteer).toBe(true)
    expect(page1.items[0]).toMatchObject({
      followupId: f1Id,
      revision: '0',
      text: 'First follow-up',
      state: 'queued',
      attachments: [
        {
          attachmentId: `file:${retainedId1}`,
          filename: 'plan.txt',
          mediaType: 'text/plain',
          byteLength: String(file1.bytes.length),
          sha256: file1.sha256
        }
      ]
    })
    expect(JSON.stringify(page1)).not.toContain(tempDir)

    const page2 = await call('agent.followups.list', {
      sessionId: composerSessionId,
      cursor: page1.nextCursor!,
      limit: 1
    })
    expect(page2.items.map((item) => item.followupId)).toEqual([f2Id])
    expect(page2.nextCursor).toBeNull()

    // Edit f1: keep text, drop file1, add file2 -> disposes file1 retention and acquires file2.
    const file2 = await uploadTextFile('notes.txt', 'step 2')
    const staleEdit = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: f1Id,
      expectedRevision: '9',
      text: 'Stale edit'
    })
    expect(staleEdit).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const editReceipt = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: f1Id,
      expectedRevision: '0',
      text: 'Edited first',
      retainAttachmentIds: [],
      addAttachments: [{ uploadId: file2.uploadId }]
    })
    expect(editReceipt).toMatchObject({ status: 'applied', result: { followupId: f1Id, revision: '1' } })
    expect(fake.retainedEntries.get(retainedId1)?.disposed).toBe(1)

    // Desktop edit lock causes CONFLICT on remote edit.
    expect(composerQueue.beginEdit(topicId, f2Id, 'desktop-win')).not.toBeNull()
    const lockedEdit = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: f2Id,
      expectedRevision: '0',
      text: 'Blocked by desktop'
    })
    expect(lockedEdit).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(composerQueue.releaseEdit(topicId, f2Id, 'desktop-win')).toBe(true)

    // Reorder: stale order -> CONFLICT, matching order -> applied.
    const staleReorder = await call('agent.followups.reorder', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      expectedOrder: [f2Id, f1Id],
      order: [f1Id, f2Id]
    })
    expect(staleReorder).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const reorderReceipt = await call('agent.followups.reorder', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      expectedOrder: [f1Id, f2Id],
      order: [f2Id, f1Id]
    })
    expect(reorderReceipt).toMatchObject({ status: 'applied', result: { order: [f2Id, f1Id] } })

    // setPaused: stale queueRevision -> CONFLICT, matching -> applied.
    const listedBeforePause = await call('agent.followups.list', { sessionId: composerSessionId })
    const stalePause = await call('agent.followups.setPaused', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      paused: true,
      expectedQueueRevision: '0'
    })
    expect(stalePause).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const pauseReceipt = await call('agent.followups.setPaused', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      paused: true,
      expectedQueueRevision: listedBeforePause.queueRevision
    })
    expect(pauseReceipt).toMatchObject({ status: 'applied', result: { paused: true } })

    // Steer: stale expectedExecutionId or stale expectedRevision -> CONFLICT; valid -> applied.
    const staleExecSteer = await call('agent.followups.steer', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: f1Id,
      expectedRevision: '1',
      expectedExecutionId: 'wrong-exec'
    })
    expect(staleExecSteer).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const steerReceipt = await call('agent.followups.steer', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: f1Id,
      expectedRevision: '1',
      expectedExecutionId: executionId
    })
    expect(steerReceipt).toMatchObject({
      status: 'applied',
      executionId,
      result: { followupId: f1Id, executionId }
    })
    expect(fake.dispatchCalls.at(-1)?.topicId).toBe(topicId)

    // Withdraw remaining f2: stale revision -> CONFLICT, valid -> applied.
    const staleWithdraw = await call('agent.followups.withdraw', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: f2Id,
      expectedRevision: '5'
    })
    expect(staleWithdraw).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const withdrawReceipt = await call('agent.followups.withdraw', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: f2Id,
      expectedRevision: '0'
    })
    expect(withdrawReceipt).toMatchObject({ status: 'applied', result: { followupId: f2Id, withdrawn: true } })
    expect((await call('agent.followups.list', { sessionId: composerSessionId })).items).toEqual([])

    // Direct mode: 'steer' enqueue dispatches without followUp flag.
    const directSteer = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Direct steer',
      mode: 'steer',
      expectedExecutionId: executionId
    })
    expect(directSteer).toMatchObject({ status: 'applied', executionId, result: { mode: 'steer' } })
    expect(fake.dispatchCalls.at(-1)).toMatchObject({ topicId, followUp: undefined })
  })

  it('supports pi-durable backend including PAUSE_UNSUPPORTED, cold-restart staged fallback, and live mutations', async () => {
    // 1. Cold-restart fallback before any live runtime cache exists.
    const coldStaged = agentSessionMessageService.saveMessage({
      sessionId: durableSessionId,
      stageFollowup: true,
      message: {
        role: 'user',
        status: 'success',
        data: {
          parts: [
            { type: 'text', text: 'Recovered from SQLite' },
            withCherryMeta(
              { type: 'file', url: 'file:///secret/host/path.png', mediaType: 'image/png', filename: 'snap.png' },
              { fileEntryId: 'cold-file-1', remoteAttachment: { byteLength: 42, sha256: 'b'.repeat(64) } }
            )
          ]
        }
      }
    })

    const coldList = await call('agent.followups.list', { sessionId: durableSessionId })
    expect(coldList).toMatchObject({
      persistence: 'durable',
      canPause: false,
      canSteer: false,
      paused: false,
      items: [
        {
          followupId: coldStaged.id,
          revision: '0',
          text: 'Recovered from SQLite',
          state: 'queued',
          attachments: [
            {
              attachmentId: 'file:cold-file-1',
              filename: 'snap.png',
              mediaType: 'image/png',
              byteLength: '42',
              sha256: 'b'.repeat(64)
            }
          ]
        }
      ]
    })
    expect(JSON.stringify(coldList)).not.toContain('/secret/host/path.png')

    // 2. Live pi-durable execution & queue.
    const topicId = buildAgentSessionTopicId(durableSessionId)
    fake.streams.set(topicId, true)
    const executionId = hub.journal(durableSessionId).ensureExecution('exec-durable-1').executionId
    fake.durableState.set(durableSessionId, {
      items: [
        { id: 'dur-1', revision: 0, parts: [{ type: 'text', text: 'One' }] },
        { id: 'dur-2', revision: 0, parts: [{ type: 'text', text: 'Two' }] }
      ],
      paused: true,
      editingIds: new Set(),
      canSteer: true
    })
    syncDurableCache(durableSessionId)

    // setPaused(true) rejects with CONFLICT + details { code: 'PAUSE_UNSUPPORTED' }.
    const pauseUnsupported = await call('agent.followups.setPaused', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      paused: true
    })
    expect(pauseUnsupported).toMatchObject({
      status: 'rejected',
      error: { reason: 'CONFLICT', details: { code: 'PAUSE_UNSUPPORTED' } }
    })

    // setPaused(false) resumes the paused durable queue.
    const resumeReceipt = await call('agent.followups.setPaused', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      paused: false,
      expectedQueueRevision: String(fake.durableRevisions.get(durableSessionId))
    })
    expect(resumeReceipt).toMatchObject({ status: 'applied', result: { paused: false } })

    // Enqueue on pi-durable dispatches with followUp: true.
    const enqueueDurable = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      text: 'Durable queued',
      mode: 'queue',
      expectedExecutionId: executionId
    })
    expect(enqueueDurable).toMatchObject({ status: 'applied', executionId, result: { mode: 'queue' } })
    expect(fake.dispatchCalls.at(-1)).toMatchObject({ topicId, followUp: true })

    // Edit on pi-durable uses atomic edit; conflicts when Desktop holds lock.
    fake.durableState.get(durableSessionId)!.editingIds.add('dur-1')
    syncDurableCache(durableSessionId)
    const lockedEdit = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      followupId: 'dur-1',
      expectedRevision: '0',
      text: 'Blocked'
    })
    expect(lockedEdit).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    fake.durableState.get(durableSessionId)!.editingIds.delete('dur-1')
    syncDurableCache(durableSessionId)
    const editDurable = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      followupId: 'dur-1',
      expectedRevision: '0',
      text: 'One edited'
    })
    expect(editDurable).toMatchObject({ status: 'applied', result: { followupId: 'dur-1', revision: '1' } })

    // Reorder, steer, withdraw on pi-durable.
    const reorderDurable = await call('agent.followups.reorder', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      expectedOrder: ['dur-1', 'dur-2'],
      order: ['dur-2', 'dur-1']
    })
    expect(reorderDurable).toMatchObject({ status: 'applied', result: { order: ['dur-2', 'dur-1'] } })

    const steerDurable = await call('agent.followups.steer', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      followupId: 'dur-1',
      expectedRevision: '1',
      expectedExecutionId: executionId
    })
    expect(steerDurable).toMatchObject({
      status: 'applied',
      executionId,
      result: { followupId: 'dur-1', executionId }
    })

    const withdrawDurable = await call('agent.followups.withdraw', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      followupId: 'dur-2',
      expectedRevision: '0'
    })
    expect(withdrawDurable).toMatchObject({ status: 'applied', result: { followupId: 'dur-2', withdrawn: true } })
  })

  it('publishes session.updated without bumping historyRevision and stays v0-compatible', async () => {
    const prepared = await call('agent.sessions.subscribe', { sessionId: composerSessionId })
    expect(prepared.mode).toBe('checkpoint')
    if (prepared.mode !== 'checkpoint') throw new Error('expected checkpoint')

    const pages: AgentCheckpointPage[] = []
    let cursor: string | undefined
    for (;;) {
      const page = await call('agent.checkpoints.read', {
        subscriptionId: prepared.subscriptionId,
        checkpointId: prepared.checkpoint.checkpointId,
        ...(cursor ? { pageCursor: cursor } : {})
      })
      pages.push(page)
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }

    const integrity = { sha256: sha256Hex }
    const installed = installAgentCheckpoint(prepared.checkpoint, pages, {}, integrity)
    expect(installed.ok).toBe(true)
    if (!installed.ok) throw new Error('install failed')
    let projection: AgentProjection = installed.projection

    // Verify v0 client can install the exact same checkpoint carrying session.followups.
    const legacyInstalled = installLegacyCheckpoint(prepared.checkpoint, pages as never, {}, integrity)
    expect(legacyInstalled.ok).toBe(true)
    if (!legacyInstalled.ok) throw new Error('legacy install failed')
    const legacyProjection = legacyInstalled.projection

    const initialHistoryRevision = projection.session.historyRevision
    await call('agent.subscriptions.activate', {
      subscriptionId: prepared.subscriptionId,
      appliedCursor: projection.cursor
    })

    // Trigger ComposerFollowupQueueService change -> sessionSyncBridge -> session.updated.
    const composerTopicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(composerTopicId, true)
    fake.steerableSessions.set(composerSessionId, true)
    const execId = hub.journal(composerSessionId).ensureExecution('exec-bridge-1').executionId
    const bridgeEnqueue = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Bridge check',
      expectedExecutionId: execId
    })
    expect(bridgeEnqueue.status).toBe('applied')

    await vi.waitFor(() => {
      const events = hub.journal(composerSessionId).eventsAfter(Number(projection.cursor.seq), Infinity)
      expect(events.some((event) => event.kind === 'session.updated')).toBe(true)
    })

    const newEvents = hub.journal(composerSessionId).eventsAfter(Number(projection.cursor.seq), Infinity)
    const batch = {
      subscriptionId: prepared.subscriptionId,
      sessionId: composerSessionId,
      streamEpoch: hub.journal(composerSessionId).epoch,
      events: newEvents
    }
    const applied = applyAgentEvents(projection, batch, {}, integrity)
    expect(applied.ok).toBe(true)
    if (!applied.ok) throw new Error('apply failed')
    projection = applied.projection
    expect(projection.session.historyRevision).toBe(initialHistoryRevision)
    expect(projection.session.followups).toMatchObject({
      count: 1,
      paused: false,
      persistence: 'memory',
      canPause: true
    })

    // Verify v0 client cleanly parses & applies the batch with session.followups.
    expect(legacyBatchSchema.safeParse(batch).success).toBe(true)
    const legacyApplied = applyLegacyEvents(legacyProjection, batch as never, {}, integrity)
    expect(legacyApplied.ok).toBe(true)

    // Also verify AgentSessionRuntimeService.onFollowupsChanged emits session.updated without historyRevision bump.
    const durableJournal = hub.journal(durableSessionId)
    const durableInitialHistory = durableJournal.projection.session.historyRevision
    const durableSeqBefore = Number(durableJournal.cursor.seq)
    fake.durableState.set(durableSessionId, {
      items: [{ id: 'dur-bridge', revision: 0, parts: [{ type: 'text', text: 'Durable bridge' }] }],
      paused: false,
      editingIds: new Set(),
      canSteer: false
    })
    syncDurableCache(durableSessionId)

    const durableEvents = durableJournal.eventsAfter(durableSeqBefore, Infinity)
    expect(durableEvents).toContainEqual({
      kind: 'session.updated',
      seq: expect.any(String),
      payload: expect.objectContaining({
        historyRevision: durableInitialHistory,
        followups: expect.objectContaining({ count: 1, persistence: 'durable', canPause: false })
      })
    })
  })

  it('round-trips remote attachments through Desktop edit without dropping files or duplicating entries (#1)', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    fake.steerableSessions.set(composerSessionId, true)
    fake.activeTurns.set(composerSessionId, 'turn-rt-1')
    const executionId = hub.journal(composerSessionId).ensureExecution('exec-rt-1').executionId

    const uploaded = await uploadTextFile('spec.txt', 'remote attachment body')
    const receipt = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Check spec',
      attachments: [{ uploadId: uploaded.uploadId }],
      expectedExecutionId: executionId
    })
    expect(receipt.status).toBe('applied')
    const followupId = (receipt.result as { followupId: string }).followupId
    const retainedId = fake.files.retainTemporaryEntry.mock.calls[0][0]

    // Verify composer draft carries matching file token + prePublishedPart in payload.attachments (not duplicated in userMessageParts).
    const beforeEdit = composerQueue.getSnapshot(topicId).items[0]
    expect(beforeEdit.draft.tokens).toHaveLength(1)
    expect(beforeEdit.draft.tokens[0]).toMatchObject({
      kind: 'file',
      label: 'spec.txt',
      id: `file:${beforeEdit.payload.attachments?.[0]?.fileTokenSourceId}`
    })
    expect(beforeEdit.payload.userMessageParts.some((part) => part.type === 'file')).toBe(false)
    expect(beforeEdit.payload.attachments?.[0]?.prePublishedPart).toMatchObject({
      type: 'file',
      filename: 'spec.txt'
    })

    // Simulate Desktop Edit -> modify text keeping the file token -> requeue consuming the held edit.
    const taken = composerQueue.beginEdit(topicId, followupId, 'desktop-win')
    expect(taken).not.toBeNull()
    const editedDraft = {
      text: 'Check spec (edited on Desktop)',
      tokens: taken!.draft.tokens.map((token) => ({ ...token, textOffset: 'Check spec (edited on Desktop)'.length }))
    }
    const editedPayload = {
      ...taken!.payload,
      text: editedDraft.text,
      userMessageParts: [{ type: 'text' as const, text: editedDraft.text }],
      attachments: taken!.payload.attachments
    }
    const requeued = composerQueue.enqueue(
      { topicId, draft: editedDraft, payload: editedPayload, consumeEditId: followupId },
      'desktop-win'
    )

    // Attachment remains visible to remote list with exact digest and retention is still active.
    const listed = await call('agent.followups.list', { sessionId: composerSessionId })
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]).toMatchObject({
      followupId: requeued.id,
      text: 'Check spec (edited on Desktop)',
      attachments: [
        {
          attachmentId: `file:${retainedId}`,
          filename: 'spec.txt',
          mediaType: 'text/plain',
          byteLength: String(uploaded.bytes.length),
          sha256: uploaded.sha256
        }
      ]
    })

    // Dispatching the Desktop-edited item reuses prePublishedPart verbatim without calling createInternalEntry.
    fake.files.createInternalEntry.mockClear()
    const steered = await call('agent.followups.steer', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: requeued.id,
      expectedRevision: '0',
      expectedExecutionId: executionId
    })
    expect(steered.status).toBe('applied')
    expect(fake.files.createInternalEntry).not.toHaveBeenCalled()
    expect(fake.dispatchCalls.at(-1)?.userMessageParts).toEqual([
      { type: 'text', text: 'Check spec (edited on Desktop)' },
      expect.objectContaining({
        type: 'file',
        filename: 'spec.txt',
        providerMetadata: expect.objectContaining({
          cherry: expect.objectContaining({ fileEntryId: retainedId })
        })
      })
    ])
  })

  it('enforces combined retained + added attachment count and byte budgets on agent.followups.edit (#2)', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    const executionId = hub.journal(composerSessionId).ensureExecution('exec-budget-1').executionId

    // 1. Count boundary (memory): 8 retained + 1 added -> RESOURCE_EXHAUSTED; 7 retained + 1 added -> applied.
    const uploads = await Promise.all(
      Array.from({ length: agentUploadLimits.files + 1 }, (_, i) => uploadTextFile(`f-${i}.txt`, `body-${i}`))
    )
    const enq = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Max files',
      attachments: uploads.slice(0, agentUploadLimits.files).map((u) => ({ uploadId: u.uploadId })),
      expectedExecutionId: executionId
    })
    expect(enq.status).toBe('applied')
    const followupId = (enq.result as { followupId: string }).followupId
    const before = (await call('agent.followups.list', { sessionId: composerSessionId })).items[0]
    expect(before.attachments).toHaveLength(agentUploadLimits.files)

    const overCount = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId,
      expectedRevision: '0',
      text: 'Too many files',
      addAttachments: [{ uploadId: uploads[agentUploadLimits.files].uploadId }]
    })
    expect(overCount).toMatchObject({ status: 'rejected', error: { reason: 'RESOURCE_EXHAUSTED' } })
    expect((await call('agent.followups.list', { sessionId: composerSessionId })).items[0].revision).toBe('0')

    const atLimit = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId,
      expectedRevision: '0',
      text: 'Exactly 8 files',
      retainAttachmentIds: before.attachments.slice(0, agentUploadLimits.files - 1).map((a) => a.attachmentId),
      addAttachments: [{ uploadId: uploads[agentUploadLimits.files].uploadId }]
    })
    expect(atLimit).toMatchObject({ status: 'applied', result: { followupId, revision: '1' } })

    // 2. Byte boundary (memory + durable): 2 x 1 GiB retained + 1 extra byte -> RESOURCE_EXHAUSTED.
    const oneGiB = agentUploadLimits.fileBytes
    const giantPart = (id: string) =>
      withCherryMeta(
        {
          type: 'file' as const,
          url: `file:///internal/${id}.bin`,
          mediaType: 'application/octet-stream',
          filename: `${id}.bin`
        },
        { remoteAttachment: { byteLength: oneGiB, sha256: 'a'.repeat(64) } }
      )
    const extraByte = await uploadTextFile('extra.txt', 'x')

    const giantItem = composerQueue.enqueue({
      topicId,
      draft: { text: 'Two GiB', tokens: [] },
      payload: {
        text: 'Two GiB',
        userMessageParts: [{ type: 'text', text: 'Two GiB' }],
        attachments: [
          {
            fileTokenSourceId: 'mem-g1',
            previewUrl: 'file:///internal/mem-g1.bin',
            name: 'mem-g1.bin',
            origin_name: 'mem-g1.bin',
            ext: '.bin',
            size: oneGiB,
            type: 'other',
            prePublishedPart: giantPart('mem-g1')
          },
          {
            fileTokenSourceId: 'mem-g2',
            previewUrl: 'file:///internal/mem-g2.bin',
            name: 'mem-g2.bin',
            origin_name: 'mem-g2.bin',
            ext: '.bin',
            size: oneGiB,
            type: 'other',
            prePublishedPart: giantPart('mem-g2')
          }
        ]
      }
    })
    const overBytesMemory = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: giantItem.id,
      expectedRevision: '0',
      text: 'Over 2 GiB',
      addAttachments: [{ uploadId: extraByte.uploadId }]
    })
    expect(overBytesMemory).toMatchObject({ status: 'rejected', error: { reason: 'RESOURCE_EXHAUSTED' } })

    fake.durableState.set(durableSessionId, {
      items: [
        {
          id: 'dur-giant',
          revision: 0,
          parts: [{ type: 'text', text: 'Giant' }, giantPart('dur-g1'), giantPart('dur-g2')]
        }
      ],
      paused: false,
      editingIds: new Set(),
      canSteer: false
    })
    syncDurableCache(durableSessionId)
    const overBytesDurable = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: durableSessionId,
      followupId: 'dur-giant',
      expectedRevision: '0',
      text: 'Over 2 GiB durable',
      addAttachments: [{ uploadId: extraByte.uploadId }]
    })
    expect(overBytesDurable).toMatchObject({ status: 'rejected', error: { reason: 'RESOURCE_EXHAUSTED' } })
  })

  it('advertises canSteer from real runtime capability and rejects steer on non-steerable memory runtimes (#3)', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    // Simulate a memory-backed runtime without native steer (e.g. Copilot ACP).
    fake.steerableSessions.set(composerSessionId, false)
    const executionId = hub.journal(composerSessionId).ensureExecution('exec-copilot-1').executionId

    const summary = await call('agent.sessions.get', { sessionId: composerSessionId })
    expect(summary.session.followups).toMatchObject({ persistence: 'memory', canSteer: false })

    const listed = await call('agent.followups.list', { sessionId: composerSessionId })
    expect(listed.canSteer).toBe(false)

    // Direct mode: 'steer' must reject with CONFLICT instead of silently queueing a turn.
    const directSteer = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Try steering Copilot',
      mode: 'steer',
      expectedExecutionId: executionId
    })
    expect(directSteer).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(fake.dispatchCalls).toHaveLength(0)

    // Queueing still works, but promoting via agent.followups.steer rejects with CONFLICT and keeps item queued.
    const queued = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Queue for next turn',
      mode: 'queue',
      expectedExecutionId: executionId
    })
    expect(queued.status).toBe('applied')
    const followupId = (queued.result as { followupId: string }).followupId

    const promoteSteer = await call('agent.followups.steer', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId,
      expectedRevision: '0',
      expectedExecutionId: executionId
    })
    expect(promoteSteer).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(fake.dispatchCalls).toHaveLength(0)
    expect((await call('agent.followups.list', { sessionId: composerSessionId })).items).toHaveLength(1)
  })

  it('rejects mode: queue on cold-idle and stale-done memory sessions without stranding or dispatching (#4)', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)

    // 1. Cold-idle session (no active execution, no cached stream status).
    const coldIdle = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Cold idle queue',
      mode: 'queue'
    })
    expect(coldIdle).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(composerQueue.getSnapshot(topicId).items).toEqual([])
    expect(fake.dispatchCalls).toHaveLength(0)

    // 2. Warm-idle session with a stale cached `done` status and no active execution.
    application.get('CacheService').setShared(`topic.stream.statuses.${topicId}`, {
      status: 'done',
      turnId: 'stale-turn',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      lastCompletedAt: Date.now() - 5000
    })
    const warmIdle = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Stale done queue',
      mode: 'queue'
    })
    expect(warmIdle).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(composerQueue.getSnapshot(topicId).items).toEqual([])
    expect(fake.dispatchCalls).toHaveLength(0)
  })

  it('batches cold durable staged follow-up counts in one query during agent.sessions.list (#5)', async () => {
    const durableSession2 = agentSessionService.create({
      agentId: 'agent-durable',
      name: 'Durable Session 2',
      workspace: { type: 'system' }
    }).id
    const durableSession3 = agentSessionService.create({
      agentId: 'agent-durable',
      name: 'Durable Session 3',
      workspace: { type: 'system' }
    }).id

    agentSessionMessageService.saveMessage({
      sessionId: durableSessionId,
      stageFollowup: true,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 's1-a' }] } }
    })
    agentSessionMessageService.saveMessage({
      sessionId: durableSessionId,
      stageFollowup: true,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 's1-b' }] } }
    })
    agentSessionMessageService.saveMessage({
      sessionId: durableSession3,
      stageFollowup: true,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 's3-a' }] } }
    })

    const singleSpy = vi.spyOn(agentSessionMessageService, 'stagedFollowups')
    const batchSpy = vi.spyOn(agentSessionMessageService, 'countStagedFollowupsBySessionIds')

    const listed = await call('agent.sessions.list', { limit: 20 })
    const byId = new Map(listed.items.map((s) => [s.sessionId, s]))
    expect(byId.get(durableSessionId)?.followups?.count).toBe(2)
    expect(byId.get(durableSession2)?.followups?.count).toBe(0)
    expect(byId.get(durableSession3)?.followups?.count).toBe(1)
    expect(singleSpy).not.toHaveBeenCalled()
    expect(batchSpy).toHaveBeenCalledTimes(1)
  })

  it('fences steer dispatch against execution ending while waiting for dispatch admission (#6)', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    fake.steerableSessions.set(composerSessionId, true)
    fake.activeTurns.set(composerSessionId, 'turn-1')
    const exec1 = hub.journal(composerSessionId).ensureExecution('exec-fence-1').executionId

    const queued = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Steer fenced item',
      expectedExecutionId: exec1
    })
    expect(queued.status).toBe('applied')
    const followupId = (queued.result as { followupId: string }).followupId

    // Simulate execution ending and a newer execution starting before the dispatch lock admits the steer.
    let releaseDispatch!: () => void
    const dispatchEntered = new Promise<void>((resolve) => {
      fake.manager.dispatch.mockImplementationOnce(async (_listener: unknown, req: any) => {
        resolve()
        await new Promise<void>((r) => {
          releaseDispatch = r
        })
        if (req.verifyExecution && !req.verifyExecution()) {
          return { mode: 'blocked' as const, reason: 'busy' as const }
        }
        return { mode: 'started' as const }
      })
    })

    const steerPromise = call('agent.followups.steer', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId,
      expectedRevision: '0',
      expectedExecutionId: exec1
    })

    await dispatchEntered
    // exec-1 ends and exec-2 replaces it before dispatch evaluates the fence.
    hub.journal(composerSessionId).abandonExecution(exec1, new Error('ended'))
    fake.activeTurns.set(composerSessionId, 'turn-2')
    hub.journal(composerSessionId).ensureExecution('exec-fence-2')
    releaseDispatch()

    const steerReceipt = await steerPromise
    expect(steerReceipt).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    // Queue item stays queued and unpaused (not silently dropped or injected into exec-2).
    const snapshot = composerQueue.getSnapshot(topicId)
    expect(snapshot.paused).toBe(false)
    expect(snapshot.items.map((i) => i.id)).toEqual([followupId])
  })

  it('clears selectionId presence on queued enqueue, links userMessageId on steer, and preserves on rejection (#7)', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    fake.steerableSessions.set(composerSessionId, true)
    fake.activeTurns.set(composerSessionId, 'turn-pres-1')
    const executionId = hub.journal(composerSessionId).ensureExecution('exec-pres-1').executionId

    // 1. Rejected enqueue preserves pending selection.
    const file1 = await uploadTextFile('a.txt', 'alpha')
    const selRejected = randomUUID()
    await call('agent.attachments.present', {
      selectionId: selRejected,
      sessionId: composerSessionId,
      sequence: '1',
      items: [
        {
          attachmentId: 'att-r',
          uploadId: file1.uploadId,
          filename: 'a.txt',
          mediaType: 'text/plain',
          byteLength: file1.bytes.length
        }
      ]
    })
    const rejected = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Wrong exec',
      attachments: [{ uploadId: file1.uploadId }],
      selectionId: selRejected,
      expectedExecutionId: 'stale-exec'
    })
    expect(rejected.status).toBe('rejected')
    expect((await presence.list(composerSessionId)).some((s) => s.selectionId === selRejected)).toBe(true)

    // 2. Queued enqueue clears selection immediately and propagates preassigned userMessageId on later dispatch.
    const selQueued = randomUUID()
    await call('agent.attachments.present', {
      selectionId: selQueued,
      sessionId: composerSessionId,
      sequence: '1',
      items: [
        {
          attachmentId: 'att-q',
          uploadId: file1.uploadId,
          filename: 'a.txt',
          mediaType: 'text/plain',
          byteLength: file1.bytes.length
        }
      ]
    })
    expect((await presence.list(composerSessionId)).some((s) => s.selectionId === selQueued)).toBe(true)

    const queuedReceipt = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Queued with selection',
      attachments: [{ uploadId: file1.uploadId }],
      selectionId: selQueued,
      mode: 'queue',
      expectedExecutionId: executionId
    })
    expect(queuedReceipt.status).toBe('applied')
    const queuedResult = queuedReceipt.result as { followupId: string; userMessageId: string }
    expect(queuedResult.userMessageId).toBeTruthy()
    expect((await presence.list(composerSessionId)).some((s) => s.selectionId === selQueued)).toBe(false)

    // When promoted/dispatched later, the preassigned userMessageId reaches AiStreamManager.dispatch.
    await call('agent.followups.steer', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: queuedResult.followupId,
      expectedRevision: '0',
      expectedExecutionId: executionId
    })
    expect(fake.dispatchCalls.at(-1)?.userMessageId).toBe(queuedResult.userMessageId)

    // 3. Direct steer links selection.messageId to the dispatched userMessageId for seamless hide.
    const file2 = await uploadTextFile('b.txt', 'beta')
    const selSteer = randomUUID()
    await call('agent.attachments.present', {
      selectionId: selSteer,
      sessionId: composerSessionId,
      sequence: '1',
      items: [
        {
          attachmentId: 'att-s',
          uploadId: file2.uploadId,
          filename: 'b.txt',
          mediaType: 'text/plain',
          byteLength: file2.bytes.length
        }
      ]
    })
    const steerReceipt = await call('agent.followups.enqueue', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      text: 'Direct steer with selection',
      attachments: [{ uploadId: file2.uploadId }],
      selectionId: selSteer,
      mode: 'steer',
      expectedExecutionId: executionId
    })
    expect(steerReceipt.status).toBe('applied')
    const steerUserMessageId = (steerReceipt.result as { userMessageId: string }).userMessageId
    const linked = (await presence.list(composerSessionId)).find((s) => s.selectionId === selSteer)
    expect(linked?.messageId).toBe(steerUserMessageId)
    expect(fake.dispatchCalls.at(-1)?.userMessageId).toBe(steerUserMessageId)
  })

  it('rejects expired/missing/cancelled uploads on enqueue and edit and preserves frozen-reference replay (#8)', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    fake.steerableSessions.set(composerSessionId, true)
    fake.activeTurns.set(composerSessionId, 'turn-exp-1')
    const executionId = hub.journal(composerSessionId).ensureExecution('exec-exp-1').executionId

    const baseTime = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime)
    try {
      const validFile = await uploadTextFile('valid.txt', 'valid content')
      const expiringForEnqueue = await uploadTextFile('exp-enq.txt', 'will expire before enqueue')
      const expiringForEdit = await uploadTextFile('exp-edit.txt', 'will expire before edit')
      const cancelledFile = await uploadTextFile('cancelled.txt', 'will be cancelled')
      await call('agent.uploads.cancel', { uploadId: cancelledFile.uploadId })

      // 1. Enqueue validFile before expiry (acquires temporary retention).
      const appliedCmdId = randomUUID()
      const appliedParams: AgentParams<'agent.followups.enqueue'> = {
        commandId: appliedCmdId,
        sessionId: composerSessionId,
        text: 'Valid queued item',
        attachments: [{ uploadId: validFile.uploadId }],
        expectedExecutionId: executionId
      }
      const appliedReceipt = await call('agent.followups.enqueue', appliedParams)
      expect(appliedReceipt.status).toBe('applied')
      const validFollowupId = (appliedReceipt.result as { followupId: string }).followupId
      const validRetainedId = fake.files.retainTemporaryEntry.mock.calls[0][0]
      const retainCountBeforeExpiry = fake.files.retainTemporaryEntry.mock.calls.length

      // 2. Missing and cancelled uploads reject with NOT_FOUND before mutation.
      const missingEnq = await call('agent.followups.enqueue', {
        commandId: randomUUID(),
        sessionId: composerSessionId,
        text: 'Missing upload',
        attachments: [{ uploadId: randomUUID() }],
        expectedExecutionId: executionId
      })
      expect(missingEnq).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })

      const cancelledEdit = await call('agent.followups.edit', {
        commandId: randomUUID(),
        sessionId: composerSessionId,
        followupId: validFollowupId,
        expectedRevision: '0',
        text: 'Cancelled add',
        addAttachments: [{ uploadId: cancelledFile.uploadId }]
      })
      expect(cancelledEdit).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })

      // 3. Advance clock past agentUploadLimits.retentionMs (24h + 1ms) so intake uploads expire,
      //    then open a fresh authenticated RemoteConnection as a mobile client reconnecting after 24h.
      nowSpy.mockReturnValue(baseTime + agentUploadLimits.retentionMs + 1)
      connection.dispose()
      connection = new RemoteConnection(
        channel,
        new RemotePairing(),
        new RemoteTokens(),
        () => {},
        hub,
        async () => ({ desktopIdentity: 'desktop-1', endpoints: [], relay: null })
      )
      expect('result' in (await callRaw('connection.hello', { protocolVersions: [1] }))).toBe(true)
      expect('result' in (await callRaw('connection.authenticate', { deviceId }))).toBe(true)

      // Expired upload on enqueue -> rejected with NOT_FOUND before mutating queue or acquiring retentions.
      const expiredEnqCmdId = randomUUID()
      const expiredEnqParams: AgentParams<'agent.followups.enqueue'> = {
        commandId: expiredEnqCmdId,
        sessionId: composerSessionId,
        text: 'Expired enqueue',
        attachments: [{ uploadId: expiringForEnqueue.uploadId }],
        expectedExecutionId: executionId
      }
      const expiredEnq = await call('agent.followups.enqueue', expiredEnqParams)
      expect(expiredEnq).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })
      expect(composerQueue.getSnapshot(topicId).items).toHaveLength(1)
      expect(fake.files.retainTemporaryEntry).toHaveBeenCalledTimes(retainCountBeforeExpiry)

      // Expired upload on edit (addAttachments) -> rejected with NOT_FOUND; existing item & retention stay intact.
      const expiredEditCmdId = randomUUID()
      const expiredEditParams: AgentParams<'agent.followups.edit'> = {
        commandId: expiredEditCmdId,
        sessionId: composerSessionId,
        followupId: validFollowupId,
        expectedRevision: '0',
        text: 'Expired edit add',
        addAttachments: [{ uploadId: expiringForEdit.uploadId }]
      }
      const expiredEdit = await call('agent.followups.edit', expiredEditParams)
      expect(expiredEdit).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })
      expect((await call('agent.followups.list', { sessionId: composerSessionId })).items[0]).toMatchObject({
        followupId: validFollowupId,
        revision: '0',
        text: 'Valid queued item'
      })
      expect(fake.retainedEntries.get(validRetainedId)?.disposed).toBe(0)

      // 4. Frozen-reference semantics on command replay after expiry:
      //    a) Already-applied enqueue replays its exact applied receipt even after upload expiry.
      const replayedApplied = await call('agent.followups.enqueue', appliedParams)
      expect(replayedApplied).toEqual(appliedReceipt)

      //    b) Replacing an expired upload reference under an already-used commandId triggers IDEMPOTENCY_CONFLICT.
      const freshFile = await uploadTextFile('fresh.txt', 'fresh after expiry')
      const tamperedApplied = await callRaw('agent.followups.enqueue', {
        ...appliedParams,
        attachments: [{ uploadId: freshFile.uploadId }]
      })
      expect('error' in tamperedApplied && tamperedApplied.error.data).toMatchObject({
        reason: 'IDEMPOTENCY_CONFLICT'
      })

      const replayedRejectedEnq = await call('agent.followups.enqueue', expiredEnqParams)
      expect(replayedRejectedEnq).toEqual(expiredEnq)
      const tamperedRejectedEnq = await callRaw('agent.followups.enqueue', {
        ...expiredEnqParams,
        attachments: [{ uploadId: freshFile.uploadId }]
      })
      expect('error' in tamperedRejectedEnq && tamperedRejectedEnq.error.data).toMatchObject({
        reason: 'IDEMPOTENCY_CONFLICT'
      })

      const tamperedRejectedEdit = await callRaw('agent.followups.edit', {
        ...expiredEditParams,
        addAttachments: [{ uploadId: freshFile.uploadId }]
      })
      expect('error' in tamperedRejectedEdit && tamperedRejectedEdit.error.data).toMatchObject({
        reason: 'IDEMPOTENCY_CONFLICT'
      })

      // 5. Sweeping expired intake entries does not disturb the already-queued retained attachment.
      intake.sweep()
      const textOnlyEditAfterSweep = await call('agent.followups.edit', {
        commandId: randomUUID(),
        sessionId: composerSessionId,
        followupId: validFollowupId,
        expectedRevision: '0',
        text: 'Updated text after intake sweep'
      })
      expect(textOnlyEditAfterSweep).toMatchObject({
        status: 'applied',
        result: { followupId: validFollowupId, revision: '1' }
      })
      expect((await call('agent.followups.list', { sessionId: composerSessionId })).items[0].attachments).toHaveLength(
        1
      )
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('preserves non-file Desktop draft tokens, disambiguates duplicate attachment IDs, polls idle journals, and forwards active turn steer config', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)

    // 1. Pre-create an idle journal, then start a local Desktop stream; hub.activeExecutionId must poll immediately.
    const idleJournal = hub.journal(composerSessionId)
    expect(idleJournal.activeExecutionId).toBeUndefined()
    fake.streams.set(topicId, true)
    const originalAddListener = fake.manager.addListener
    fake.manager.addListener = () => true
    try {
      const discoveredExecId = hub.activeExecutionId(composerSessionId)
      expect(discoveredExecId).toBeDefined()
      expect(idleJournal.activeExecutionId).toBe(discoveredExecId)
    } finally {
      fake.manager.addListener = originalAddListener
    }

    const activeExecId = hub.activeExecutionId(composerSessionId)!
    fake.steerableSessions.set(composerSessionId, true)
    fake.activeTurns.set(composerSessionId, 'turn-cfg-1')

    // 2. Direct steer forwards active turn reasoningEffort/serviceTier/fastMode from runtime config.
    const runtimeWithConfig = fake.runtime as typeof fake.runtime & {
      getActiveSteerableTurnConfig?: (id: string) => {
        turnId: string
        reasoningEffort: 'high'
        serviceTier: 'flex'
        fastMode: boolean
      }
    }
    runtimeWithConfig.getActiveSteerableTurnConfig = () => ({
      turnId: 'turn-cfg-1',
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    })
    try {
      const steerReceipt = await call('agent.followups.enqueue', {
        commandId: randomUUID(),
        sessionId: composerSessionId,
        text: 'Steer with active turn settings',
        mode: 'steer',
        expectedExecutionId: activeExecId
      })
      expect(steerReceipt.status).toBe('applied')
      const lastDispatch = fake.manager.dispatch.mock.calls.at(-1)?.[1]
      expect(lastDispatch).toMatchObject({
        requireNativeSteer: true,
        expectedTurnId: 'turn-cfg-1',
        reasoningEffort: 'high',
        serviceTier: 'flex',
        fastMode: true
      })
    } finally {
      delete runtimeWithConfig.getActiveSteerableTurnConfig
    }

    // 3. Desktop-enqueued item with non-file skill token + duplicate fileEntryId attachments across sources.
    const uploadedDup = await uploadTextFile('dup.txt', 'hello')
    const grantId = apiGatewayPairedDeviceService.getRemoteAuthorization(deviceId, channel.remoteIdentity)!.grants[0]
      .grantId
    const uploadedPart = await hub.uploads.withFiles(
      {
        deviceId,
        grantId,
        peerIdentity: channel.remoteIdentity
      },
      [{ uploadId: uploadedDup.uploadId }],
      async (parts) => parts[0] as Extract<CherryMessagePart, { type: 'file' }>
    )
    const dupEntryId = (uploadedPart.providerMetadata as { cherry: { fileEntryId: string } }).cherry.fileEntryId
    const desktopItem = composerQueue.enqueue({
      topicId,
      draft: {
        text: 'Run skill on duplicates',
        tokens: [
          { id: 'skill:commit', kind: 'skill', label: 'commit', index: 0, textOffset: 20 },
          { id: 'file:src-dup', kind: 'file', label: 'dup.txt', index: 1, textOffset: 23 }
        ]
      },
      payload: {
        text: 'Run skill on duplicates',
        userMessageParts: [{ type: 'text', text: 'Run skill on duplicates' }, uploadedPart],
        attachments: [
          {
            fileTokenSourceId: 'src-dup',
            previewUrl: uploadedPart.url,
            name: 'dup.txt',
            origin_name: 'dup.txt',
            ext: '.txt',
            size: 5,
            type: 'document',
            prePublishedPart: uploadedPart
          }
        ]
      }
    })

    const listed = await call('agent.followups.list', { sessionId: composerSessionId })
    const itemView = listed.items.find((entry) => entry.followupId === desktopItem.id)!
    expect(itemView.attachments.map((att) => att.attachmentId)).toEqual([`file:${dupEntryId}`, `file:${dupEntryId}#2`])

    // Edit text and keep only the second duplicate; non-file skill token survives with clamped textOffset.
    const edited = await call('agent.followups.edit', {
      commandId: randomUUID(),
      sessionId: composerSessionId,
      followupId: desktopItem.id,
      expectedRevision: '0',
      text: 'Short',
      retainAttachmentIds: [`file:${dupEntryId}#2`]
    })
    expect(edited).toMatchObject({ status: 'applied', result: { followupId: desktopItem.id, revision: '1' } })

    const updatedItem = composerQueue.getSnapshot(topicId).items.find((entry) => entry.id === desktopItem.id)!
    expect(updatedItem.draft.tokens).toEqual([
      { id: 'skill:commit', kind: 'skill', label: 'commit', index: 0, textOffset: 5 },
      expect.objectContaining({ id: 'file:src-dup', kind: 'file', index: 1, textOffset: 5 })
    ])
    expect(updatedItem.payload.attachments).toHaveLength(1)
    expect(updatedItem.payload.userMessageParts).toEqual([{ type: 'text', text: 'Short' }])
  })

  it('inherits active turn config on promoted memory steer, honors canAcceptNativeSteer, and preserves newer presence sequences during enqueue', async () => {
    const topicId = buildAgentSessionTopicId(composerSessionId)
    fake.streams.set(topicId, true)
    const originalAddListener = fake.manager.addListener
    fake.manager.addListener = () => true
    try {
      const activeExecId = hub.activeExecutionId(composerSessionId)!
      fake.steerableSessions.set(composerSessionId, true)
      fake.activeTurns.set(composerSessionId, 'turn-promoted-1')

      // 1. Promoted memory-queue steer inherits active turn reasoningEffort/serviceTier/fastMode.
      const queued = await call('agent.followups.enqueue', {
        commandId: randomUUID(),
        sessionId: composerSessionId,
        text: 'Promote me',
        expectedExecutionId: activeExecId
      })
      expect(queued.status).toBe('applied')
      const followupId = (queued.result as { followupId: string }).followupId

      const runtimeExt = fake.runtime as typeof fake.runtime & {
        getActiveSteerableTurnConfig?: (id: string) => {
          turnId: string
          reasoningEffort: 'xhigh'
          serviceTier: 'flex'
          fastMode: boolean
        }
        canAcceptNativeSteer?: (
          id: string,
          candidate: {
            reasoningEffort?: string
            serviceTier?: string
            fastMode?: boolean
            knowledgeBaseIds?: readonly string[]
          }
        ) => boolean
      }
      runtimeExt.getActiveSteerableTurnConfig = () => ({
        turnId: 'turn-promoted-1',
        reasoningEffort: 'xhigh',
        serviceTier: 'flex',
        fastMode: true
      })
      try {
        const promoted = await call('agent.followups.steer', {
          commandId: randomUUID(),
          sessionId: composerSessionId,
          followupId,
          expectedRevision: '0',
          expectedExecutionId: activeExecId
        })
        expect(promoted.status).toBe('applied')
        expect(fake.manager.dispatch.mock.calls.at(-1)?.[1]).toMatchObject({
          requireNativeSteer: true,
          expectedTurnId: 'turn-promoted-1',
          reasoningEffort: 'xhigh',
          serviceTier: 'flex',
          fastMode: true
        })

        // 2. When canAcceptNativeSteer rejects empty remote knowledgeBaseIds, canSteer honestly reports false.
        runtimeExt.canAcceptNativeSteer = (_id, candidate) => (candidate.knowledgeBaseIds?.length ?? 0) > 0
        const listWhileScoped = await call('agent.followups.list', { sessionId: composerSessionId })
        expect(listWhileScoped.canSteer).toBe(false)
      } finally {
        delete runtimeExt.getActiveSteerableTurnConfig
        delete runtimeExt.canAcceptNativeSteer
      }

      // 3. Presenting a higher selection sequence while queue-mode enqueue is in flight must not be cleared by the older command.
      const upload = await uploadTextFile('draft.txt', 'v1')
      const selectionId = randomUUID()
      expect(
        await call('agent.attachments.present', {
          selectionId,
          sessionId: composerSessionId,
          sequence: '1',
          items: [
            {
              attachmentId: 'att-1',
              uploadId: upload.uploadId,
              filename: 'draft.txt',
              mediaType: 'text/plain',
              byteLength: 2
            }
          ]
        })
      ).toEqual({ accepted: true })

      const originalWithFiles = hub.uploads.withFiles.bind(hub.uploads)
      let releaseUpload!: () => void
      let reachedUpload!: () => void
      const uploadPaused = new Promise<void>((resolve) => {
        reachedUpload = resolve
      })
      const withFilesSpy = vi.spyOn(hub.uploads, 'withFiles').mockImplementationOnce(async (auth, refs, run) => {
        reachedUpload()
        await new Promise<void>((resolve) => {
          releaseUpload = resolve
        })
        return originalWithFiles(auth, refs, run)
      })

      try {
        const enqueuePromise = call('agent.followups.enqueue', {
          commandId: randomUUID(),
          sessionId: composerSessionId,
          text: 'Queued with seq 1',
          selectionId,
          attachments: [{ uploadId: upload.uploadId }],
          expectedExecutionId: activeExecId
        })
        await uploadPaused

        // Client edits draft and publishes sequence 2 before sequence 1's enqueue finishes.
        const secondUpload = await uploadTextFile('draft-v2.txt', 'v2')
        expect(
          await call('agent.attachments.present', {
            selectionId,
            sessionId: composerSessionId,
            sequence: '2',
            items: [
              {
                attachmentId: 'att-2',
                uploadId: secondUpload.uploadId,
                filename: 'draft-v2.txt',
                mediaType: 'text/plain',
                byteLength: 2
              }
            ]
          })
        ).toEqual({ accepted: true })

        releaseUpload()
        const enqueueReceipt = await enqueuePromise
        expect(enqueueReceipt.status).toBe('applied')

        const remaining = await presence.list(composerSessionId)
        expect(remaining).toHaveLength(1)
        expect(remaining[0]).toMatchObject({ selectionId, sequence: '2' })
        expect(remaining[0].items[0]).toMatchObject({ attachmentId: 'att-2', filename: 'draft-v2.txt' })
      } finally {
        withFilesSpy.mockRestore()
      }
    } finally {
      fake.manager.addListener = originalAddListener
    }
  })
})
