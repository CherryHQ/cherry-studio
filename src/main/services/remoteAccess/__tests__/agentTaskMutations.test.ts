import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

import '@data/services/AgentSessionMessageService'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceExport } from '@test-mocks/main/CacheService'
import { MockMainDbServiceExport } from '@test-mocks/main/DbService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { application } from '@application'
import { jsonRpcResponseSchema } from '@cherrystudio/remote-protocol'
import { type AgentMethod, type AgentParams, type AgentResult, agentMethods } from '@cherrystudio/remote-protocol/agent'
import {
  type ChannelOptions,
  type SecureChannel,
  acceptSecureChannel,
  connectSecureChannel,
  createDeviceIdentity,
  deviceIdentityId,
  RemoteSocketStream
} from '@cherrystudio/remote-transport'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTable, agentChannelTaskTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { remoteCommandTable } from '@data/db/schemas/remoteCommand'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { AgentJobsService } from '@main/ai/agents/AgentJobsService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

import { RemoteAgentHub } from '../agentJournal'
import { AttachmentPresenceService } from '../AttachmentPresenceService'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'remote.test.other': Record<string, unknown>
  }
}

vi.mock('@application', async () => {
  const mod = await import('@test-mocks/main/application')
  return mod.mockApplicationFactory()
})

vi.mock('@main/ai/agents/runAgentTask', () => ({
  runAgentTask: vi.fn(async () => ({}))
}))

const silentLogger: ChannelOptions['logger'] = {
  forComponent: () =>
    Object.assign(() => {}, {
      enabled: false,
      error() {},
      trace() {},
      newScope: () => silentLogger.forComponent('test')
    })
}

const AGENT_ID = 'agent-primary'
const OTHER_AGENT_ID = 'agent-other'

describe('remote scheduled task mutations and execution controls (WS + Noise)', () => {
  const dbh = setupTestDatabase()
  let scheduler: SchedulerService
  let jobManager: JobManager
  let agentJobs: AgentJobsService
  let lifecycle: AgentLifecycleService
  let presence: AttachmentPresenceService
  let hub: RemoteAgentHub
  let server: WebSocketServer
  let phoneSocket: WebSocket
  let desktopSocket: WebSocket
  let client: SecureChannel
  let channel: SecureChannel
  let remote: RemoteConnection
  let pairedDeviceId: string

  const isSessionBusyForArchive = vi.fn<(sessionId: string) => boolean>(() => false)

  function seedAgent(id: string, extra: Partial<typeof agentTable.$inferInsert> = {}): void {
    dbh.db
      .insert(agentTable)
      .values({
        id,
        type: 'claude-code',
        name: `Agent ${id}`,
        instructions: '',
        orderKey: id,
        ...extra
      })
      .run()
  }

  function seedLocalAgent(id: string, enabled: boolean): void {
    seedAgent(id, { type: 'local', name: `Local ${id}` })
    application.get('DbService').withWriteTx((tx) => {
      const runtime = agentProviderService.createRuntimeTx(tx, {
        name: `Local ${id}`,
        settings: {
          executableOverride: '/custom/acp',
          enabled: true
        }
      })
      agentProviderService.setAgentBindingTx(tx, id, {
        runtimeId: runtime.id,
        enabled
      })
    })
  }

  async function exchangeRaw(method: string, params: unknown) {
    const signal = AbortSignal.timeout(5000)
    await client.write({ jsonrpc: '2.0', id: randomUUID(), method, params })
    const incoming = await channel.read(signal)
    const reply = await remote.rpc.receive(incoming, undefined)
    await channel.write(reply)
    return jsonRpcResponseSchema.parse(await client.read(signal))
  }

  async function rpc<M extends AgentMethod>(method: M, params: AgentParams<M>): Promise<AgentResult<M>>
  async function rpc(method: AgentMethod, params: AgentParams<AgentMethod>): Promise<AgentResult<AgentMethod>> {
    const response = await exchangeRaw(method, params)
    if ('error' in response) {
      throw Object.assign(new Error(`${method}: ${JSON.stringify(response.error)}`), response.error)
    }
    return agentMethods[method].result.parse(response.result)
  }

  async function rpcError(method: string, params: unknown) {
    const response = await exchangeRaw(method, params)
    if (!('error' in response)) {
      throw new Error(`Expected ${method} to fail, got ${JSON.stringify(response.result)}`)
    }
    return response.error
  }

  beforeEach(async () => {
    BaseService.resetInstances()
    isSessionBusyForArchive.mockReset().mockReturnValue(false)

    scheduler = new SchedulerService()
    jobManager = new JobManager()
    agentJobs = new AgentJobsService()
    lifecycle = new AgentLifecycleService()
    presence = new AttachmentPresenceService()
    hub = new RemoteAgentHub()

    const dbSvc = MockMainDbServiceExport.dbService
    dbSvc.withWriteTx.mockImplementation(<T>(fn: (tx: unknown) => T): T => dbh.db.transaction((tx) => fn(tx)))
    const cacheSvc = MockMainCacheServiceExport.cacheService

    MockApplicationUtils.setService('DbService', dbSvc)
    MockApplicationUtils.setService('CacheService', cacheSvc)
    MockApplicationUtils.setService('SchedulerService', scheduler)
    MockApplicationUtils.setService('JobManager', jobManager)
    MockApplicationUtils.setService('AgentJobsService', agentJobs)
    MockApplicationUtils.setService('AgentLifecycleService', lifecycle)
    MockApplicationUtils.setService('AttachmentPresenceService', presence)
    MockApplicationUtils.setService('AgentDelegationService', { cancelOwnedBy: async () => {} })
    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      withDispatchLock: (_id: string, fn: () => unknown) => fn(),
      hasLiveStream: () => false,
      hasUnsettledTopicWork: () => false,
      pauseRuntimeTurn: () => {},
      abortAndDrain: async () => {},
      whenTerminalDispatchSettled: async () => {}
    })
    MockApplicationUtils.setService('AgentWorkspaceStorageService', {
      restoreWorkspaces: async (_workspaces: unknown[], activate: () => unknown) => activate()
    })
    MockApplicationUtils.setService('TerminalService', {
      prepareReopenConversation: async () => {},
      reopenConversation: async () => {}
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getSessionBusyState: (sessionId: string, options?: { scope?: string }) =>
        (options?.scope === 'archive' ? isSessionBusyForArchive(sessionId) : false)
          ? { busy: true as const, reason: 'foreground_busy' as const }
          : { busy: false as const },
      isSessionBusy: () => false,
      isSessionBusyForArchive,
      closeSession: async () => {},
      closeSessionForArchive: async () => {},
      cancelSessionForks: async () => {},
      recoverSessionForks: async () => {}
    })
    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      kick: () => {},
      drainSessionQueues: async () => {},
      pause: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('ChannelManager', { reconcileAgent: () => {} })
    MockApplicationUtils.setService('RuntimeActivityService', { begin: () => ({ dispose: () => {} }) })

    await scheduler._doInit()
    await jobManager._doInit()
    await agentJobs._doInit()
    jobManager.registerHandler('remote.test.other', {
      recovery: 'abandon',
      async execute() {
        return {}
      }
    })

    seedAgent(AGENT_ID)
    seedAgent(OTHER_AGENT_ID)

    const [desktop, phone] = await Promise.all([createDeviceIdentity(), createDeviceIdentity()])
    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Remote Phone',
      platform: 'ios',
      peerIdentity: deviceIdentityId(phone),
      capabilities: ['agent']
    })
    pairedDeviceId = device.id

    server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing WebSocket address')

    const accepted = new Promise<WebSocket>((resolve) => server.once('connection', resolve))
    phoneSocket = new WebSocket(`ws://127.0.0.1:${address.port}`)
    await once(phoneSocket, 'open')
    desktopSocket = await accepted

    const options = { logger: silentLogger, protocolVersions: [1], signal: AbortSignal.timeout(5000) }
    ;[client, channel] = await Promise.all([
      connectSecureChannel(new RemoteSocketStream(phoneSocket, silentLogger.forComponent('client'), 'outbound'), {
        ...options,
        identity: phone,
        remoteIdentity: deviceIdentityId(desktop)
      }),
      acceptSecureChannel(new RemoteSocketStream(desktopSocket, silentLogger.forComponent('server'), 'inbound'), {
        ...options,
        identity: desktop
      })
    ])

    remote = new RemoteConnection(
      channel,
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: deviceIdentityId(desktop), endpoints: [] })
    )

    const helloResp = await exchangeRaw('connection.hello', { protocolVersions: [1] })
    if ('error' in helloResp) throw new Error(JSON.stringify(helloResp.error))

    const authResp = await exchangeRaw('connection.authenticate', { deviceId: pairedDeviceId })
    if ('error' in authResp) throw new Error(JSON.stringify(authResp.error))
  })

  afterEach(async () => {
    remote.dispose()
    client.abort(new Error('Teardown'))
    channel.abort(new Error('Teardown'))
    phoneSocket.terminate()
    desktopSocket.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    hub.dispose()
    await agentJobs._doStop()
    await jobManager._doStop()
    await scheduler._doStop()
    BaseService.resetInstances()
  })

  it('creates tasks atomically with idempotent replay, IDEMPOTENCY_CONFLICT, and durable domain rejections', async () => {
    const ws = agentWorkspaceService.findOrCreateByPath('/tmp/remote-create-ws')
    const commandId = randomUUID()
    const createParams = {
      commandId,
      agentId: AGENT_ID,
      name: 'Daily summary',
      prompt: 'Summarize all open PRs',
      trigger: { kind: 'interval' as const, ms: 60_000 },
      workspace: { kind: 'registered' as const, id: ws.id },
      timeoutMinutes: 0,
      reuse: { kind: 'fresh' as const }
    }

    const receipt = await rpc('agent.tasks.create', createParams)
    expect(receipt.status).toBe('applied')
    const taskId = (receipt.result as { taskId: string }).taskId
    expect(taskId).toBeTruthy()
    expect(scheduler.has(`schedule:${taskId}`)).toBe(true)

    const { task } = await rpc('agent.tasks.get', { taskId })
    expect(task).toMatchObject({
      taskId,
      agentId: AGENT_ID,
      name: 'Daily summary',
      status: 'active',
      timeoutMinutes: 0,
      workspace: { kind: 'registered', id: ws.id },
      reuse: { kind: 'fresh' }
    })

    // Exact replay returns the same receipt without creating a duplicate task
    expect(await rpc('agent.tasks.create', createParams)).toEqual(receipt)
    expect(agentTaskService.queryTasks({ agentId: AGENT_ID }).total).toBe(1)

    // Same commandId with a modified body fails with IDEMPOTENCY_CONFLICT
    const conflictErr = await rpcError('agent.tasks.create', { ...createParams, name: 'Different name' })
    expect(conflictErr.data).toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' })

    // Duplicate task name -> durable rejected receipt with CONFLICT
    const dupReceipt = await rpc('agent.tasks.create', { ...createParams, commandId: randomUUID() })
    expect(dupReceipt).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    // Invalid cron expression -> durable rejected receipt with CONFLICT
    const badCron = await rpc('agent.tasks.create', {
      ...createParams,
      commandId: randomUUID(),
      name: 'Bad cron',
      trigger: { kind: 'cron', expr: 'not-a-cron' }
    })
    expect(badCron).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    // Reserved heartbeat prompt -> durable rejected receipt with CONFLICT
    const reserved = await rpc('agent.tasks.create', {
      ...createParams,
      commandId: randomUUID(),
      name: 'Reserved prompt',
      prompt: '  __heartbeat__  '
    })
    expect(reserved).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    // Missing registered workspace -> durable rejected receipt with NOT_FOUND
    const missingWs = await rpc('agent.tasks.create', {
      ...createParams,
      commandId: randomUUID(),
      name: 'Missing ws',
      workspace: { kind: 'registered', id: 'no-such-workspace' }
    })
    expect(missingWs).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })
  })

  it('updates tasks with durable receipts, replay, IDEMPOTENCY_CONFLICT, channelIds preservation, and expectedUpdatedAt', async () => {
    dbh.db
      .insert(agentChannelTable)
      .values({
        id: 'desktop-ch-1',
        type: 'telegram',
        name: 'Desktop Telegram',
        agentId: AGENT_ID,
        workspace: { type: 'system' },
        config: {}
      })
      .run()

    const created = agentJobs.createTask(AGENT_ID, {
      name: 'Desktop-owned task',
      prompt: 'Initial prompt',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5,
      channelIds: ['desktop-ch-1']
    })

    // Stale expectedUpdatedAt settles as a durable rejected receipt with CONFLICT
    const staleCmdId = randomUUID()
    const staleReceipt = await rpc('agent.tasks.update', {
      commandId: staleCmdId,
      taskId: created.id,
      expectedUpdatedAt: '1970-01-01T00:00:00.000Z',
      name: 'Should fail'
    })
    expect(staleReceipt).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(await rpc('agent.commands.get', { commandId: staleCmdId })).toEqual(staleReceipt)

    // Valid update succeeds with durable receipt, preserves channelIds, and converts timeoutMinutes: 0 -> unlimited
    const updateCmdId = randomUUID()
    const updateParams = {
      commandId: updateCmdId,
      taskId: created.id,
      expectedUpdatedAt: created.updatedAt,
      name: 'Updated remotely',
      prompt: 'New prompt',
      timeoutMinutes: 0,
      reuse: { kind: 'reuse' as const }
    }
    const updateReceipt = await rpc('agent.tasks.update', updateParams)
    expect(updateReceipt.status).toBe('applied')
    expect(updateReceipt.result).toEqual({ taskId: created.id })
    expect((await rpc('agent.tasks.get', { taskId: created.id })).task).toMatchObject({
      taskId: created.id,
      name: 'Updated remotely',
      timeoutMinutes: 0,
      reuse: { kind: 'reuse', sessionId: null }
    })

    // Exact replay (even though expectedUpdatedAt is now behind the updated row) returns the original applied receipt
    expect(await rpc('agent.tasks.update', updateParams)).toEqual(updateReceipt)
    expect(await rpc('agent.commands.get', { commandId: updateCmdId })).toEqual(updateReceipt)

    // Same commandId with altered expectedUpdatedAt or patch body throws IDEMPOTENCY_CONFLICT
    expect(
      (await rpcError('agent.tasks.update', { ...updateParams, expectedUpdatedAt: '2099-01-01T00:00:00.000Z' })).data
    ).toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' })
    expect((await rpcError('agent.tasks.update', { ...updateParams, name: 'Altered' })).data).toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT'
    })

    const subs = dbh.db.select().from(agentChannelTaskTable).where(eq(agentChannelTaskTable.taskId, created.id)).all()
    expect(subs).toEqual([{ channelId: 'desktop-ch-1', taskId: created.id }])
  })

  it('detects bound conversation unbinding via expectedUpdatedAt after archive and restore', async () => {
    const convo = agentSessionService.create({
      agentId: AGENT_ID,
      name: 'Bound conversation',
      workspace: { type: 'system' }
    })
    const task = agentJobs.createTask(AGENT_ID, {
      name: 'Sticky remote task',
      prompt: 'Reuse me',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5,
      reuseSession: true,
      reuseSessionId: convo.id
    })

    const before = (await rpc('agent.tasks.get', { taskId: task.id })).task
    expect(before.reuse).toEqual({ kind: 'reuse', sessionId: convo.id })

    // Archiving unbinds the conversation and advances job_schedule.updatedAt
    await lifecycle.archiveSessions([convo.id])
    // Restoring the conversation leaves the task unbound
    dbh.db.update(agentSessionTable).set({ deletedAt: null }).where(eq(agentSessionTable.id, convo.id)).run()

    // Stale patch carrying pre-archive expectedUpdatedAt must reject instead of rebinding convo
    const staleRebind = await rpc('agent.tasks.update', {
      commandId: randomUUID(),
      taskId: task.id,
      expectedUpdatedAt: before.updatedAt,
      reuse: { kind: 'reuse', sessionId: convo.id }
    })
    expect(staleRebind).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const after = (await rpc('agent.tasks.get', { taskId: task.id })).task
    expect(after.reuse).toEqual({ kind: 'reuse', sessionId: null })
    expect(after.updatedAt).not.toBe(before.updatedAt)

    // Re-reading fresh updatedAt allows explicit rebind
    const freshRebind = await rpc('agent.tasks.update', {
      commandId: randomUUID(),
      taskId: task.id,
      expectedUpdatedAt: after.updatedAt,
      reuse: { kind: 'reuse', sessionId: convo.id }
    })
    expect(freshRebind.status).toBe('applied')
    expect(freshRebind.result).toEqual({ taskId: task.id })
    expect((await rpc('agent.tasks.get', { taskId: task.id })).task.reuse).toEqual({
      kind: 'reuse',
      sessionId: convo.id
    })
  })

  it('keeps trigger updates free of stale receipt snapshots so immediate follow-up edits succeed', async () => {
    const task = agentJobs.createTask(AGENT_ID, {
      name: 'Interval task',
      prompt: 'Ping',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })

    const initial = (await rpc('agent.tasks.get', { taskId: task.id })).task
    expect(initial.nextRunAt).not.toBeNull()

    // Trigger change re-arms the schedule post-commit (persisting nextRun and advancing updatedAt).
    const triggerCmdId = randomUUID()
    const triggerParams = {
      commandId: triggerCmdId,
      taskId: task.id,
      expectedUpdatedAt: initial.updatedAt,
      trigger: { kind: 'interval' as const, ms: 120_000 }
    }
    const triggerReceipt = await rpc('agent.tasks.update', triggerParams)
    expect(triggerReceipt.status).toBe('applied')
    expect(triggerReceipt.result).toEqual({ taskId: task.id })
    expect(await rpc('agent.tasks.update', triggerParams)).toEqual(triggerReceipt)
    expect(await rpc('agent.commands.get', { commandId: triggerCmdId })).toEqual(triggerReceipt)

    // Reading via agent.tasks.get immediately after returns the post-rearm nextRunAt and authoritative updatedAt
    const afterTrigger = (await rpc('agent.tasks.get', { taskId: task.id })).task
    expect(afterTrigger.trigger).toEqual({ kind: 'interval', ms: 120_000 })
    expect(afterTrigger.nextRunAt).not.toBeNull()
    expect(Date.parse(afterTrigger.updatedAt)).toBeGreaterThan(Date.parse(initial.updatedAt))

    // Follow-up edit using the authoritative updatedAt succeeds instead of failing with STALE_REVISION
    const followupReceipt = await rpc('agent.tasks.update', {
      commandId: randomUUID(),
      taskId: task.id,
      expectedUpdatedAt: afterTrigger.updatedAt,
      name: 'Renamed after trigger change'
    })
    expect(followupReceipt.status).toBe('applied')
    expect(followupReceipt.result).toEqual({ taskId: task.id })
    expect((await rpc('agent.tasks.get', { taskId: task.id })).task).toMatchObject({
      taskId: task.id,
      name: 'Renamed after trigger change',
      trigger: { kind: 'interval', ms: 120_000 }
    })
  })

  it('pauses and resumes tasks with durable receipts, replay, IDEMPOTENCY_CONFLICT, and strict state checks', async () => {
    const task = agentJobs.createTask(AGENT_ID, {
      name: 'Toggleable',
      prompt: 'Ping',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })
    const otherTask = agentJobs.createTask(AGENT_ID, {
      name: 'Other toggleable',
      prompt: 'Pong',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })

    const pauseCmdId = randomUUID()
    const pauseReceipt = await rpc('agent.tasks.pause', { commandId: pauseCmdId, taskId: task.id })
    expect(pauseReceipt.status).toBe('applied')
    expect((pauseReceipt.result as { task: { status: string } }).task.status).toBe('paused')
    expect(scheduler.has(`schedule:${task.id}`)).toBe(false)

    // Exact replay + agent.commands.get reconciliation + IDEMPOTENCY_CONFLICT on different taskId
    expect(await rpc('agent.tasks.pause', { commandId: pauseCmdId, taskId: task.id })).toEqual(pauseReceipt)
    expect(await rpc('agent.commands.get', { commandId: pauseCmdId })).toEqual(pauseReceipt)
    expect((await rpcError('agent.tasks.pause', { commandId: pauseCmdId, taskId: otherTask.id })).data).toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT'
    })

    // Idempotent pause with a new commandId
    const secondPause = await rpc('agent.tasks.pause', { commandId: randomUUID(), taskId: task.id })
    expect(secondPause.status).toBe('applied')
    expect((secondPause.result as { task: { status: string } }).task.status).toBe('paused')

    const resumeCmdId = randomUUID()
    const resumeReceipt = await rpc('agent.tasks.resume', { commandId: resumeCmdId, taskId: task.id })
    expect(resumeReceipt.status).toBe('applied')
    expect((resumeReceipt.result as { task: { status: string } }).task.status).toBe('active')
    expect(scheduler.has(`schedule:${task.id}`)).toBe(true)

    // Exact replay + agent.commands.get + IDEMPOTENCY_CONFLICT on resume
    expect(await rpc('agent.tasks.resume', { commandId: resumeCmdId, taskId: task.id })).toEqual(resumeReceipt)
    expect(await rpc('agent.commands.get', { commandId: resumeCmdId })).toEqual(resumeReceipt)
    expect((await rpcError('agent.tasks.resume', { commandId: resumeCmdId, taskId: otherTask.id })).data).toMatchObject(
      { reason: 'IDEMPOTENCY_CONFLICT' }
    )

    // Completed one-shot rejects pause and resume with durable CONFLICT receipts
    const onceAt = Date.now() - 5000
    const completed = agentJobs.createTask(AGENT_ID, {
      name: 'Spent',
      prompt: 'Once',
      trigger: { kind: 'once', at: onceAt },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })
    jobScheduleService.markFired(completed.id, onceAt + 1000, null)
    expect(await rpc('agent.tasks.pause', { commandId: randomUUID(), taskId: completed.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'CONFLICT' }
    })
    expect(await rpc('agent.tasks.resume', { commandId: randomUUID(), taskId: completed.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'CONFLICT' }
    })
  })

  it('runs a task atomically with single enqueue notification, serializes against deletion, and cancels active runs', async () => {
    const hold = jobManager.pause('keep manual run queued')
    const notifySpy = vi.spyOn(agentTaskService, 'notifyRunChange')
    try {
      const task = agentJobs.createTask(AGENT_ID, {
        name: 'Runnable',
        prompt: 'Run now',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { type: 'system' },
        timeoutMinutes: 5
      })
      const otherTask = agentJobs.createTask(AGENT_ID, {
        name: 'Other runnable',
        prompt: 'Run other',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { type: 'system' },
        timeoutMinutes: 5
      })

      const runCmdId = randomUUID()
      const runReceipt = await rpc('agent.tasks.run', { commandId: runCmdId, taskId: task.id })
      expect(runReceipt.status).toBe('applied')
      const { runId } = runReceipt.result as { taskId: string; runId: string }

      // Immediate runs.get succeeds with zero race
      const { run } = await rpc('agent.tasks.runs.get', { taskId: task.id, runId })
      expect(run).toMatchObject({ runId, taskId: task.id, status: 'queued' })

      // Flush post-commit microtask and confirm enqueue membership was published once (not duplicated)
      await Promise.resolve()
      await Promise.resolve()
      expect(
        notifySpy.mock.calls.filter(([tId, rId, kind]) => tId === task.id && rId === runId && kind === 'membership')
      ).toHaveLength(1)

      // Replay returns same receipt without enqueueing a second job
      expect(await rpc('agent.tasks.run', { commandId: runCmdId, taskId: task.id })).toEqual(runReceipt)
      expect(jobService.list({ scheduleId: task.id })).toHaveLength(1)

      // Same commandId with different taskId -> IDEMPOTENCY_CONFLICT
      expect((await rpcError('agent.tasks.run', { commandId: runCmdId, taskId: otherTask.id })).data).toMatchObject({
        reason: 'IDEMPOTENCY_CONFLICT'
      })

      // Foreign taskId on runs.cancel -> durable NOT_FOUND
      const foreignCancel = await rpc('agent.tasks.runs.cancel', {
        commandId: randomUUID(),
        taskId: otherTask.id,
        runId
      })
      expect(foreignCancel).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })

      // Non-agent.task job forged into audit table -> durable NOT_FOUND, job untouched
      const nonTaskJob = jobManager.enqueue('remote.test.other', {})
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id: 'forged-run',
          jobId: nonTaskJob.id,
          taskId: task.id,
          agentId: AGENT_ID,
          trigger: 'manual',
          status: 'queued',
          scheduledAt: Date.now()
        })
        .run()
      const nonTaskCancel = await rpc('agent.tasks.runs.cancel', {
        commandId: randomUUID(),
        taskId: task.id,
        runId: 'forged-run'
      })
      expect(nonTaskCancel).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })
      expect(jobService.getById(nonTaskJob.id)?.status).toBe('pending')

      // Cancel the real queued run -> applied with disposition: 'cancelled'
      const cancelCmdId = randomUUID()
      const cancelReceipt = await rpc('agent.tasks.runs.cancel', {
        commandId: cancelCmdId,
        taskId: task.id,
        runId
      })
      expect(cancelReceipt).toMatchObject({
        status: 'applied',
        result: { taskId: task.id, runId, disposition: 'cancelled' }
      })
      expect(await rpc('agent.tasks.runs.cancel', { commandId: cancelCmdId, taskId: task.id, runId })).toEqual(
        cancelReceipt
      )
      expect((await rpc('agent.tasks.runs.get', { taskId: task.id, runId })).run.status).toBe('cancelled')

      // Cancelling an already-terminal run with a new commandId -> durable CONFLICT
      const terminalCancel = await rpc('agent.tasks.runs.cancel', {
        commandId: randomUUID(),
        taskId: task.id,
        runId
      })
      expect(terminalCancel).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

      // Remote agent.tasks.run issued during desktop deleteTask async cleanup must serialize and never leak a job
      const raceTask = agentJobs.createTask(AGENT_ID, {
        name: 'Delete-run race task',
        prompt: 'Do not leak',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { type: 'system' },
        timeoutMinutes: 5
      })
      const linkedSession = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Race conversation',
        workspace: { type: 'system' }
      })
      dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, raceTask.id, linkedSession.id))

      let enteredClose!: () => void
      let releaseClose!: () => void
      const closeEntered = new Promise<void>((resolve) => {
        enteredClose = resolve
      })
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve
      })
      const runtimeSvc = application.get('AgentSessionRuntimeService')
      const closeSpy = vi.spyOn(runtimeSvc, 'closeSessionForArchive').mockImplementationOnce(async () => {
        enteredClose()
        await closeGate
      })
      try {
        const deletePromise = agentJobs.deleteTask(AGENT_ID, raceTask.id, { deleteConversations: true })
        await closeEntered

        const remoteRunPromise = rpc('agent.tasks.run', { commandId: randomUUID(), taskId: raceTask.id })
        // Give the WS frame time to reach agentTaskMutations and queue behind taskLocks
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(jobService.list({ scheduleId: raceTask.id })).toHaveLength(0)

        releaseClose()
        expect(await deletePromise).toBe(true)
        expect(await remoteRunPromise).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })
        expect(jobService.list({ scheduleId: raceTask.id })).toHaveLength(0)
        // Confirm no orphaned unattributed pending agent.task job escaped schedule deletion
        expect(jobService.list({ type: 'agent.task', status: ['pending', 'delayed', 'running'] })).toHaveLength(0)
      } finally {
        closeSpy.mockRestore()
      }
    } finally {
      notifySpy.mockRestore()
      hold.dispose()
    }
  })

  it('deletes tasks, rejects deleteConversations: true with CONFLICT when busy, and supports replay', async () => {
    const task = agentJobs.createTask(AGENT_ID, {
      name: 'Deletable',
      prompt: 'Clean me up',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })
    const session = agentSessionService.create({
      agentId: AGENT_ID,
      name: 'Task conversation',
      workspace: { type: 'system' }
    })
    dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, task.id, session.id))

    // Busy related conversation blocks deleteConversations: true with CONFLICT and preserves the task
    isSessionBusyForArchive.mockReturnValue(true)
    const busyReceipt = await rpc('agent.tasks.delete', {
      commandId: randomUUID(),
      taskId: task.id,
      deleteConversations: true
    })
    expect(busyReceipt).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(agentTaskService.getTaskById(task.id)).not.toBeNull()
    expect(scheduler.has(`schedule:${task.id}`)).toBe(true)

    // Once idle, delete succeeds and archives the conversation
    isSessionBusyForArchive.mockReturnValue(false)
    const deleteCmdId = randomUUID()
    const deletedReceipt = await rpc('agent.tasks.delete', {
      commandId: deleteCmdId,
      taskId: task.id,
      deleteConversations: true
    })
    expect(deletedReceipt).toMatchObject({
      status: 'applied',
      result: { taskId: task.id, deleted: true }
    })
    expect(agentTaskService.getTaskById(task.id)).toBeNull()
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()?.deletedAt
    ).toBeTruthy()

    // Exact replay returns original applied receipt
    expect(
      await rpc('agent.tasks.delete', {
        commandId: deleteCmdId,
        taskId: task.id,
        deleteConversations: true
      })
    ).toEqual(deletedReceipt)
  })

  it('rejects hidden doctor agents, scopes disabled local-agent guards to execution, and enforces revoked grants', async () => {
    const doctorId = 'doctor-hidden'
    seedAgent(doctorId, { configuration: { builtin_role: BUILTIN_AGENT_ROLE.DOCTOR } })
    const doctorTask = jobScheduleService.create({
      type: 'agent.task',
      name: 'doctor-secret',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId: doctorId, prompt: 'internal', timeoutMinutes: 2, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' }
    })

    const createDoctor = await rpc('agent.tasks.create', {
      commandId: randomUUID(),
      agentId: doctorId,
      name: 'Doctor job',
      prompt: 'Inspect',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { kind: 'system' }
    })
    expect(createDoctor).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })
    expect(await rpc('agent.tasks.pause', { commandId: randomUUID(), taskId: doctorTask.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })
    expect(
      await rpc('agent.tasks.update', { commandId: randomUUID(), taskId: doctorTask.id, name: 'x' })
    ).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })
    expect(await rpc('agent.tasks.run', { commandId: randomUUID(), taskId: doctorTask.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'NOT_FOUND' }
    })

    // Disabled local agent allows editing & pausing existing paused tasks, while blocking create, resume, and run
    const localId = 'local-disabled'
    seedLocalAgent(localId, true)
    const localTask = agentJobs.createTask(localId, {
      name: 'Local task',
      prompt: 'Check local',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })
    agentService.updateAgent(localId, { localRuntime: { enabled: false } })

    const disabledEdit = await rpc('agent.tasks.update', {
      commandId: randomUUID(),
      taskId: localTask.id,
      name: 'Edited while disabled',
      prompt: 'Updated prompt'
    })
    expect(disabledEdit.status).toBe('applied')
    expect(disabledEdit.result).toEqual({ taskId: localTask.id })
    expect((await rpc('agent.tasks.get', { taskId: localTask.id })).task).toMatchObject({
      taskId: localTask.id,
      name: 'Edited while disabled',
      status: 'paused'
    })
    expect(scheduler.has(`schedule:${localTask.id}`)).toBe(false)

    const disabledPause = await rpc('agent.tasks.pause', { commandId: randomUUID(), taskId: localTask.id })
    expect(disabledPause.status).toBe('applied')
    expect((disabledPause.result as { task: { status: string } }).task.status).toBe('paused')

    expect(
      await rpc('agent.tasks.create', {
        commandId: randomUUID(),
        agentId: localId,
        name: 'New local',
        prompt: 'Blocked',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { kind: 'system' }
      })
    ).toMatchObject({ status: 'rejected', error: { reason: 'TARGET_UNAVAILABLE' } })
    expect(await rpc('agent.tasks.resume', { commandId: randomUUID(), taskId: localTask.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'TARGET_UNAVAILABLE' }
    })
    expect(await rpc('agent.tasks.run', { commandId: randomUUID(), taskId: localTask.id })).toMatchObject({
      status: 'rejected',
      error: { reason: 'TARGET_UNAVAILABLE' }
    })

    // Mid-flight grant revocation rejects after await on async mutations
    const midFlightTask = agentJobs.createTask(AGENT_ID, {
      name: 'Mid-flight revoke',
      prompt: 'Active',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })
    const origPause = agentJobs.pauseTask.bind(agentJobs)
    const pauseSpy = vi.spyOn(agentJobs, 'pauseTask').mockImplementationOnce(async (agentId, taskId, opts) => {
      const result = await origPause(agentId, taskId, opts)
      apiGatewayPairedDeviceService.revokeRemoteCapability(pairedDeviceId, 'agent')
      return result
    })
    try {
      expect(
        (await rpcError('agent.tasks.pause', { commandId: randomUUID(), taskId: midFlightTask.id })).data
      ).toMatchObject({
        reason: 'GRANT_REVOKED'
      })
    } finally {
      pauseSpy.mockRestore()
    }

    // Revoked grant rejects subsequent mutations with GRANT_REVOKED
    expect(
      (await rpcError('agent.tasks.pause', { commandId: randomUUID(), taskId: midFlightTask.id })).data
    ).toMatchObject({
      reason: 'GRANT_REVOKED'
    })
    expect(
      await rpcError('agent.tasks.create', {
        commandId: randomUUID(),
        agentId: AGENT_ID,
        name: 'After revoke',
        prompt: 'Blocked',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { kind: 'system' }
      })
    ).toMatchObject({ data: { reason: 'GRANT_REVOKED' } })
  })

  it('serializes remote update/resume behind deleteTask and re-checks revoked grants after acquiring taskLocks', async () => {
    const wsA = agentWorkspaceService.findOrCreateByPath('/tmp/remote-ws-bound-a')
    const wsB = agentWorkspaceService.findOrCreateByPath('/tmp/remote-ws-bound-b')
    const convoA = agentSessionService.create({
      agentId: AGENT_ID,
      name: 'Bound remote convo',
      workspace: { type: 'user', workspaceId: wsA.id }
    })
    const boundTask = agentJobs.createTask(AGENT_ID, {
      name: 'Bound remote workspace invariant',
      prompt: 'Check',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'user', workspaceId: wsA.id },
      timeoutMinutes: 5,
      reuseSession: true,
      reuseSessionId: convoA.id
    })

    // Re-specifying the already-bound conversation alongside a different workspace must keep the conversation's workspace
    const invariantReceipt = await rpc('agent.tasks.update', {
      commandId: randomUUID(),
      taskId: boundTask.id,
      reuse: { kind: 'reuse', sessionId: convoA.id },
      workspace: { kind: 'registered', id: wsB.id }
    })
    expect(invariantReceipt.status).toBe('applied')
    expect(invariantReceipt.result).toEqual({ taskId: boundTask.id })
    expect((await rpc('agent.tasks.get', { taskId: boundTask.id })).task).toMatchObject({
      workspace: { kind: 'registered', id: wsA.id },
      reuse: { kind: 'reuse', sessionId: convoA.id }
    })

    // Concurrent agent.tasks.update must wait for deleteTask and never mutate mid-delete
    const runtimeSvc = application.get('AgentSessionRuntimeService')
    const runDeleteRace = async <T>(
      name: string,
      issueRemote: (taskId: string) => Promise<T>,
      assertWhileSuspended: (taskId: string) => void
    ): Promise<T> => {
      const raceTask = agentJobs.createTask(AGENT_ID, {
        name,
        prompt: 'Original',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { type: 'system' },
        timeoutMinutes: 5
      })
      const raceSession = agentSessionService.create({
        agentId: AGENT_ID,
        name: `${name} session`,
        workspace: { type: 'system' }
      })
      dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, raceTask.id, raceSession.id))

      let enteredClose!: () => void
      let releaseClose!: () => void
      const closeEntered = new Promise<void>((resolve) => {
        enteredClose = resolve
      })
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve
      })
      const closeSpy = vi.spyOn(runtimeSvc, 'closeSessionForArchive').mockImplementationOnce(async () => {
        enteredClose()
        await closeGate
      })
      try {
        const deletePromise = agentJobs.deleteTask(AGENT_ID, raceTask.id, { deleteConversations: true })
        await closeEntered

        const remotePromise = issueRemote(raceTask.id)
        await new Promise((resolve) => setTimeout(resolve, 25))
        assertWhileSuspended(raceTask.id)

        releaseClose()
        expect(await deletePromise).toBe(true)
        const result = await remotePromise
        expect(scheduler.has(`schedule:${raceTask.id}`)).toBe(false)
        return result
      } finally {
        closeSpy.mockRestore()
      }
    }

    const updateRaceReceipt = await runDeleteRace(
      'Delete-update race',
      (taskId) => rpc('agent.tasks.update', { commandId: randomUUID(), taskId, name: 'Mid-delete rename' }),
      (taskId) => {
        expect(scheduler.has(`schedule:${taskId}`)).toBe(false)
        expect(agentTaskService.getTaskById(taskId)?.name).toBe('Delete-update race')
      }
    )
    expect(updateRaceReceipt).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })

    const resumeRaceReceipt = await runDeleteRace(
      'Delete-resume race',
      (taskId) => rpc('agent.tasks.resume', { commandId: randomUUID(), taskId }),
      (taskId) => {
        expect(scheduler.has(`schedule:${taskId}`)).toBe(false)
      }
    )
    expect(resumeRaceReceipt).toMatchObject({ status: 'rejected', error: { reason: 'NOT_FOUND' } })

    // Revoking the agent grant while agent.tasks.run is queued on taskLocks must execute zero side effects
    const revokeTask = agentJobs.createTask(AGENT_ID, {
      name: 'Queued revoke guard',
      prompt: 'Must not run',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })
    let enteredLock!: () => void
    let releaseLock!: () => void
    const lockEntered = new Promise<void>((resolve) => {
      enteredLock = resolve
    })
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const holderPromise = agentJobs.withTaskLock(revokeTask.id, async () => {
      enteredLock()
      await lockGate
    })
    await lockEntered

    const runCmdId = randomUUID()
    const queuedRun = rpcError('agent.tasks.run', { commandId: runCmdId, taskId: revokeTask.id })
    await new Promise((resolve) => setTimeout(resolve, 25))

    // Revoke before releasing the per-task lock
    apiGatewayPairedDeviceService.revokeRemoteCapability(pairedDeviceId, 'agent')
    releaseLock()
    await holderPromise

    expect((await queuedRun).data).toMatchObject({ reason: 'GRANT_REVOKED' })
    expect(jobService.list({ scheduleId: revokeTask.id })).toHaveLength(0)
    // Queued command was never admitted into durable receipts after grant revocation
    const receipts = dbh.db.select({ commandId: remoteCommandTable.commandId }).from(remoteCommandTable).all()
    expect(receipts.some((row) => row.commandId === runCmdId)).toBe(false)
  })
})
