import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockFileIntakeUtils } from '@test-mocks/main/FileIntakeService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import type { UIMessageChunk } from 'ai'
import { eq } from 'drizzle-orm'
import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { application } from '@application'
import type * as RelayClient from '@cherrystudio/relay-client'
import type * as RemoteProtocol from '@cherrystudio/remote-protocol'
import { jsonRpcResponseSchema, remoteLimits } from '@cherrystudio/remote-protocol'
import {
  agentCheckpointPageSchema as legacyPageSchema,
  agentEventBatchSchema as legacyBatchSchema,
  applyAgentEvents as applyLegacyEvents,
  installAgentCheckpoint as installLegacyCheckpoint
} from '@cherrystudio/remote-protocol-v0/agent'
import {
  type AgentCheckpointPage,
  type AgentEventBatch,
  type AgentProjection,
  type AgentMethod,
  type AgentParams,
  type AgentResult,
  agentMethods,
  applyAgentEvents,
  installAgentCheckpoint,
  interactionFormSchema
} from '@cherrystudio/remote-protocol/agent'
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
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobTable } from '@data/db/schemas/job'
import { pinTable } from '@data/db/schemas/pin'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import type { DbOrTx } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { AgentSessionDeliveryRoutingError, agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { fileEntryService } from '@data/services/FileEntryService'
import { fileRefService } from '@data/services/FileRefService'
import { setMessageProvenanceTx } from '@data/services/importedSessionHistory'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { remoteCommandService } from '@data/services/RemoteCommandService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { AgentSessionMessageBackend } from '@main/ai/agentSession/persistence/AgentSessionMessageBackend'
import { modelRouterRegistry } from '@main/ai/routing'
import type * as LocalRuntimeDriver from '@main/ai/runtime/LocalRuntimeDriver'
import { startAgentSessionRun, type StreamListener } from '@main/ai/streamManager'
import type { StreamErrorResult } from '@main/ai/streamManager'
import {
  agentChatContextProvider,
  AgentChatContextProvider
} from '@main/ai/streamManager/context/AgentChatContextProvider'
import { PersistenceListener } from '@main/ai/streamManager/listeners/PersistenceListener'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { BaseService } from '@main/core/lifecycle'
import { FileManager, FileIntakeService } from '@main/services/file'
import type { FileManagerDeps } from '@main/services/file/internal/deps'
import { createInternal } from '@main/services/file/internal/entry/create'
import { LOCAL_AGENT_PRESETS, type LocalAgentConfiguration } from '@shared/ai/localAgent'
import type { AiToolApprovalRespondResponse } from '@shared/ai/transport'
import { CHERRY_CLOUD_AUTO_MODEL_ID, CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { FileEntryIdSchema } from '@shared/data/types/file'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli, DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'

import { loopback } from '../../remoteClient/__tests__/loopback'
import { ClientStore } from '../../remoteClient/clientStore'
import { RemoteDesktopClientService } from '../../remoteClient/RemoteDesktopClientService'
import { COALESCE_WINDOW_MS, RemoteAgentHub } from '../agentJournal'
import { inputDigest, sha256, sliceContent, toMessageModel, wireToolCallId, wireToolPartId } from '../agentQueries'
import { AttachmentPresenceService } from '../AttachmentPresenceService'
import { buildLocalAgentAvatarAssets } from '../localAgentAvatarAssets'
import * as localAgentAvatars from '../localAgentAvatars'
import { clearLocalAgentModelCache, localNativeProviderId, supportsLocalAgentGatewayModels } from '../localAgentModels'
import { RemoteAccessService } from '../RemoteAccessService'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'

vi.mock('@cherrystudio/relay-client', async (original) => ({ ...(await original<typeof RelayClient>()) }))
vi.mock('../localAgentAvatars', { spy: true })

const fake = vi.hoisted(() => {
  const streams = new Map<string, StreamListener[]>()
  const cloudReceipt: {
    models: {
      freshness: 'unknown' | 'fresh' | 'stale'
      observedRevision?: number
      error?: string | null
      value?: {
        availableModelIds: { agent: string[]; general: string[] }
        quotaExhaustedModelIds: string[]
      }
    }
  } = { models: { freshness: 'unknown', error: null } }
  return {
    streams,
    files: {
      publishIntake: vi.fn(),
      getById: vi.fn(),
      createInternalEntry: vi.fn(),
      getUrl: vi.fn(),
      getPhysicalPath: vi.fn()
    },
    cloud: {
      receipt: cloudReceipt,
      syncEntitledModelsIfStale: vi.fn(async (): Promise<unknown> => undefined)
    },
    listLocalAgentModels: vi.fn(),
    replayBudget: undefined as number | undefined,
    onStarted: undefined as undefined | ((listeners: StreamListener[]) => Promise<void>),
    manager: {
      withDispatchLock: vi.fn(async (_topic: string, run: () => Promise<unknown>) => run()),
      whenTerminalDispatchSettled: async () => {},
      isWriteQuiesced: false,
      send: vi.fn(),
      hasLiveStream: (topicId: string) => streams.has(topicId),
      hasUnsettledTopicWork: (topicId: string) => streams.has(topicId),
      addListener: (topicId: string, listener: StreamListener) => {
        const listeners = streams.get(topicId)
        if (!listeners) return false
        listeners.push(listener)
        return true
      },
      abortAndDrain: vi.fn(async (_topicId: string, _reason: string, beforeAbort?: () => void) => {
        beforeAbort?.()
      })
    },
    runtime: {
      assertSessionWritable() {},
      async prepareBranch() {},
      isSlashCommandPending: () => false,
      getSessionBusyState: () => ({ busy: false }),
      isSessionBusy: () => false,
      isSessionBusyForArchive: () => false,
      respondToolApproval: vi.fn((): AiToolApprovalRespondResponse => ({ ok: true })),
      cancelSessionForks: async () => {},
      closeSession: async () => {},
      recoverSessionForks: async () => {}
    },
    delivery: { drainSessionQueues: async () => {}, kick() {} }
  }
})

vi.mock('@cherrystudio/remote-protocol', async (importOriginal) => {
  const original = await importOriginal<typeof RemoteProtocol>()
  return {
    ...original,
    remoteLimits: {
      ...original.remoteLimits,
      get globalReplayBytes() {
        return fake.replayBudget ?? original.remoteLimits.globalReplayBytes
      }
    }
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    CherryCloudService: {
      getAccountReceipt: () => fake.cloud.receipt,
      syncEntitledModelsIfStale: () => fake.cloud.syncEntitledModelsIfStale()
    },
    FileManager: fake.files,
    AiStreamManager: fake.manager,
    AgentSessionRuntimeService: fake.runtime,
    AgentSessionDeliveryService: fake.delivery
  } as never)
})

vi.mock('@main/ai/runtime/LocalRuntimeDriver', async (importOriginal) => {
  const original = await importOriginal<typeof LocalRuntimeDriver>()
  return {
    ...original,
    listLocalAgentModels: (...args: Parameters<typeof original.listLocalAgentModels>) =>
      fake.listLocalAgentModels(...args)
  }
})

vi.mock('@main/ai/streamManager', () => ({
  startAgentSessionRun: vi.fn(
    async (input: {
      sessionId: string
      userParts: CherryMessagePart[]
      listeners: StreamListener[]
      beforePersist?: () => void
      onPersist?: (tx: DbOrTx, messages: { assistantMessageId: string; userMessageId: string }) => void
    }) => {
      const topicId = `agent-session:${input.sessionId}`
      if (fake.streams.has(topicId)) return { mode: 'not-started', reason: 'busy' }
      const { application } = await import('@application')
      application.get('DbService').withWriteTx((tx) => {
        input.beforePersist?.()
        const userMessageId = randomUUID()
        agentSessionMessageService.saveMessagesTx(tx, {
          sessionId: input.sessionId,
          messages: [{ id: userMessageId, role: 'user', data: { parts: input.userParts } }]
        })
        input.onPersist?.(tx, { assistantMessageId: randomUUID(), userMessageId })
      })
      fake.streams.set(topicId, [...input.listeners])
      await fake.onStarted?.(input.listeners)
      return { mode: 'started' }
    }
  )
}))

const integrity = { sha256 }
const taskRequests = [
  ['agent.tasks.list', {}],
  ['agent.tasks.get', { taskId: 'missing' }],
  ['agent.tasks.runs.list', { taskId: 'missing' }],
  ['agent.tasks.runs.get', { taskId: 'missing', runId: 'missing' }],
  ['agent.tasks.content.read', { taskId: 'missing', contentId: 'prompt', revision: '0', offset: '0', maxBytes: 1 }]
] as const
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 3))
const settleDeltas = async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, COALESCE_WINDOW_MS))
  for (let i = 0; i < 5; i++) await tick()
}

function makeChannel(remoteIdentity: string, notifications: unknown[]): SecureChannel {
  return {
    remoteIdentity,
    protocolVersion: 1,
    offeredVersions: [1],
    async read() {
      throw new Error('Unused')
    },
    async write(value) {
      notifications.push(value)
    },
    async close() {},
    abort() {}
  }
}

describe('remote agent access', () => {
  const dbh = setupTestDatabase()
  let hub: RemoteAgentHub
  let service: RemoteAccessService
  function seedModel(providerId: string, modelId: string, name: string) {
    dbh.db.insert(userProviderTable).values({ providerId, name: 'Desktop provider', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        name,
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
  }
  const notifications: unknown[] = []
  let connection: RemoteConnection
  let sessionId: string
  let hello: { agentInteractionFormsVersion?: number; agentAvatarsVersion?: number }
  it.each(['direct', 'lan', 'relay', 'fallback', 'retire', 'recovery', 'resume', 'repeat'])(
    'pairs a desktop over %s and restores the authenticated session',
    async (mode) => {
      const root = await mkdtemp(path.join(tmpdir(), 'desktop-client-'))
      const paths = vi.spyOn(application, 'getPath').mockImplementation((key, file) => path.join(root, key, file ?? ''))
      MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
        'feature.api_gateway.enabled': true,
        'feature.api_gateway.host': '0.0.0.0'
      })
      service['identity'] = createDeviceIdentity()
      const network = await loopback(service)
      const intake = new FileIntakeService()
      MockFileIntakeUtils.setImplementation(intake)
      const files = new FileManager()
      Object.assign(application.get('FileManager'), { intakes: files.intakes })
      fake.files.publishIntake.mockImplementation((input) => files.publishIntake(input))
      fake.files.getById.mockImplementation((id) => files.getById(id))
      await mkdir(application.getPath('feature.files.data'), { recursive: true })
      let client = new RemoteDesktopClientService()
      await client._doInit()
      try {
        const invitation = await service.createInvitation()
        const qr = {
          ...invitation,
          t: 'cherry-studio-pair',
          name: 'Workstation',
          ...(mode === 'lan'
            ? { v: 2, ips: ['127.0.0.1'], port: network.port }
            : {
                v: mode === 'direct' ? 3 : 4,
                endpoints:
                  mode === 'relay'
                    ? []
                    : [{ host: '127.0.0.1', port: mode === 'fallback' ? 1 : network.port, security: 'ws' }],
                relay: mode === 'direct' ? undefined : network.relay
              })
        }
        if (mode === 'direct') {
          const desktopIdentity = deviceIdentityId(await createDeviceIdentity())
          await expect(client.pair({ code: JSON.stringify({ ...qr, desktopIdentity }) })).rejects.toThrow()
          expect(service.pendingClaims()).toEqual([])
        }
        const direct = mode !== 'relay' && mode !== 'fallback'
        const advertised = { host: '127.0.0.1', port: 2, security: 'ws' as const }
        vi.spyOn(service, 'getConnectionEndpoints').mockResolvedValue({
          desktopIdentity: invitation.desktopIdentity,
          endpoints: direct ? [advertised] : [],
          relay: direct ? null : network.relay
        })
        const claim = await client.pair({ code: JSON.stringify(qr), deviceName: 'Laptop' })
        expect(service.pendingClaims()).toMatchObject([
          { platform: 'desktop', deviceName: 'Laptop', verificationCode: claim.verificationCode }
        ])
        expect(claim.verificationCode).toMatch(/^\d{6}$/)
        service.decidePairing(claim.claimId, ['agent'])
        const status = direct ? 'direct' : 'relay'
        await vi.waitFor(async () => expect(await client.list()).toMatchObject([{ status, name: 'Workstation' }]), {
          timeout: 5000
        })
        const [profile] = await client.list()
        expect(profile).not.toHaveProperty('accessToken')
        const { connectionId } = profile
        await client._doStop()
        BaseService.resetInstances()
        client = new RemoteDesktopClientService()
        await client._doInit()
        const store = new ClientStore()
        const [saved] = (await store.load()).profiles
        const original = { commandId: randomUUID(), agentId: 'agent-1', workspace: { kind: 'system' as const } }
        if (mode === 'resume') {
          vi.spyOn(service, 'accept').mockImplementationOnce((ws) => ws.close())
          // Simulate shutdown between persisting the request and host admission.
          await store.update(([row]) => {
            row.pending = [{ method: 'agent.sessions.create', params: original }]
          })
        }
        if (mode === 'retire') {
          expect(saved.relay).toBeUndefined()
          network.closeDirect()
          client.connect(connectionId)
          await vi.waitFor(() => expect(client['links'].get(connectionId)?.timer).toBeDefined(), { timeout: 5000 })
          expect(network.relayDial).not.toHaveBeenCalled()
          return
        }
        if (direct) expect(saved.endpoints).toEqual([{ host: '127.0.0.1', port: network.port, security: 'ws' }])
        client.connect(connectionId)
        await vi.waitFor(async () => expect(await client.list()).toMatchObject([{ status }]), { timeout: 5000 })
        const agent = client.agent(connectionId)
        const rpc = agent.rpc
        const agentId = 'agent-1'
        expect((await rpc.request('agent.agents.list', {})).items).toContainEqual(expect.objectContaining({ agentId }))
        expect((await rpc.request('agent.workspaces.list', { agentId })).systemWorkspace).toBe(true)
        await rpc.request('agent.models.list', { agentId })
        if (mode === 'resume') {
          await vi.waitFor(async () => expect((await new ClientStore().load()).profiles[0].pending).toEqual([]))
          const result = await client.command(connectionId, 'agent.sessions.create', {
            ...original,
            model: undefined
          })
          expect(result).toMatchObject({ commandId: original.commandId, status: 'applied' })
          expect(await client.receipt(connectionId, original.commandId)).toEqual(result)
          await expect(
            client.command(connectionId, 'agent.sessions.create', { ...original, agentId: 'other' })
          ).rejects.toThrow('IDEMPOTENCY_CONFLICT')
          expect((await new ClientStore().load()).profiles[0].pending).toEqual([])
          return
        }
        if (mode === 'recovery') {
          const before = dbh.db.select().from(agentSessionTable).all().length
          const persisted: unknown[] = []
          const drop = new Set(['agent.sessions.create', 'agent.messages.send'])
          const send = RemoteConnection.prototype.sendWithGraceGuard
          const intercept = vi
            .spyOn(RemoteConnection.prototype, 'sendWithGraceGuard')
            .mockImplementation(async function (this: RemoteConnection, value, guard) {
              const receipt = (value as { result?: { method: string; status: string } }).result
              if (receipt?.status === 'applied' && drop.delete(receipt.method)) {
                persisted.push((await new ClientStore().load()).profiles[0].pending)
                network.drop()
                return
              }
              return send.call(this, value, guard)
            })
          try {
            const create = { commandId: randomUUID(), agentId, workspace: { kind: 'system' as const } }
            const created = await client.command(connectionId, 'agent.sessions.create', create)
            expect(created).toMatchObject({ commandId: create.commandId, status: 'applied' })
            expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before + 1)
            const sessionId = created.sessionId!
            const current = client.agent(connectionId)
            const { session } = await current.rpc.request('agent.sessions.get', { sessionId })
            const filename = path.join(root, 'attachment.txt')
            await writeFile(filename, 'file contents')
            vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ filePaths: [filename], canceled: false })
            const upload = await current.upload()
            const params = {
              sessionId,
              commandId: randomUUID(),
              text: 'Read attachment',
              expectedIdleRevision: session.idleRevision!,
              attachments: [{ uploadId: upload!.uploadId }]
            }
            const sent = await client.command(connectionId, 'agent.messages.send', params)
            expect(sent).toMatchObject({ commandId: params.commandId, status: 'applied' })
            expect(drop.size).toBe(0)
            expect(persisted).toEqual([
              [{ method: 'agent.sessions.create', params: create }],
              [{ method: 'agent.messages.send', params }]
            ])
            const restored = client.agent(connectionId)
            const latest = await restored.rpc.request('agent.sessions.get', { sessionId })
            const history = await restored.messages({ sessionId, historyRevision: latest.session.historyRevision })
            expect(history.items.filter((m) => m.role === 'user')).toHaveLength(1)
            expect((await new ClientStore().load()).profiles[0].pending).toEqual([])
          } finally {
            intercept.mockRestore()
          }
          return
        }
        const created = await client.command(connectionId, 'agent.sessions.create', {
          commandId: randomUUID(),
          agentId,
          workspace: { kind: 'system' }
        })
        expect(created.status).toBe('applied')
        sessionId = created.sessionId!
        if (mode === 'repeat') {
          const { session } = await rpc.request('agent.sessions.get', { sessionId })
          const first = {
            sessionId,
            text: 'continue',
            commandId: randomUUID(),
            expectedIdleRevision: session.idleRevision!
          }
          const applied = await client.command(connectionId, 'agent.messages.send', first)
          expect(applied.status).toBe('applied')
          await finish(randomUUID(), [{ type: 'text', text: 'done' }])
          await tick()
          const latest = await rpc.request('agent.sessions.get', { sessionId })
          const expectedIdleRevision = latest.session.idleRevision!
          expect(expectedIdleRevision).toBeDefined()
          // The host committed the first turn but the client lost the reply.
          await client['store'].update(([row]) => {
            row.pending = [{ method: 'agent.messages.send', params: first }]
          })
          const second = { ...first, commandId: randomUUID(), expectedIdleRevision }
          const sent = await client.command(connectionId, 'agent.messages.send', second)
          expect(sent).toMatchObject({ commandId: second.commandId, status: 'applied' })
          const after = await rpc.request('agent.sessions.get', { sessionId })
          const history = await agent.messages({ sessionId, historyRevision: after.session.historyRevision })
          expect(history.items.filter((m) => m.role === 'user')).toHaveLength(2)
          await expect(
            client.command(connectionId, 'agent.messages.send', { ...first, expectedIdleRevision })
          ).rejects.toThrow('IDEMPOTENCY_CONFLICT')
          expect(await client.command(connectionId, 'agent.messages.send', first)).toEqual(applied)
          expect((await new ClientStore().load()).profiles[0].pending).toEqual([])
          return
        }
        const views: AgentProjection[] = []
        const win = new EventEmitter()
        vi.mocked(application.get('WindowManager').getWindow).mockReturnValueOnce(win as never)
        const viewId = randomUUID()
        const pushed = vi.mocked(application.get('IpcApiService').send)
        pushed.mockImplementation((_sender, event, value) => {
          if (event === 'remote_desktop.session_updated')
            views.push((value as { projection: AgentProjection }).projection)
        })
        await client.subscribe({ connectionId, sessionId, viewId }, 'laptop')
        const request = vi.spyOn(rpc, 'request')
        if (mode === 'direct') {
          const [subscriptionId, deliver] = [...rpc.events.entries()][0]
          deliver({
            subscriptionId,
            sessionId,
            streamEpoch: randomUUID(),
            events: [{ kind: 'session.updated', seq: '1', payload: { ...views[0].session, title: 'Stale' } }]
          })
          await vi.waitFor(() => expect(views.length).toBeGreaterThan(1))
          expect(views.at(-1)?.session.title).not.toBe('Stale')
          expect(request).toHaveBeenCalledWith('agent.sessions.subscribe', { sessionId })
        }
        const sent = await client.command(connectionId, 'agent.messages.send', {
          sessionId,
          text: 'Read',
          expectedIdleRevision: views[0].session.idleRevision!,
          commandId: randomUUID()
        })
        expect(sent.status).toBe('applied')
        const anchor = randomUUID()
        emit({ type: 'text-start', id: 'text' }, anchor)
        emit({ type: 'text-delta', id: 'text', delta: 'Streaming' }, anchor)
        await vi.waitFor(() => expect(JSON.stringify(views.at(-1)?.parts)).toContain('Streaming'))
        expect(request).toHaveBeenCalledWith(
          'agent.subscriptions.ack',
          expect.objectContaining({ cursor: views.at(-1)?.cursor })
        )
        emit({ type: 'tool-input-available', toolCallId: 'read-call', toolName: 'read', input: { path: 'a' } }, anchor)
        emit({ type: 'tool-approval-request', toolCallId: 'read-call', approvalId: 'read-approval' }, anchor)
        const { interaction } = await rpc.request('agent.interactions.get', {
          sessionId,
          interactionId: 'read-approval'
        })
        expect(
          (
            await client.command(connectionId, 'agent.interactions.respond', {
              sessionId,
              interactionId: interaction.interactionId,
              expectedRevision: interaction.revision,
              expectedExecutionId: interaction.executionId,
              inputDigest: interaction.inputDigest,
              commandId: randomUUID(),
              response: { kind: 'deny' }
            })
          ).status
        ).toBe('applied')
        expect(
          (
            await client.command(connectionId, 'agent.executions.cancel', {
              sessionId,
              expectedExecutionId: interaction.executionId,
              commandId: randomUUID()
            })
          ).status
        ).toBe('applied')
        const filename = path.join(root, 'report.txt')
        const content = Buffer.alloc(1050000, 65)
        await writeFile(filename, content)
        vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ filePaths: [filename], canceled: false })
        const upload = await agent.upload()
        expect(await rpc.request('agent.uploads.get', { uploadId: upload!.uploadId })).toMatchObject({
          state: 'ready',
          sha256: sha256(content)
        })
        network.drop()
        await vi.waitFor(() => expect(rpc.closed).toBe(true))
        const previous = views.length
        await vi.waitFor(async () => expect(await client.list()).toMatchObject([{ status }]), { timeout: 5000 })
        expect(
          (await client.agent(connectionId).rpc.request('agent.sessions.get', { sessionId })).session.sessionId
        ).toBe(sessionId)
        await vi.waitFor(() => expect(views.length).toBeGreaterThan(previous))
        win.emit('closed')
        expect(client.agent(connectionId).rpc.events.size).toBe(0)
        pushed.mockReset()
        const live = client.agent(connectionId).rpc
        client.disconnect(connectionId)
        expect(live.closed).toBe(true)
        expect(await client.list()).toMatchObject([{ status: 'offline' }])
        await client.rename(connectionId, 'Renamed')
        expect(await client.list()).toMatchObject([{ name: 'Renamed' }])
        await client.remove(connectionId)
        expect(await client.list()).toEqual([])
      } finally {
        await intake.drain()
        await client._doStop()
        await network.close()
        paths.mockRestore()
        await rm(root, { recursive: true, force: true })
      }
    },
    20000
  )

  const call = async (method: string, params: unknown): Promise<any> => {
    const response = (await connection.rpc.receive(
      { jsonrpc: '2.0', id: randomUUID(), method, params },
      undefined
    )) as { result?: unknown; error?: unknown }
    if (response.error)
      throw Object.assign(new Error(), response.error, { message: `${method}: ${JSON.stringify(response.error)}` })
    return response.result
  }
  it('returns a durable target rejection with the admission reason and never resends it', async () => {
    const start = vi.mocked(startAgentSessionRun)
    start.mockRejectedValueOnce(
      new AgentSessionDeliveryRoutingError('TARGET_UNAVAILABLE', 'Agent has no model configured')
    )
    const { session } = await call('agent.sessions.get', { sessionId })
    const params = { commandId: randomUUID(), sessionId, text: 'hello', expectedIdleRevision: session.idleRevision }
    const result = await call('agent.messages.send', params)
    expect(result).toMatchObject({
      status: 'rejected',
      error: { reason: 'TARGET_UNAVAILABLE', message: 'Agent has no model configured' }
    })
    const calls = start.mock.calls.length
    expect(await call('agent.messages.send', params)).toEqual(result)
    expect(start.mock.calls.length).toBe(calls)
    expect(await call('agent.commands.get', { commandId: params.commandId })).toEqual(result)
  })
  const emit = (chunk: UIMessageChunk, anchorMessageId: string) => {
    for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? [])
      listener.onChunk(chunk, undefined, anchorMessageId)
  }
  const finish = async (
    anchorMessageId: string,
    parts: CherryMessagePart[],
    status: 'success' | 'paused' = 'success'
  ) => {
    await tick()
    const saved = agentSessionMessageService.saveMessage({
      sessionId,
      message: { id: anchorMessageId, role: 'assistant', status, data: { parts } }
    })
    const persistence = {
      status: 'saved' as const,
      message: {
        messageId: saved.id,
        messageRevision: String(Date.parse(saved.updatedAt)),
        historyRevision: String(Date.parse(agentSessionService.getConversationById(sessionId).updatedAt))
      }
    }
    const listeners = fake.streams.get(`agent-session:${sessionId}`) ?? []
    fake.streams.delete(`agent-session:${sessionId}`)
    for (const listener of listeners) {
      if (status === 'success') void listener.onDone({ status: 'success', isTopicDone: true, persistence })
      else void listener.onPaused({ status: 'paused', isTopicDone: true, persistence })
    }
  }
  const drain = async (projection: AgentProjection): Promise<AgentProjection> => {
    await settleDeltas()
    for (const notification of notifications.splice(0) as Array<{ method: string; params: AgentEventBatch }>) {
      expect(notification.method).toBe('agent.events')
      const applied = applyAgentEvents(projection, notification.params, {}, integrity)
      if (!applied.ok) throw new Error(`Reducer rejected batch: ${applied.reason}`)
      projection = applied.projection
      await call('agent.subscriptions.ack', {
        subscriptionId: notification.params.subscriptionId,
        cursor: applied.cursor
      })
    }
    return projection
  }
  const installCheckpoint = async (subscriptionId: string, descriptor: { checkpointId: string; pageCount: number }) => {
    const pages: AgentCheckpointPage[] = []
    for (let cursor: string | undefined; pages.length < descriptor.pageCount;) {
      const page: AgentCheckpointPage = await call('agent.checkpoints.read', {
        subscriptionId,
        checkpointId: descriptor.checkpointId,
        ...(cursor ? { pageCursor: cursor } : {})
      })
      pages.push(page)
      cursor = page.nextCursor ?? undefined
    }
    const installed = installAgentCheckpoint(descriptor as never, pages, {}, integrity)
    if (!installed.ok) throw new Error(`Checkpoint rejected: ${installed.reason}`)
    return installed
  }

  afterEach(async () => {
    connection.dispose()
    await service._doStop()
    BaseService.resetInstances()
    vi.useRealTimers()
  })

  beforeEach(async () => {
    clearLocalAgentModelCache()
    fake.listLocalAgentModels.mockReset().mockResolvedValue({ models: [] })
    fake.cloud.receipt = { models: { freshness: 'unknown', error: null } }
    fake.cloud.syncEntitledModelsIfStale.mockReset().mockResolvedValue(undefined)
    fake.streams.clear()
    fake.replayBudget = undefined
    fake.onStarted = undefined
    notifications.length = 0
    fake.runtime.respondToolApproval.mockClear()
    service = new RemoteAccessService()
    hub = service['hub']
    await service._doInit()
    await dbh.db.insert(agentTable).values({
      id: 'agent-1',
      type: 'claude-code',
      name: 'Agent',
      instructions: '',
      model: null,
      orderKey: 'a0',
      configuration: { avatar: '🧑🏽‍💻' }
    })
    const workspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.findOrCreateByPathTx(tx, path.join('/tmp', 'remote-agent-test'))
    )
    sessionId = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Chat',
      workspace: { type: 'user', workspaceId: workspace.id }
    }).id
    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Phone',
      platform: 'ios',
      peerIdentity: 'phone',
      capabilities: ['agent']
    })
    connection = new RemoteConnection(
      makeChannel('phone', notifications),
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop', endpoints: [] })
    )
    hello = await call('connection.hello', { protocolVersions: [1] })
    await call('connection.authenticate', { deviceId: device.id })
  })

  it('counts all persisted user turns on the selected path on the first messages page', async () => {
    const firstPage = async (partsMode?: 'paged'): Promise<AgentResult<'agent.messages.list'>> => {
      const { session } = await call('agent.sessions.get', { sessionId })
      return call('agent.messages.list', {
        sessionId,
        historyRevision: session.historyRevision,
        limit: 1,
        ...(partsMode && { partsMode })
      })
    }
    expect(await firstPage()).toEqual({ items: [], nextCursor: null, userTurnCount: 0 })

    const save = (role: 'user' | 'assistant', parentId?: string, stageFollowup?: true) =>
      agentSessionMessageService.saveMessage({
        sessionId,
        parentId,
        stageFollowup,
        message: { role, status: 'success', data: { parts: [{ type: 'text', text: role }] } }
      })
    const prefix = save('user')
    save('assistant')
    save('user')
    save('assistant')
    save('user')
    const answer = save('assistant')
    const sibling = save('user', prefix.id)
    const staged = save('user', answer.id, true)
    expect(agentSessionMessageService.stagedFollowups(sessionId)).toMatchObject([{ messageId: staged.id }])

    const page = await firstPage('paged')
    expect(page).toMatchObject({
      items: [{ messageId: answer.id, role: 'assistant', partsMode: 'paged' }],
      nextCursor: expect.any(String),
      userTurnCount: 3
    })
    const { session } = await call('agent.sessions.get', { sessionId })
    const next = await call('agent.messages.list', {
      sessionId,
      historyRevision: session.historyRevision,
      cursor: page.nextCursor,
      limit: 1
    })
    expect(next.items).toMatchObject([{ role: 'user' }])
    expect(next).not.toHaveProperty('userTurnCount')

    agentSessionMessageService.selectBranch(sessionId, sibling.id)
    expect(await firstPage()).toMatchObject({ items: [{ messageId: sibling.id, role: 'user' }], userTurnCount: 2 })
  })

  it('excludes retained Codex setup rows stored as user from first-page userTurnCount', async () => {
    const setup = agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>Notes</INSTRUCTIONS>' }] }
      }
    })
    const prompt = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Real prompt' }] } }
    })
    application.get('DbService').withWriteTx((tx) => {
      setMessageProvenanceTx(tx, sessionId, setup.id, { source: 'codex', sourceOrder: 1, isSetup: true })
      setMessageProvenanceTx(tx, sessionId, prompt.id, { source: 'codex', sourceOrder: 2 })
    })

    const { session } = await call('agent.sessions.get', { sessionId })
    const page = await call('agent.messages.list', {
      sessionId,
      historyRevision: session.historyRevision,
      limit: 10
    })
    expect(page.items.map((item) => ({ messageId: item.messageId, role: item.role }))).toEqual([
      { messageId: prompt.id, role: 'user' },
      { messageId: setup.id, role: 'system' }
    ])
    expect(page.userTurnCount).toBe(1)
  })

  it.each([0, 2])('reads tasks and results with timeoutMinutes=%i', async (timeoutMinutes) => {
    const prompt = '任务内容'.repeat(2000)
    const task = jobScheduleService.create({
      type: 'agent.task',
      name: 'Daily report',
      trigger: { kind: 'cron', expr: '0 9 * * *' },
      jobInputTemplate: { agentId: 'agent-1', prompt, timeoutMinutes, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, task.id, sessionId))
    const messageId = randomUUID()
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: messageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Scheduled result' }] }
      }
    })
    dbh.db
      .insert(jobTable)
      .values({
        id: 'task-run',
        type: 'agent.task',
        queue: 'agent:agent-1',
        scheduleId: task.id,
        status: 'completed',
        scheduledAt: 1000,
        startedAt: 2000,
        finishedAt: 3000,
        input: { agentId: 'agent-1', secret: 'private input' },
        metadata: { sessionId },
        output: { kind: 'executed', result: 'Report ready' }
      })
      .run()
    dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
    dbh.db.update(agentTaskRunTable).set({ summary: 'Report ready' }).where(eq(agentTaskRunTable.id, 'task-run')).run()
    expect(await call('agent.tasks.list', {})).toMatchObject({ items: [{ taskId: task.id }], nextCursor: null })
    const detail = await call('agent.tasks.get', { taskId: task.id })
    expect(detail.task).toMatchObject({
      name: 'Daily report',
      timeoutMinutes,
      prompt: { ref: { sha256: sha256(Buffer.from(prompt)) } }
    })
    const runs = await call('agent.tasks.runs.list', { taskId: task.id })
    expect(runs).toMatchObject({
      items: [
        {
          runId: 'task-run',
          status: 'completed',
          outcome: 'executed',
          summary: 'Report ready',
          resultLocation: { kind: 'session', sessionId }
        }
      ]
    })
    expect((await call('agent.tasks.runs.get', { taskId: task.id, runId: 'task-run' })).run).toEqual(runs.items[0])
    expect(JSON.stringify(runs)).not.toContain('private')
    const content = await call('agent.tasks.content.read', {
      taskId: task.id,
      contentId: detail.task.prompt.ref.contentId,
      revision: detail.task.prompt.ref.revision,
      offset: '0',
      maxBytes: 24_576
    })
    expect(Buffer.from(content.dataBase64, 'base64').toString('utf8')).toBe(prompt)
    const discovered = await call('agent.sessions.list', {})
    expect(discovered.items.map((session: { sessionId: string }) => session.sessionId)).toContain(sessionId)
    const { session } = await call('agent.sessions.get', { sessionId })
    expect(await call('agent.messages.list', { sessionId, historyRevision: session.historyRevision })).toMatchObject({
      items: [{ messageId }]
    })
    const ordinary = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Unrelated',
      workspace: { type: 'system' }
    })
    // Run history outlives Job cleanup.
    dbh.db.delete(jobTable).where(eq(jobTable.id, 'task-run')).run()
    expect(await call('agent.tasks.runs.list', { taskId: task.id })).toEqual(runs)
    const history = await call('agent.sessions.list', { taskId: task.id, agentId: 'agent-1', limit: 1 })
    expect(history.items.map((item: { sessionId: string }) => item.sessionId)).toEqual([sessionId])
    expect(
      await call('agent.messages.list', {
        sessionId: history.items[0].sessionId,
        historyRevision: history.items[0].historyRevision
      })
    ).toMatchObject({ items: [{ messageId }] })
    expect(await call('agent.sessions.list', { taskId: 'missing' })).toEqual({ items: [], nextCursor: null })
    expect(
      agentSessionService
        .listByCursor({})
        .items.map((item) => item.id)
        .sort()
    ).toEqual([ordinary.id, sessionId].sort())
    await expect(call('agent.tasks.list', { statuses: [] })).rejects.toMatchObject({ code: -32602 })
    await expect(call('agent.tasks.get', { taskId: 'missing' })).rejects.toMatchObject({
      data: { reason: 'NOT_FOUND' }
    })
  })

  it('rechecks authorization for every Task read after expiry or revocation', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + remoteLimits.tokenMs + 1)
    try {
      for (const [method, params] of taskRequests)
        await expect(call(method, params)).rejects.toMatchObject({ data: { reason: 'TOKEN_EXPIRED' } })
    } finally {
      now.mockRestore()
    }
    const auth = connection.requireCapability('agent')
    apiGatewayPairedDeviceService.revokeRemoteCapability(auth.deviceId, 'agent')
    for (const [method, params] of taskRequests)
      await expect(call(method, params)).rejects.toMatchObject({ data: { reason: 'GRANT_REVOKED' } })
  })

  it('continues Task pages and opens saved results through typed encrypted WebSocket RPC after reconnect', async () => {
    const tasks = ['Report', 'Other report'].map((name) =>
      jobScheduleService.create({
        type: 'agent.task',
        name,
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: { agentId: 'agent-1', prompt: name, timeoutMinutes: 2, workspace: { type: 'system' } },
        catchUpPolicy: { kind: 'skip-missed' }
      })
    )
    for (const id of ['run-a', 'run-b'])
      dbh.db
        .insert(jobTable)
        .values({
          id,
          type: 'agent.task',
          scheduleId: tasks[0].id,
          queue: 'agent:agent-1',
          status: 'completed',
          scheduledAt: 1000,
          finishedAt: 2000,
          createdAt: 1000,
          input: { agentId: 'agent-1' },
          metadata: { sessionId },
          output: { kind: 'executed' }
        })
        .run()
    dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
    const messageId = randomUUID()
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: messageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Saved report' }] }
      }
    })
    const [desktop, phone] = await Promise.all([createDeviceIdentity(), createDeviceIdentity()])
    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Typed client',
      platform: 'ios',
      peerIdentity: deviceIdentityId(phone),
      capabilities: ['agent']
    })
    const logger: ChannelOptions['logger'] = {
      forComponent: () =>
        Object.assign(() => {}, { enabled: false, error() {}, trace() {}, newScope: () => logger.forComponent('test') })
    }
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing WebSocket address')
    let taskCursor: string | undefined
    let runCursor: string | undefined
    const taskIds: string[] = []
    const runIds: string[] = []
    try {
      for (let reconnect = 0; reconnect < 2; reconnect++) {
        const accepted = new Promise<WebSocket>((resolve) => server.once('connection', resolve))
        const phoneSocket = new WebSocket(`ws://127.0.0.1:${address.port}`)
        await once(phoneSocket, 'open')
        const desktopSocket = await accepted
        const options = { logger, protocolVersions: [1], signal: AbortSignal.timeout(5000) }
        const [client, channel] = await Promise.all([
          connectSecureChannel(new RemoteSocketStream(phoneSocket, logger.forComponent('client'), 'outbound'), {
            ...options,
            identity: phone,
            remoteIdentity: deviceIdentityId(desktop)
          }),
          acceptSecureChannel(new RemoteSocketStream(desktopSocket, logger.forComponent('server'), 'inbound'), {
            ...options,
            identity: desktop
          })
        ])
        const remote = new RemoteConnection(
          channel,
          new RemotePairing(),
          new RemoteTokens(),
          () => {},
          hub,
          async () => ({ desktopIdentity: deviceIdentityId(desktop), endpoints: [] })
        )
        const exchange = async (method: string, params: unknown) => {
          await client.write({ jsonrpc: '2.0', id: randomUUID(), method, params })
          await channel.write(await remote.rpc.receive(await channel.read(options.signal), undefined))
          const response = jsonRpcResponseSchema.parse(await client.read(options.signal))
          if ('error' in response) throw new Error(JSON.stringify(response.error))
          return response.result
        }
        async function request<M extends AgentMethod>(method: M, params: AgentParams<M>): Promise<AgentResult<M>>
        async function request(
          method: AgentMethod,
          params: AgentParams<AgentMethod>
        ): Promise<AgentResult<AgentMethod>> {
          return agentMethods[method].result.parse(await exchange(method, params))
        }
        try {
          await exchange('connection.hello', { protocolVersions: [1] })
          await exchange('connection.authenticate', { deviceId: device.id })
          const page = await request('agent.tasks.list', { limit: 1, cursor: taskCursor })
          taskIds.push(...page.items.map((item) => item.taskId))
          taskCursor = page.nextCursor ?? undefined
          const detail = await request('agent.tasks.get', { taskId: tasks[0].id })
          expect(detail.task.prompt).toEqual({ text: 'Report' })
          const runs = await request('agent.tasks.runs.list', { taskId: tasks[0].id, limit: 1, cursor: runCursor })
          runIds.push(...runs.items.map((run) => run.runId))
          runCursor = runs.nextCursor ?? undefined
          const { run } = await request('agent.tasks.runs.get', { taskId: tasks[0].id, runId: runs.items[0].runId })
          if (run.resultLocation.kind !== 'session') throw new Error('Expected saved conversation')
          const { session } = await request('agent.sessions.get', { sessionId: run.resultLocation.sessionId })
          const messages = await request('agent.messages.list', {
            sessionId: session.sessionId,
            historyRevision: session.historyRevision
          })
          expect(messages.items.map((message) => message.messageId)).toEqual([messageId])
        } finally {
          remote.dispose()
          client.abort(new Error('Reconnect'))
          channel.abort(new Error('Reconnect'))
          phoneSocket.terminate()
          desktopSocket.terminate()
        }
      }
      expect(new Set(taskIds)).toEqual(new Set(tasks.map((task) => task.id)))
      expect(runIds).toEqual(['run-b', 'run-a'])
      expect(taskCursor).toBeUndefined()
      expect(runCursor).toBeUndefined()
    } finally {
      for (const socket of server.clients) socket.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('sends the managed file directly without a second entry and deduplicates after staging is removed', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'agent-attachment-'))
    const paths = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key, filename) => path.join(root, key, filename ?? ''))
    const intake = new FileIntakeService()
    MockFileIntakeUtils.setImplementation(intake)
    const files = new FileManager()
    Object.assign(application.get('FileManager'), { intakes: files.intakes })
    fake.files.publishIntake.mockImplementation((input) => files.publishIntake(input))
    fake.files.getById.mockImplementation((id) => files.getById(id))
    try {
      await mkdir(application.getPath('feature.files.data'), { recursive: true })
      const workspacePath = path.join(root, 'workspace')
      await mkdir(workspacePath)
      const workspace = dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, workspacePath))
      sessionId = agentSessionService.create({
        agentId: 'agent-1',
        name: 'Files',
        workspace: { type: 'user', workspaceId: workspace.id }
      }).id
      fake.files.createInternalEntry.mockImplementation((params) =>
        createInternal({ fileEntryService } as FileManagerDeps, params)
      )
      fake.files.getPhysicalPath.mockImplementation((id) => {
        const entry = fileEntryService.getById(FileEntryIdSchema.parse(id))
        return application.getPath('feature.files.data', `${entry.id}${entry.ext ? '.' + entry.ext : ''}`)
      })
      fake.files.getUrl.mockImplementation((id) => pathToFileURL(fake.files.getPhysicalPath(id)).href)
      const bytes = Buffer.from('managed attachment')
      const uploadId = randomUUID()
      const presence = new AttachmentPresenceService()
      for (const name of ['present', 'submitting', 'list', 'disconnect'] as const)
        Object.assign(application.get('AttachmentPresenceService'), { [name]: presence[name].bind(presence) })
      const selectionId = randomUUID()
      await call('agent.attachments.present', {
        selectionId,
        sessionId,
        sequence: '1',
        items: [
          {
            attachmentId: uploadId,
            uploadId,
            filename: 'report.txt',
            mediaType: 'text/plain',
            byteLength: bytes.length
          }
        ]
      })
      await call('agent.uploads.prepare', {
        uploadId,
        filename: 'report.txt',
        mediaType: 'text/plain',
        byteLength: bytes.length
      })
      await connection.receiveUpload({
        kind: 'upload',
        requestId: randomUUID(),
        uploadId,
        writerEpoch: '0',
        offset: '0',
        bytes
      })
      await call('agent.uploads.complete', { uploadId, writerEpoch: '0' })
      await expect.poll(async () => (await call('agent.uploads.get', { uploadId })).state).toBe('ready')
      const { session } = await call('agent.sessions.get', { sessionId })
      const params = {
        commandId: randomUUID(),
        sessionId,
        text: '',
        expectedIdleRevision: session.idleRevision,
        attachments: [{ uploadId }],
        selectionId
      }
      const receipt = await call('agent.messages.send', params)
      expect(receipt.status).toBe('applied')
      const { session: current } = await call('agent.sessions.get', { sessionId })
      const history = await call('agent.messages.list', { sessionId, historyRevision: current.historyRevision })
      const message = history.items.find((item: { role: string }) => item.role === 'user')
      expect((await presence.list(sessionId))[0].messageId).toBe(message.messageId)
      const file = (
        await call('agent.parts.list', { sessionId, messageId: message.messageId, messageRevision: message.revision })
      ).items[0]
      expect(file).toMatchObject({ kind: 'file', name: 'report.txt', ref: { sha256: sha256(bytes) } })
      const submitted = vi.mocked(startAgentSessionRun).mock.calls.at(-1)![0].userParts[0]
      expect(submitted.type).toBe('file')
      if (submitted.type !== 'file') throw new Error('Expected file')
      const working = fileURLToPath(submitted.url)
      expect(working).toBe(files.getPhysicalPath(FileEntryIdSchema.parse(readCherryMeta(submitted)?.fileEntryId)))
      expect(readCherryMeta(submitted)?.workingFileEntryId).toBeUndefined()
      expect(fileEntryService.findMany().map((entry) => entry.id)).toEqual([readCherryMeta(submitted)?.fileEntryId])
      expect(await readFile(working)).toEqual(bytes)
      expect(
        fileEntryService.getById(FileEntryIdSchema.parse(readCherryMeta(submitted)?.fileEntryId)).cleanupPolicy
      ).toBe('delete_when_unreferenced')
      const entryId = FileEntryIdSchema.parse(readCherryMeta(submitted)?.fileEntryId)
      expect(
        fileRefService
          .findByEntryId(entryId)
          .map((ref) => ref.sourceType)
          .sort()
      ).toEqual(['agent_session_message'])
      const read = await call('agent.content.read', {
        sessionId,
        contentId: file.ref.contentId,
        revision: file.ref.revision,
        offset: '0',
        maxBytes: 24576
      })
      expect(Buffer.from(read.dataBase64, 'base64')).toEqual(bytes)
      await writeFile(working, 'agent edited the managed file')
      expect(await readFile(files.getPhysicalPath(entryId), 'utf8')).toBe('agent edited the managed file')
      await call('agent.uploads.cancel', { uploadId })
      expect(fileRefService.countByEntryIds([entryId]).get(entryId)).toBe(1)
      const before = vi.mocked(startAgentSessionRun).mock.calls.length
      expect(await call('agent.messages.send', params)).toEqual(receipt)
      expect(vi.mocked(startAgentSessionRun).mock.calls.length).toBe(before)
    } finally {
      await intake.drain()
      paths.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('clears abandoned presented attachments when a remote connection disconnects without sending', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'agent-attachment-disconnect-'))
    const paths = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key, filename) => path.join(root, key, filename ?? ''))
    const intake = new FileIntakeService()
    MockFileIntakeUtils.setImplementation(intake)
    const files = new FileManager()
    Object.assign(application.get('FileManager'), { intakes: files.intakes })
    fake.files.publishIntake.mockImplementation((input) => files.publishIntake(input))
    fake.files.getById.mockImplementation((id) => files.getById(id))
    const presence = new AttachmentPresenceService()
    MockApplicationUtils.setService('AttachmentPresenceService', presence)
    let remote: RemoteConnection | undefined
    try {
      await mkdir(application.getPath('feature.files.data'), { recursive: true })
      const { device, authorization } = apiGatewayPairedDeviceService.approveRemote({
        name: 'Disconnect Phone',
        platform: 'ios',
        peerIdentity: 'disconnect-phone',
        capabilities: ['agent']
      })
      remote = new RemoteConnection(
        makeChannel('disconnect-phone', []),
        new RemotePairing(),
        new RemoteTokens(),
        () => {},
        hub,
        async () => ({ desktopIdentity: 'desktop', endpoints: [] })
      )
      const request = async (method: string, params: unknown): Promise<any> => {
        const response = (await remote!.rpc.receive(
          { jsonrpc: '2.0', id: randomUUID(), method, params },
          undefined
        )) as {
          result?: unknown
          error?: unknown
        }
        if (response.error)
          throw Object.assign(new Error(), response.error, { message: `${method}: ${JSON.stringify(response.error)}` })
        return response.result
      }
      await request('connection.hello', { protocolVersions: [1] })
      await request('connection.authenticate', { deviceId: device.id })
      const bytes = Buffer.from('abandoned attachment')
      const uploadId = randomUUID()
      await request('agent.uploads.prepare', {
        uploadId,
        filename: 'abandoned.txt',
        mediaType: 'text/plain',
        byteLength: bytes.length
      })
      await remote.receiveUpload({
        kind: 'upload',
        requestId: randomUUID(),
        uploadId,
        writerEpoch: '0',
        offset: '0',
        bytes
      })
      await request('agent.uploads.complete', { uploadId, writerEpoch: '0' })
      await expect.poll(async () => (await request('agent.uploads.get', { uploadId })).state).toBe('ready')
      await request('agent.attachments.present', {
        selectionId: randomUUID(),
        sessionId,
        sequence: '1',
        items: [
          {
            attachmentId: uploadId,
            uploadId,
            filename: 'abandoned.txt',
            mediaType: 'text/plain',
            byteLength: bytes.length
          }
        ]
      })
      expect(await presence.list(sessionId)).toMatchObject([
        { sessionId, items: [{ uploadId, upload: { state: 'ready' } }] }
      ])

      remote.dispose()
      expect(await presence.list(sessionId)).toEqual([])
      const scope = hub.uploads.scope({
        deviceId: device.id,
        grantId: authorization.grants[0].grantId,
        peerIdentity: 'disconnect-phone'
      })
      expect((await intake.get(scope, uploadId)).state).toBe('ready')
    } finally {
      remote?.dispose()
      MockApplicationUtils.resetServices()
      await intake.drain()
      paths.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([false, true])('sends again after a post-turn rename (manual=%s)', async (manual) => {
    const prepared = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(prepared.subscriptionId, prepared.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: prepared.subscriptionId,
      appliedCursor: projection.cursor
    })
    expect(
      await call('agent.messages.send', {
        commandId: randomUUID(),
        sessionId,
        text: 'hello',
        expectedIdleRevision: projection.session.idleRevision
      })
    ).toMatchObject({ status: 'applied' })
    const anchor = randomUUID()
    emit({ type: 'text-start', id: 'text' }, anchor)
    emit({ type: 'text-delta', id: 'text', delta: 'Hello!' }, anchor)
    await finish(anchor, [{ type: 'text', text: 'Hello!' }])
    projection = await drain(projection)
    const previous = projection.session
    expect(previous.activeExecutionId).toBeUndefined()

    await tick()
    const renamed = agentSessionService.update(sessionId, {
      name: 'Friendly greetings',
      ...(manual ? {} : { isNameManuallyEdited: false })
    })
    expect(renamed.isNameManuallyEdited).toBe(manual)
    expect(hub.journal(sessionId).eventsAfter(Number(projection.cursor.seq), Infinity)).toContainEqual({
      kind: 'session.updated',
      seq: expect.any(String),
      payload: expect.objectContaining({
        title: 'Friendly greetings',
        idleRevision: String(Date.parse(renamed.updatedAt))
      })
    })
    projection = await drain(projection)
    expect(projection.session.title).toBe('Friendly greetings')
    expect(projection.session.idleRevision).not.toBe(previous.idleRevision)
    expect(projection.session.historyRevision).toBe(previous.historyRevision)
    expect(
      await call('agent.messages.send', {
        commandId: randomUUID(),
        sessionId,
        text: 'stale request',
        expectedIdleRevision: previous.idleRevision
      })
    ).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(
      await call('agent.messages.send', {
        commandId: randomUUID(),
        sessionId,
        text: 'second message',
        expectedIdleRevision: projection.session.idleRevision
      })
    ).toMatchObject({ status: 'applied' })
  })

  it('does not allocate journals for metadata changes to unwatched sessions', () => {
    agentSessionService.update(sessionId, { name: 'Renamed before subscribing' })
    expect(hub.journal(sessionId).cursor.seq).toBe('0')
  })

  it.each(['description', 'workspace', 'order', 'batch order'])(
    'publishes the current idle revision after a %s update',
    async (change) => {
      if (change.includes('order')) {
        agentSessionService.create({
          agentId: 'agent-1',
          name: 'Other session',
          workspace: { type: 'user', workspaceId: agentSessionService.getById(sessionId).workspaceId }
        })
      }
      const journal = hub.journal(sessionId)
      const previous = journal.projection.session.idleRevision
      await tick()
      if (change === 'description') agentSessionService.update(sessionId, { description: 'New description' })
      else if (change === 'workspace') agentSessionService.setWorkspace(sessionId, { type: 'system' })
      else if (change === 'order') agentSessionService.reorder(sessionId, { position: 'first' })
      else agentSessionService.reorderBatch([{ id: sessionId, anchor: { position: 'first' } }])
      const { session } = await call('agent.sessions.get', { sessionId })
      expect(session.idleRevision).not.toBe(previous)
      expect(journal.projection.session).toMatchObject({
        idleRevision: session.idleRevision,
        workspaceId: session.workspaceId,
        workspaceKind: session.workspaceKind
      })
    }
  )

  it('does not publish a metadata update when its transaction rolls back', () => {
    const journal = hub.journal(sessionId)
    expect(() => agentSessionService.update(sessionId, { agentId: 'missing-agent' })).toThrow()
    expect(journal.cursor.seq).toBe('0')
  })

  it('removes the session update listener when remote access stops', async () => {
    await service._doStop()
    const journal = hub.journal(sessionId)
    agentSessionService.update(sessionId, { name: 'Renamed after shutdown' })
    expect(journal.cursor.seq).toBe('0')
  })

  it('keeps metadata updates replayable while a client is disconnected', async () => {
    const journal = hub.journal(sessionId)
    const cursor = journal.cursor
    agentSessionService.update(sessionId, { name: 'Renamed while disconnected' })
    const prepared = await call('agent.sessions.subscribe', { sessionId, cursor })
    expect(prepared.mode).toBe('replay')
    expect(journal.eventsAfter(Number(cursor.seq), Infinity)).toContainEqual({
      kind: 'session.updated',
      seq: expect.any(String),
      payload: expect.objectContaining({ title: 'Renamed while disconnected' })
    })
  })

  it.each([false, true])(
    'preserves a provider rejection through events and durable history (partial=%s)',
    async (partial) => {
      const { session } = await call('agent.sessions.get', { sessionId })
      const prepared = await call('agent.sessions.subscribe', { sessionId })
      let projection = (await installCheckpoint(prepared.subscriptionId, prepared.checkpoint)).projection
      await call('agent.subscriptions.activate', {
        subscriptionId: prepared.subscriptionId,
        appliedCursor: projection.cursor
      })
      const commandId = randomUUID()
      const receipt = await call('agent.messages.send', {
        commandId,
        sessionId,
        text: 'hello',
        expectedIdleRevision: session.idleRevision
      })
      const anchor = randomUUID()
      if (partial) {
        emit({ type: 'text-start', id: 'text' }, anchor)
        emit({ type: 'text-delta', id: 'text', delta: 'Partial answer' }, anchor)
      }
      const result: StreamErrorResult = {
        status: 'error',
        isTopicDone: true,
        anchorMessageId: anchor,
        error: {
          name: 'Error',
          stack: 'private stack',
          message:
            '403: {"type":"server_error","message":"An active OpenCode Go subscription is required to use Go models."}'
        },
        ...(partial
          ? { finalMessage: { id: anchor, role: 'assistant', parts: [{ type: 'text', text: 'Partial answer' }] } }
          : {})
      }
      const persistence = new PersistenceListener({
        topicId: `agent-session:${sessionId}`,
        backend: new AgentSessionMessageBackend({ sessionId, assistantMessageId: anchor }),
        onPersistFailed: () => {
          throw new Error('Unexpected persistence failure')
        }
      })
      await tick()
      await persistence.onError(result)
      for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? []) await listener.onError(result)
      fake.streams.delete(`agent-session:${sessionId}`)
      projection = await drain(projection)
      expect(projection.executions[receipt.executionId]).toMatchObject({
        status: 'failed',
        messageId: anchor,
        durable: true,
        failure: { failure: { reasonCode: 'permission', source: { layer: 'provider' }, context: { statusCode: 403 } } }
      })
      expect(projection.messages[anchor]).toBeUndefined()
      const history = await call('agent.messages.list', {
        sessionId,
        historyRevision: projection.session.historyRevision
      })
      const message = history.items.find((item: { messageId: string }) => item.messageId === anchor)
      expect(message).toMatchObject({ status: 'error', failure: projection.executions[receipt.executionId].failure })
      expect(message.failure.message).toContain('OpenCode Go subscription')
      const summaries = await call('agent.messages.list', {
        sessionId,
        historyRevision: projection.session.historyRevision,
        partsMode: 'paged'
      })
      const summary = summaries.items.find((item: { messageId: string }) => item.messageId === anchor)
      expect(summary).toMatchObject({ status: 'error', failure: message.failure, partsMode: 'paged' })
      expect(summary).not.toHaveProperty('partIds')
      const stored = agentSessionMessageService.getSessionMessage(sessionId, anchor)
      expect(stored.data.parts?.filter((part) => part.type === 'text')).toHaveLength(partial ? 1 : 0)
      expect(await call('agent.commands.get', { commandId })).toMatchObject({ status: 'applied' })
      expect(await call('connection.ping', { nonce: 'still-connected' })).toMatchObject({ nonce: 'still-connected' })
      await call('agent.subscriptions.close', { subscriptionId: prepared.subscriptionId })
      const checkpoint = await call('agent.sessions.subscribe', { sessionId })
      const restored = await installCheckpoint(checkpoint.subscriptionId, checkpoint.checkpoint)
      expect(restored.projection.executions[receipt.executionId]).toEqual(projection.executions[receipt.executionId])
      const restarted = new RemoteAgentHub().journal(sessionId).capture()
      const baseline = installAgentCheckpoint(restarted.descriptor, restarted.pages, {}, integrity)
      expect(baseline.ok).toBe(true)
      if (!baseline.ok) throw new Error(baseline.reason)
      expect(Object.keys(baseline.projection.executions)).toHaveLength(0)
      const reopened = await call('agent.messages.list', {
        sessionId,
        historyRevision: baseline.projection.session.historyRevision
      })
      expect(reopened.items.find((item: { messageId: string }) => item.messageId === anchor)).toMatchObject({
        status: 'error',
        failure: message.failure
      })
    }
  )

  it('does not replace a fast failed execution with running when send admission returns', async () => {
    const anchor = randomUUID()
    fake.onStarted = async (listeners) => {
      const result: StreamErrorResult = {
        status: 'error',
        anchorMessageId: anchor,
        isTopicDone: true,
        error: { name: 'Error', message: '403 forbidden', stack: null }
      }
      const persistence = new PersistenceListener({
        topicId: `agent-session:${sessionId}`,
        backend: new AgentSessionMessageBackend({ sessionId, assistantMessageId: anchor }),
        onPersistFailed: () => {}
      })
      await persistence.onError(result)
      for (const listener of listeners) await listener.onError(result)
      fake.streams.delete(`agent-session:${sessionId}`)
    }
    const { session } = await call('agent.sessions.get', { sessionId })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'hello',
      expectedIdleRevision: session.idleRevision
    })
    const checkpoint = await call('agent.sessions.subscribe', { sessionId })
    const restored = await installCheckpoint(checkpoint.subscriptionId, checkpoint.checkpoint)
    expect(restored.projection.executions[receipt.executionId]).toMatchObject({
      status: 'failed',
      durable: true,
      messageId: anchor
    })
    expect(restored.projection.session.activeExecutionId).toBeUndefined()
    expect(restored.projection.messages[anchor]).toBeUndefined()
  })

  it('does not claim durable history or remove the live answer when persistence fails', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    const prepared = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(prepared.subscriptionId, prepared.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: prepared.subscriptionId,
      appliedCursor: projection.cursor
    })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'hello',
      expectedIdleRevision: session.idleRevision
    })
    const anchor = randomUUID()
    emit({ type: 'text-start', id: 'text' }, anchor)
    emit({ type: 'text-delta', id: 'text', delta: 'Unsaved answer' }, anchor)
    projection = await drain(projection)
    const revision = projection.session.historyRevision
    const failure = {
      message: 'Disk full',
      retryable: false,
      failure: { version: 1 as const, reasonCode: 'internal' as const, source: { layer: 'host' as const } }
    }
    for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? [])
      await listener.onDone({
        status: 'success',
        anchorMessageId: anchor,
        isTopicDone: true,
        modelId: 'provider::unsaved-model',
        runtimeTiming: { startedAt: 100, completedAt: 400, spans: [] },
        persistence: { status: 'failed', failure }
      })
    fake.streams.delete(`agent-session:${sessionId}`)
    projection = await drain(projection)
    expect(projection.session.historyRevision).toBe(revision)
    expect(projection.executions[receipt.executionId]).toMatchObject({
      status: 'completed',
      durable: false,
      persistenceFailure: failure
    })
    expect(projection.executions[receipt.executionId].history).toBeUndefined()
    expect(projection.messages[anchor]).toMatchObject({ status: 'success', usage: { durationMs: 300 } })
    await call('agent.subscriptions.close', { subscriptionId: prepared.subscriptionId })
    const preparedAgain = await call('agent.sessions.subscribe', { sessionId })
    const restored = await installCheckpoint(preparedAgain.subscriptionId, preparedAgain.checkpoint)
    expect(restored.projection.messages[anchor].usage).toMatchObject({ durationMs: 300 })
    expect(restored.projection.messages[anchor].model).toEqual({
      modelId: 'unsaved-model',
      providerId: 'provider',
      name: 'unsaved-model'
    })
    expect(projection.parts[`${anchor}:text:text`]).toMatchObject({ content: { text: 'Unsaved answer' } })
  })

  it('loads persisted usage through history and includes it in the terminal message event', async () => {
    seedModel('provider', 'model', 'Current name')
    const { session } = await call('agent.sessions.get', { sessionId })
    const prepared = await call('agent.sessions.subscribe', { sessionId })
    const initial = (await installCheckpoint(prepared.subscriptionId, prepared.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: prepared.subscriptionId,
      appliedCursor: initial.cursor
    })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'hello',
      expectedIdleRevision: session.idleRevision
    })
    const anchor = randomUUID()
    emit({ type: 'text-start', id: 'text' }, anchor)
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: anchor,
        role: 'assistant',
        status: 'pending',
        data: { parts: [] },
        modelId: 'provider::model',
        messageSnapshot: {
          id: 'agent-1',
          name: 'Agent',
          model: { id: 'model', provider: 'provider', name: 'Historical model' }
        }
      }
    })
    aiUsageRecordService.recordInvocation({
      requestId: randomUUID(),
      context: createAiUsageCaptureContext({
        providerId: 'provider',
        modelId: 'model',
        messageRef: { kind: 'agent-session', id: anchor }
      }),
      modality: 'language',
      usage: { inputTokens: 40, outputTokens: 0, totalTokens: 40, cacheReadTokens: 12 },
      completedAt: Date.now()
    })
    await finish(anchor, [{ type: 'text', text: 'done', state: 'done' }])
    await tick()
    const events = (notifications as Array<{ params: AgentEventBatch }>).flatMap((n) => n.params.events)
    expect(
      events.find((event) => event.kind === 'message.updated' && event.payload.message.status === 'success')
    ).toMatchObject({ payload: { message: { usage: { totalTokens: 40, outputTokens: 0, cacheReadTokens: 12 } } } })
    expect(
      events.find((event) => event.kind === 'message.updated' && event.payload.message.status === 'success')
    ).toMatchObject({
      payload: { message: { model: { modelId: 'model', providerId: 'provider', name: 'Historical model' } } }
    })
    const projection = await drain(initial)
    const history = await call('agent.messages.list', {
      sessionId,
      historyRevision: projection.session.historyRevision
    })
    expect(history.items.find((message: { messageId: string }) => message.messageId === anchor).usage).toMatchObject({
      totalTokens: 40,
      outputTokens: 0,
      cacheReadTokens: 12
    })
    const summaries = await call('agent.messages.list', {
      sessionId,
      historyRevision: projection.session.historyRevision,
      partsMode: 'paged'
    })
    expect(summaries.items.find((message: { messageId: string }) => message.messageId === anchor)).toMatchObject({
      partsMode: 'paged',
      status: 'success',
      usage: { totalTokens: 40, outputTokens: 0, cacheReadTokens: 12 },
      model: { modelId: 'model', providerId: 'provider', name: 'Historical model' }
    })
  })

  it('keeps message model identity independent from the current agent model', async () => {
    seedModel('provider', 'current', 'Current model')
    const snapshot = {
      id: 'agent-1',
      name: 'Agent',
      model: { id: 'old', provider: 'provider', name: 'Original display name' }
    }
    expect(toMessageModel({ messageSnapshot: snapshot })).toEqual({
      modelId: 'old',
      providerId: 'provider',
      name: 'Original display name'
    })
    expect(toMessageModel({ modelId: 'provider::actual', messageSnapshot: snapshot })).toEqual({
      modelId: 'actual',
      providerId: 'provider',
      name: 'actual'
    })
    expect(toMessageModel({ modelId: 'invalid' })).toBeUndefined()
    const message = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'assistant', data: { parts: [] }, messageSnapshot: snapshot }
    })
    dbh.db.update(agentTable).set({ model: 'provider::current' }).where(eq(agentTable.id, 'agent-1')).run()
    const { session } = await call('agent.sessions.get', { sessionId })
    const history = await call('agent.messages.list', { sessionId, historyRevision: session.historyRevision })
    expect(history.items.find((item: { messageId: string }) => item.messageId === message.id).model).toEqual({
      modelId: 'old',
      providerId: 'provider',
      name: 'Original display name'
    })
  })

  it('persists the selected provider model on the new session and rejects a model disabled after browsing', async () => {
    seedModel('model-picker-test', 'chat', 'Picker test chat')
    dbh.db
      .update(userProviderTable)
      .set({ isEnabled: true })
      .where(eq(userProviderTable.providerId, 'model-picker-test'))
      .run()
    const model = { providerId: 'model-picker-test', modelId: 'chat' }
    const uniqueId = 'model-picker-test::chat'
    const catalog = await call('agent.models.list', { agentId: 'agent-1', search: 'picker test' })
    expect(catalog.items).toEqual([
      {
        ...model,
        name: 'Picker test chat',
        providerName: 'Desktop provider',
        source: 'cherry',
        iconModelId: 'chat',
        providerIconHint: 'model-picker-test'
      }
    ])
    const syncCallsBeforeCreate = fake.cloud.syncEntitledModelsIfStale.mock.calls.length
    const create = { agentId: 'agent-1', workspace: { kind: 'system' as const }, commandId: randomUUID(), model }
    const receipt = await call('agent.sessions.create', create)
    expect(fake.cloud.syncEntitledModelsIfStale).toHaveBeenCalledTimes(syncCallsBeforeCreate)
    expect(agentSessionService.getById(receipt.sessionId).model).toBe(uniqueId)
    expect(agentSessionService.getById(sessionId).model).toBeNull()
    dbh.db.update(userModelTable).set({ isEnabled: false }).where(eq(userModelTable.id, uniqueId)).run()
    expect(await call('agent.sessions.create', create)).toEqual(receipt)
    expect(await call('agent.sessions.create', { ...create, commandId: randomUUID() })).toMatchObject({
      status: 'rejected',
      error: { reason: 'MODEL_UNAVAILABLE' }
    })
  })

  it('refreshes Cherry Cloud eligibility on new session creation, rejects stale or failed refreshes, and preserves replays', async () => {
    const model = { providerId: CHERRY_CLOUD_PROVIDER_ID, modelId: 'cloud-chat' }
    const uniqueId = `${CHERRY_CLOUD_PROVIDER_ID}::cloud-chat`
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: CHERRY_CLOUD_PROVIDER_ID, name: 'Cherry Cloud', isEnabled: true, orderKey: 'a0' })
      .onConflictDoUpdate({ target: userProviderTable.providerId, set: { isEnabled: true } })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: uniqueId,
        providerId: CHERRY_CLOUD_PROVIDER_ID,
        modelId: 'cloud-chat',
        name: 'Cloud Chat',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()

    const entitled = { availableModelIds: { agent: [uniqueId], general: [] }, quotaExhaustedModelIds: [] }
    const revoked = { availableModelIds: { agent: [], general: [] }, quotaExhaustedModelIds: [] }
    fake.cloud.receipt = { models: { freshness: 'fresh', observedRevision: 1, value: entitled } }

    const createFresh = { agentId: 'agent-1', workspace: { kind: 'system' as const }, commandId: randomUUID(), model }
    const applied = await call('agent.sessions.create', createFresh)
    expect(fake.cloud.syncEntitledModelsIfStale).toHaveBeenCalledTimes(1)
    expect(applied.status).toBe('applied')
    expect(agentSessionService.getById(applied.sessionId).model).toBe(uniqueId)

    // Replay with the same commandId must preserve the recorded receipt even after entitlement ends.
    fake.cloud.receipt = { models: { freshness: 'fresh', observedRevision: 2, value: revoked } }
    expect(await call('agent.sessions.create', createFresh)).toEqual(applied)
    expect(fake.cloud.syncEntitledModelsIfStale).toHaveBeenCalledTimes(1)

    const sessionCountBeforeReject = dbh.db.select().from(agentSessionTable).all().length

    // New command when cached receipt is stale and refresh drops entitlement must reject with MODEL_UNAVAILABLE.
    fake.cloud.receipt = { models: { freshness: 'fresh', observedRevision: 1, value: entitled } }
    fake.cloud.syncEntitledModelsIfStale.mockImplementationOnce(async () => {
      fake.cloud.receipt = { models: { freshness: 'fresh', observedRevision: 3, value: revoked } }
    })
    expect(await call('agent.sessions.create', { ...createFresh, commandId: randomUUID() })).toMatchObject({
      status: 'rejected',
      error: { reason: 'MODEL_UNAVAILABLE' }
    })
    expect(fake.cloud.syncEntitledModelsIfStale).toHaveBeenCalledTimes(2)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(sessionCountBeforeReject)

    // Refresh failure must also reject instead of trusting a stale Cloud snapshot.
    fake.cloud.receipt = { models: { freshness: 'stale', observedRevision: 1, error: 'offline', value: entitled } }
    fake.cloud.syncEntitledModelsIfStale.mockRejectedValueOnce(new Error('offline'))
    expect(await call('agent.sessions.create', { ...createFresh, commandId: randomUUID() })).toMatchObject({
      status: 'rejected',
      error: { reason: 'MODEL_UNAVAILABLE' }
    })
    expect(fake.cloud.syncEntitledModelsIfStale).toHaveBeenCalledTimes(3)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(sessionCountBeforeReject)
  })

  it('keeps models with overlong display names discoverable and creatable with surrogate-safe wire labels', async () => {
    const providerId = 'long-name-provider'
    const modelId = 'long-name-model'
    dbh.db
      .insert(userProviderTable)
      .values({ providerId, name: 'P'.repeat(4097), isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        name: `${'A'.repeat(2047)}😀`,
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()

    const catalog = await call('agent.models.list', { agentId: 'agent-1', search: modelId })
    expect(catalog.items).toEqual([
      {
        providerId,
        modelId,
        name: 'A'.repeat(2047),
        providerName: 'P'.repeat(4096),
        source: 'cherry',
        iconModelId: modelId,
        providerIconHint: providerId
      }
    ])

    const receipt = await call('agent.sessions.create', {
      agentId: 'agent-1',
      workspace: { kind: 'system' as const },
      commandId: randomUUID(),
      model: { providerId, modelId }
    })
    expect(receipt.status).toBe('applied')
    expect(agentSessionService.getById(receipt.sessionId).model).toBe(`${providerId}::${modelId}`)
  })

  it('lists the current agent model display name and represents no configured model explicitly', async () => {
    expect((await call('agent.agents.list', {})).items[0].model).toBeNull()
    seedModel('remote-model-provider', 'model', 'Configured model')
    dbh.db.update(agentTable).set({ model: 'remote-model-provider::model' }).where(eq(agentTable.id, 'agent-1')).run()
    expect((await call('agent.agents.list', {})).items[0].model).toEqual({
      modelId: 'model',
      providerId: 'remote-model-provider',
      name: 'Configured model',
      source: 'cherry',
      iconModelId: 'model',
      providerIconHint: 'remote-model-provider'
    })
  })

  it('creates a system workspace exactly once and returns its actual identity', async () => {
    const catalog = await call('agent.workspaces.list', { agentId: 'agent-1' })
    expect(catalog.systemWorkspace).toBe(true)
    const params = { commandId: randomUUID(), agentId: 'agent-1', workspace: { kind: 'system' } }
    const receipt = await call('agent.sessions.create', params)
    expect(receipt.status).toBe('applied')
    expect(await call('agent.sessions.create', params)).toEqual(receipt)
    const { session } = await call('agent.sessions.get', { sessionId: receipt.sessionId })
    expect(session.workspaceKind).toBe('system')
    expect(agentSessionService.getConversationById(receipt.sessionId).workspace).toMatchObject({
      id: session.workspaceId,
      type: 'system'
    })
    expect(catalog.items.some((item: { workspaceId: string }) => item.workspaceId === session.workspaceId)).toBe(false)
    await expect(
      call('agent.sessions.create', { ...params, workspace: { kind: 'registered', id: 'different' } })
    ).rejects.toMatchObject({ data: { reason: 'IDEMPOTENCY_CONFLICT' } })
  })

  it('rejects negative content offsets before dispatch and in direct helper calls', async () => {
    await expect(
      call('agent.content.read', { sessionId, contentId: 'content', revision: '0', offset: '-1', maxBytes: 1 })
    ).rejects.toMatchObject({ code: -32602 })
    expect(() => sliceContent(new Uint8Array([1, 2, 3]), '-1', 1)).toThrow()
  })

  it.each(['-1', 'NaN', 'Infinity', '1e309', '1.5'])(
    'rejects invalid interaction cursor %s at the RPC boundary',
    async (cursor) => {
      await expect(call('agent.interactions.list', { sessionId, cursor })).rejects.toMatchObject({
        data: { reason: 'NOT_FOUND' }
      })
    }
  )

  it('finds approval history beyond the newest fifty messages and pages every interaction once', async () => {
    const expected: string[] = []
    for (let i = 0; i < 61; i++) {
      expected.push(`approval-${i}`)
      agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          role: 'assistant',
          data: {
            parts: [
              {
                type: 'tool-read',
                toolCallId: `call-${i}`,
                state: 'approval-responded',
                input: { path: `${i}.txt` },
                approval: { id: `approval-${i}`, approved: true }
              }
            ]
          }
        }
      })
    }
    for (let i = 0; i < 55; i++)
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'later' }] } }
      })
    const found: string[] = []
    let cursor: string | undefined
    do {
      const page = await call('agent.interactions.list', { sessionId, limit: 17, ...(cursor ? { cursor } : {}) })
      found.push(...page.items.map((item: { interactionId: string }) => item.interactionId))
      cursor = page.nextCursor ?? undefined
      expect(found.length).toBeLessThanOrEqual(61)
    } while (cursor)
    expect(found.sort()).toEqual(expected.sort())
    expect(
      (await call('agent.interactions.get', { sessionId, interactionId: 'approval-0' })).interaction.input
    ).toEqual({ text: '{"path":"0.txt"}' })
  })

  it('filters workspaces before both pinned and unpinned session pagination', async () => {
    const other = application
      .get('DbService')
      .withWriteTx((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, '/tmp/remote-agent-other'))
    const wanted: string[] = []
    for (let i = 0; i < 4; i++) {
      const id = agentSessionService.create({
        agentId: 'agent-1',
        name: `Other ${i}`,
        workspace: { type: 'user', workspaceId: other.id }
      }).id
      wanted.push(id)
    }
    dbh.db
      .insert(pinTable)
      .values([
        { entityType: 'session', entityId: sessionId, orderKey: 'a0' },
        { entityType: 'session', entityId: wanted[0], orderKey: 'a1' }
      ])
      .run()
    const first = await call('agent.sessions.list', { workspaceId: other.id, limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.items[0].sessionId).toBe(wanted[0])
    const second = await call('agent.sessions.list', { workspaceId: other.id, limit: 2, cursor: first.nextCursor })
    expect([...first.items, ...second.items].map((item: { sessionId: string }) => item.sessionId).sort()).toEqual(
      wanted.sort()
    )
    expect(second.nextCursor).toBeNull()
  })

  it('rolls back a created session when its receipt cannot commit', async () => {
    const before = agentSessionService.listByCursor({}).items.map((session) => session.id)
    const settle = vi.spyOn(remoteCommandService, 'settle').mockImplementationOnce(() => {
      throw new Error('Disk failure')
    })
    try {
      const receipt = await call('agent.sessions.create', {
        commandId: randomUUID(),
        agentId: 'agent-1',
        workspace: { kind: 'system' }
      })
      expect(receipt.status).toBe('interrupted')
      expect(agentSessionService.listByCursor({}).items.map((session) => session.id)).toEqual(before)
    } finally {
      settle.mockRestore()
    }
  })

  it.each(['lock', 'preparation'])(
    'rejects an idle revision changed during %s without reserving messages',
    async (phase) => {
      seedModel('revision-provider', 'model', 'Model')
      const { startAgentSessionRun: realStart } = await vi.importActual<{
        startAgentSessionRun: typeof startAgentSessionRun
      }>('@main/ai/streamManager')
      vi.mocked(startAgentSessionRun).mockImplementationOnce(realStart)
      const { session } = await call('agent.sessions.get', { sessionId })
      const params = {
        commandId: randomUUID(),
        sessionId,
        text: 'stale send',
        expectedIdleRevision: session.idleRevision
      }
      let release!: () => void
      let entered!: () => void
      const waiting = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      if (phase === 'lock')
        fake.manager.withDispatchLock.mockImplementationOnce(async (_topic, run) => {
          entered()
          await gate
          return run()
        })
      const capturedParentId = agentSessionMessageService.captureHead(sessionId)
      const validate = vi.spyOn(agentChatContextProvider, 'validateDispatch').mockImplementation(async () => {
        if (phase === 'preparation') {
          entered()
          await gate
        }
        return {
          sessionId,
          topicId: `agent-session:${sessionId}`,
          agentId: 'agent-1',
          parentMessageId: capturedParentId,
          agentUpdatedAt: new Date().toISOString(),
          agentType: 'claude-code',
          agentName: 'Agent',
          agentDefaultModel: null,
          uniqueModelId: 'revision-provider::model',
          reasoningEffort: 'default',
          serviceTier: 'standard',
          headless: false,
          messageSnapshot: {
            id: 'agent-1',
            name: 'Agent',
            model: { id: 'model', name: 'Model', provider: 'revision-provider' }
          },
          userMessageId: randomUUID(),
          userMessageParts: [{ type: 'text', text: params.text }],
          shouldAutoNameInitialTurn: false
        }
      })
      let activated = false
      const activate = vi.spyOn(agentChatContextProvider, 'activateDispatch').mockImplementation(() => {
        activated = true
        throw new Error('Stale send reached runtime activation')
      })
      try {
        const sending = call('agent.messages.send', params)
        await waiting
        await tick()
        agentSessionMessageService.saveMessage({
          sessionId,
          message: {
            id: randomUUID(),
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'intervening local turn' }] }
          }
        })
        const history = agentSessionMessageService.listSessionMessages(sessionId).items
        release()
        const receipt = await sending
        expect(receipt).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
        expect(receipt.executionId).toBeUndefined()
        expect(activated).toBe(false)
        expect(agentSessionMessageService.listSessionMessages(sessionId).items).toEqual(history)
        expect(await call('agent.messages.send', params)).toEqual(receipt)
        expect(await call('agent.commands.get', { commandId: params.commandId })).toEqual(receipt)
      } finally {
        release()
        validate.mockRestore()
        activate.mockRestore()
      }
    }
  )

  it('preserves committed message identities when activation is interrupted and never retries the send', async () => {
    fake.onStarted = async () => {
      throw new Error('Activation interrupted')
    }
    const { session } = await call('agent.sessions.get', { sessionId })
    const params = { commandId: randomUUID(), sessionId, text: 'once', expectedIdleRevision: session.idleRevision }
    const receipt = await call('agent.messages.send', params)
    expect(receipt).toMatchObject({
      status: 'interrupted',
      executionId: expect.any(String),
      result: { executionId: expect.any(String), messageId: expect.any(String), userMessageId: expect.any(String) }
    })
    expect(agentSessionMessageService.getSessionMessage(sessionId, receipt.result.userMessageId).data.parts).toEqual([
      { type: 'text', text: 'once' }
    ])
    expect(await call('agent.messages.send', params)).toEqual(receipt)
    expect(agentSessionMessageService.listSessionMessages(sessionId).items).toHaveLength(1)
  })

  it.each([false, true])(
    'commits receipt reservation and messages together before activation (abort=%s)',
    async (abort) => {
      seedModel('reservation-provider', 'model', 'Model')
      const device = apiGatewayPairedDeviceService.approveRemote({
        name: 'Test',
        platform: 'ios',
        peerIdentity: 'reservation',
        capabilities: ['agent']
      })
      const key = {
        deviceId: device.device.id,
        grantId: device.authorization.grants[0].grantId,
        commandId: randomUUID()
      }
      remoteCommandService.admit(key, { method: 'agent.messages.send', identityDigest: 'digest', sessionId })
      const provider = new AgentChatContextProvider()
      const userMessageId = randomUUID()
      vi.spyOn(provider, 'validateDispatch').mockResolvedValue({
        sessionId,
        topicId: `agent-session:${sessionId}`,
        agentId: 'agent-1',
        parentMessageId: agentSessionMessageService.captureHead(sessionId),
        agentUpdatedAt: new Date().toISOString(),
        agentType: 'claude-code',
        agentName: 'Agent',
        agentDefaultModel: null,
        uniqueModelId: 'reservation-provider::model',
        reasoningEffort: 'default',
        serviceTier: 'standard',
        headless: false,
        messageSnapshot: {
          id: 'agent-1',
          name: 'Agent',
          model: { id: 'model', name: 'Model', provider: 'reservation-provider' }
        },
        userMessageId,
        userMessageParts: [{ type: 'text', text: 'reserved' }],
        shouldAutoNameInitialTurn: false
      })
      let activated = false
      vi.spyOn(provider, 'activateDispatch').mockImplementation(() => {
        activated = true
        const receipt = remoteCommandService.get(key)!
        expect(receipt).toMatchObject({ status: 'accepted', executionId: 'execution', result: { userMessageId } })
        const reservation = receipt.result as { messageId: string }
        expect(agentSessionMessageService.getSessionMessage(sessionId, reservation.messageId).status).toBe('pending')
        throw new Error('Stopped before external execution')
      })
      const subscriber: StreamListener = {
        id: 'test',
        onChunk() {},
        onDone() {},
        onPaused() {},
        onError() {},
        isAlive: () => true
      }
      await expect(
        provider.prepareAgentSessionDispatch(
          subscriber,
          {
            topicId: `agent-session:${sessionId}`,
            trigger: 'submit-message',
            userMessageParts: [{ type: 'text', text: 'reserved' }]
          },
          {},
          { hasLiveStream: false, requireIdle: true, expectedAgentId: 'agent-1' },
          (tx, messages) => {
            remoteCommandService.reserveExecutionTx(tx, key, {
              executionId: 'execution',
              messageId: messages.assistantMessageId,
              userMessageId: messages.userMessageId
            })
            if (abort) throw new Error('Abort reservation transaction')
          }
        )
      ).rejects.toThrow(abort ? 'Abort reservation transaction' : 'Stopped before external execution')
      expect(activated).toBe(!abort)
      expect(agentSessionMessageService.listSessionMessages(sessionId).items).toHaveLength(abort ? 0 : 2)
      if (abort) expect(remoteCommandService.get(key)?.executionId).toBeUndefined()
      remoteCommandService.interruptPending()
      expect(remoteCommandService.get(key)?.status).toBe('interrupted')
      if (!abort)
        expect(remoteCommandService.get(key)).toMatchObject({ executionId: 'execution', result: { userMessageId } })
    }
  )

  it('retains terminal live interaction input when history has no approval metadata', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'read',
      expectedIdleRevision: session.idleRevision
    })
    const messageId = randomUUID()
    emit({ type: 'start' }, messageId)
    emit(
      { type: 'tool-input-available', toolCallId: 'input-call', toolName: 'read', input: { path: 'preserved.txt' } },
      messageId
    )
    emit({ type: 'tool-approval-request', approvalId: 'input-approval', toolCallId: 'input-call' }, messageId)
    emit({ type: 'tool-output-available', toolCallId: 'input-call', output: 'ok' }, messageId)
    await finish(messageId, [{ type: 'text', text: 'done' }])
    const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'input-approval' })
    expect(interaction).toMatchObject({ status: 'approved', input: { text: '{"path":"preserved.txt"}' } })
  })

  it('preserves canonical external tool summary when a live approval becomes approved, denied, or expired', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'run commands',
      expectedIdleRevision: session.idleRevision
    })
    const journal = hub.journal(sessionId)
    const messageId = randomUUID()
    const canonicalMeta = (title: string) => ({
      cherry: {
        transport: 'acp',
        canonicalTool: {
          kind: 'shell',
          rawName: 'run_command',
          title,
          command: 'pwd'
        }
      }
    })

    emit({ type: 'start' }, messageId)

    emit(
      {
        type: 'tool-input-available',
        toolCallId: 'call-approve',
        toolName: 'run_command',
        input: { command: 'pwd' },
        providerMetadata: canonicalMeta('Run pwd')
      },
      messageId
    )
    emit({ type: 'tool-approval-request', approvalId: 'approval-approved', toolCallId: 'call-approve' }, messageId)
    expect(journal.projection.interactions['approval-approved']).toMatchObject({
      status: 'pending',
      summary: 'ACP: Run pwd'
    })
    emit({ type: 'tool-output-available', toolCallId: 'call-approve', output: 'ok' }, messageId)
    expect(journal.projection.interactions['approval-approved']).toMatchObject({
      status: 'approved',
      summary: 'ACP: Run pwd'
    })

    emit(
      {
        type: 'tool-input-available',
        toolCallId: 'call-deny',
        toolName: 'run_command',
        input: { command: 'rm a' },
        providerMetadata: canonicalMeta('Delete file')
      },
      messageId
    )
    emit({ type: 'tool-approval-request', approvalId: 'approval-denied', toolCallId: 'call-deny' }, messageId)
    emit({ type: 'tool-output-denied', toolCallId: 'call-deny' }, messageId)
    expect(journal.projection.interactions['approval-denied']).toMatchObject({
      status: 'denied',
      summary: 'ACP: Delete file'
    })

    emit(
      {
        type: 'tool-input-available',
        toolCallId: 'call-expire',
        toolName: 'run_command',
        input: { command: 'deploy' },
        providerMetadata: canonicalMeta('Deploy app')
      },
      messageId
    )
    emit({ type: 'tool-approval-request', approvalId: 'approval-expired', toolCallId: 'call-expire' }, messageId)
    await finish(messageId, [{ type: 'text', text: 'done' }])

    expect(journal.projection.interactions['approval-expired']).toMatchObject({
      status: 'expired',
      summary: 'ACP: Deploy app'
    })
    expect(
      (await call('agent.interactions.get', { sessionId, interactionId: 'approval-approved' })).interaction
    ).toMatchObject({
      status: 'approved',
      summary: 'ACP: Run pwd'
    })
    expect(
      (await call('agent.interactions.get', { sessionId, interactionId: 'approval-denied' })).interaction
    ).toMatchObject({
      status: 'denied',
      summary: 'ACP: Delete file'
    })
    expect(
      (await call('agent.interactions.get', { sessionId, interactionId: 'approval-expired' })).interaction
    ).toMatchObject({
      status: 'expired',
      summary: 'ACP: Deploy app'
    })
  })

  it('requires complete answers for the current question and replays its receipt without dispatching twice', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      expectedIdleRevision: session.idleRevision,
      text: 'ask'
    })
    const anchor = randomUUID()
    const input = {
      questions: [
        { question: '目录？', header: '目录', options: [{ label: 'src' }, { label: 'docs' }], multiSelect: false }
      ],
      metadata: { keep: 'x'.repeat(5000) }
    }
    emit({ type: 'tool-input-available', toolCallId: 'question-call', toolName: 'AskUserQuestion', input }, anchor)
    emit({ type: 'tool-approval-request', toolCallId: 'question-call', approvalId: 'question' }, anchor)
    const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'question' })
    expect(interaction.kind).toBe('question')
    expect(interaction.input).toHaveProperty('ref')
    const first = await call('agent.sessions.subscribe', { sessionId })
    const restored = await installCheckpoint(first.subscriptionId, first.checkpoint)
    expect(restored.projection.interactions.question.kind).toBe('question')
    const target = {
      sessionId,
      interactionId: 'question',
      expectedRevision: interaction.revision,
      expectedExecutionId: interaction.executionId,
      inputDigest: interaction.inputDigest
    }
    for (const response of [
      { decision: 'approve' },
      { response: { kind: 'answer', answers: { other: 'src' } } },
      { response: { kind: 'answer', answers: { '目录？': ' ' } } }
    ]) {
      expect(
        await call('agent.interactions.respond', { ...target, commandId: randomUUID(), ...response })
      ).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    }
    const params = { ...target, commandId: randomUUID(), response: { kind: 'answer', answers: { '目录？': 'src 🌍' } } }
    expect(
      await call('agent.interactions.respond', { ...params, commandId: randomUUID(), expectedRevision: '0' })
    ).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(fake.runtime.respondToolApproval).not.toHaveBeenCalled()
    const receipt = await call('agent.interactions.respond', params)
    expect(receipt.status).toBe('applied')
    expect(fake.runtime.respondToolApproval).toHaveBeenCalledWith(
      'question',
      { approved: true, updatedInput: { ...input, answers: params.response.answers } },
      anchor
    )
    expect(await call('agent.interactions.respond', params)).toEqual(receipt)
    expect(fake.runtime.respondToolApproval).toHaveBeenCalledTimes(1)
    await expect(
      call('agent.interactions.respond', { ...params, response: { kind: 'answer', answers: { '目录？': 'docs' } } })
    ).rejects.toMatchObject({ data: { reason: 'IDEMPOTENCY_CONFLICT' } })
  })

  it('reports a refused configuration approval as denied even when the remote user sent Allow', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      expectedIdleRevision: session.idleRevision,
      text: 'Change the Agent description'
    })
    const anchor = randomUUID()
    const input = { agentId: session.agentId, description: 'New description' }
    toolApprovalRegistry.register({
      approvalId: 'edit-approval',
      sessionId,
      toolCallId: 'edit-call',
      toolName: 'mcp__assistant__update_agent',
      originalInput: input,
      resolve: () => {}
    })
    emit(
      {
        type: 'tool-input-available',
        toolCallId: 'edit-call',
        toolName: 'mcp__assistant__update_agent',
        input
      },
      anchor
    )
    emit({ type: 'tool-approval-request', toolCallId: 'edit-call', approvalId: 'edit-approval' }, anchor)
    try {
      const listed = (await call('agent.interactions.list', { sessionId })).items.find(
        (item) => item.interactionId === 'edit-approval'
      )!
      const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'edit-approval' })
      expect(interaction).toMatchObject({
        configPreview: { ok: true, summary: expect.arrayContaining([expect.stringContaining('New description')]) }
      })
      expect(listed.hasForm).toBe(true)
      expect(listed.form).toBeUndefined()
      expect(listed).not.toHaveProperty('configPreview')
      expect(listed.inputDigest).toBe(interaction.inputDigest)
      expect(hub.journal(sessionId).projection.interactions['edit-approval'].inputDigest).toBe(interaction.inputDigest)
      const params = {
        sessionId,
        interactionId: interaction.interactionId,
        expectedRevision: interaction.revision,
        expectedExecutionId: interaction.executionId,
        decision: 'approve'
      }
      expect(
        await call('agent.interactions.respond', {
          ...params,
          commandId: randomUUID(),
          inputDigest: inputDigest(input)
        })
      ).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
      expect(fake.runtime.respondToolApproval).not.toHaveBeenCalled()
      fake.runtime.respondToolApproval.mockReturnValueOnce({ ok: true, approved: false })
      const receipt = await call('agent.interactions.respond', {
        ...params,
        commandId: randomUUID(),
        inputDigest: interaction.inputDigest
      })

      expect(receipt).toMatchObject({ status: 'applied', result: { decision: 'deny' } })
      expect(
        (await call('agent.interactions.get', { sessionId, interactionId: 'edit-approval' })).interaction.status
      ).toBe('denied')
    } finally {
      toolApprovalRegistry.abort(sessionId)
    }
  })

  it('forwards a denial reason without treating it as updated tool input', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      expectedIdleRevision: session.idleRevision,
      text: 'read'
    })
    const anchor = randomUUID()
    emit({ type: 'tool-input-available', toolCallId: 'read-call', toolName: 'read', input: { path: 'a' } }, anchor)
    emit({ type: 'tool-approval-request', toolCallId: 'read-call', approvalId: 'read-approval' }, anchor)
    const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'read-approval' })
    const receipt = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: interaction.interactionId,
      expectedRevision: interaction.revision,
      expectedExecutionId: interaction.executionId,
      inputDigest: interaction.inputDigest,
      response: { kind: 'deny', reason: '请勿读取' }
    })
    expect(receipt.status).toBe('applied')
    expect(fake.runtime.respondToolApproval).toHaveBeenCalledWith(
      'read-approval',
      { approved: false, reason: '请勿读取', reasonSource: 'user' },
      anchor,
      `agent-session:${sessionId}`
    )
  })

  it('advertises forms and submits a runtime-owned permission action with idempotent recovery', async () => {
    expect(hello.agentInteractionFormsVersion).toBe(1)
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      expectedIdleRevision: session.idleRevision,
      text: 'list files'
    })
    const anchor = randomUUID()
    const input = {
      command: 'ls',
      localPermissionOptions: [
        { optionId: 'session-only', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' },
        { optionId: 'never-mind', decision: 'cancel', label: 'cancel', name: 'Cancel' }
      ]
    }
    emit({ type: 'tool-input-available', toolCallId: 'cmd', toolName: 'Codex: Command', input }, anchor)
    emit({ type: 'tool-approval-request', toolCallId: 'cmd', approvalId: 'permissions' }, anchor)
    const listed = (await call('agent.interactions.list', { sessionId })).items.find(
      (item) => item.interactionId === 'permissions'
    )!
    const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'permissions' })
    expect(listed).toMatchObject({
      interactionId: 'permissions',
      toolName: 'Codex: Command',
      hasForm: true,
      summary: 'Codex: Command',
      inputDigest: interaction.inputDigest
    })
    expect(listed.form).toBeUndefined()
    expect(interaction).toMatchObject({
      toolName: 'Codex: Command',
      hasForm: true,
      summary: 'Codex: Command',
      form: { actions: [{ id: 'session-only' }, { id: 'never-mind' }], blocks: [{ kind: 'code', text: 'ls' }] }
    })
    const subscription = await call('agent.sessions.subscribe', { sessionId })
    const checkpoint = await installCheckpoint(subscription.subscriptionId, subscription.checkpoint)
    expect(checkpoint.projection.interactions.permissions).toMatchObject({
      toolName: 'Codex: Command',
      hasForm: true,
      inputDigest: interaction.inputDigest
    })
    const target = {
      sessionId,
      interactionId: 'permissions',
      expectedRevision: interaction.revision,
      expectedExecutionId: interaction.executionId,
      inputDigest: interaction.inputDigest
    }
    const invalid = await call('agent.interactions.respond', {
      ...target,
      commandId: randomUUID(),
      response: { kind: 'submit', actionId: 'allow' }
    })
    expect(invalid).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(fake.runtime.respondToolApproval).not.toHaveBeenCalled()
    const params = { ...target, commandId: randomUUID(), response: { kind: 'submit', actionId: 'session-only' } }
    const result = await call('agent.interactions.respond', params)
    expect(result).toMatchObject({ status: 'applied', result: { decision: 'approve' } })
    expect(await call('agent.interactions.respond', params)).toEqual(result)
    expect(fake.runtime.respondToolApproval).toHaveBeenCalledExactlyOnceWith(
      'permissions',
      { approved: true, updatedInput: { localPermissionOption: 'session-only' } },
      anchor,
      `agent-session:${sessionId}`
    )
  })

  it('delivers a native reply when a legacy client submits a flat answer', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      expectedIdleRevision: session.idleRevision,
      text: 'ask'
    })
    const anchor = randomUUID()
    const input = {
      responseMode: 'native-request',
      questions: [{ id: 'folder', question: 'Which folder?', options: [{ label: 'src' }] }]
    }
    emit({ type: 'tool-input-available', toolCallId: 'native', toolName: 'AskUserQuestion', input }, anchor)
    emit({ type: 'tool-approval-request', toolCallId: 'native', approvalId: 'native-question' }, anchor)
    const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: 'native-question' })
    const answers = { 'Which folder?': 'src' }
    const receipt = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: interaction.interactionId,
      expectedRevision: interaction.revision,
      expectedExecutionId: interaction.executionId,
      inputDigest: interaction.inputDigest,
      response: { kind: 'answer', answers }
    })
    expect(receipt.status).toBe('applied')
    expect(fake.runtime.respondToolApproval).toHaveBeenCalledExactlyOnceWith(
      'native-question',
      { approved: true, updatedInput: { ...input, answers, action: 'submit', selections: [{ selected: ['src'] }] } },
      anchor
    )
  })

  it.each(['live', 'persisted'])(
    'reads and submits an oversized %s form through content references',
    async (source) => {
      const input = { command: 'echo ' + '世界🌍'.repeat(3200) }
      const anchor = randomUUID()
      const approval = { id: 'large-form' }
      if (source === 'live') {
        const { session } = await call('agent.sessions.get', { sessionId })
        await call('agent.messages.send', {
          commandId: randomUUID(),
          sessionId,
          expectedIdleRevision: session.idleRevision,
          text: 'preview'
        })
        emit({ type: 'tool-input-available', toolCallId: 'large', toolName: 'Bash', input }, anchor)
        emit({ type: 'tool-approval-request', toolCallId: 'large', approvalId: approval.id }, anchor)
      } else {
        agentSessionMessageService.saveMessage({
          sessionId,
          message: {
            id: anchor,
            role: 'assistant',
            status: 'success',
            data: {
              parts: [{ type: 'tool-Bash', toolCallId: 'large', state: 'approval-requested', input, approval }]
            }
          }
        })
      }
      const { interaction } = await call('agent.interactions.get', { sessionId, interactionId: approval.id })
      const { ref } = interaction.form
      expect(ref).toMatchObject({ mediaType: 'application/json', revision: interaction.revision })
      const chunks: Buffer[] = []
      for (let offset = '0'; ;) {
        const chunk = await call('agent.content.read', {
          sessionId,
          contentId: ref.contentId,
          revision: ref.revision,
          offset,
          maxBytes: 24_576
        })
        expect(chunk.sha256).toBe(ref.sha256)
        chunks.push(Buffer.from(chunk.dataBase64, 'base64'))
        if (chunk.eof) break
        offset = chunk.nextOffset
      }
      const bytes = Buffer.concat(chunks)
      expect(chunks.length).toBeGreaterThan(1)
      expect(String(bytes.length)).toBe(ref.byteLength)
      expect(sha256(bytes)).toBe(ref.sha256)
      expect(interactionFormSchema.parse(JSON.parse(bytes.toString('utf8'))).blocks).toEqual([
        { kind: 'code', language: 'sh', text: input.command }
      ])
      const receipt = await call('agent.interactions.respond', {
        commandId: randomUUID(),
        sessionId,
        interactionId: approval.id,
        expectedRevision: interaction.revision,
        expectedExecutionId: interaction.executionId,
        inputDigest: interaction.inputDigest,
        response: { kind: 'submit', actionId: 'deny', values: { reason: 'Too much output' } }
      })
      expect(receipt.status).toBe('applied')
      expect(fake.runtime.respondToolApproval).toHaveBeenCalledExactlyOnceWith(
        approval.id,
        { approved: false, reason: 'Too much output', reasonSource: 'user' },
        anchor,
        `agent-session:${sessionId}`
      )
    }
  )

  it('refuses agent methods to a device paired without the agent capability', async () => {
    const avatar = await localAgentAvatars.resolveRemoteAgentAvatar({ type: 'local' })
    expect(avatar).toBeDefined()
    const digest = avatar!.lightDigest
    expect(await call('agent.avatars.read', { digest })).toMatchObject({ digest })

    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Config only',
      platform: 'ios',
      peerIdentity: 'config-phone',
      capabilities: ['configuration']
    })
    const other = new RemoteConnection(
      makeChannel('config-phone', []),
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop', endpoints: [] })
    )
    await other.rpc.receive(
      { jsonrpc: '2.0', id: 1, method: 'connection.hello', params: { protocolVersions: [1] } },
      undefined
    )
    expect(
      await other.rpc.receive(
        { jsonrpc: '2.0', id: 2, method: 'connection.authenticate', params: { deviceId: device.id } },
        undefined
      )
    ).toMatchObject({ result: { deviceId: device.id } })
    expect(
      await other.rpc.receive({ jsonrpc: '2.0', id: 3, method: 'agent.sessions.list', params: {} }, undefined)
    ).toMatchObject({ error: { data: { reason: 'FORBIDDEN' } } })
    expect(
      await other.rpc.receive({ jsonrpc: '2.0', id: 4, method: 'agent.avatars.read', params: { digest } }, undefined)
    ).toMatchObject({ error: { data: { reason: 'FORBIDDEN' } } })
    for (const [method, params] of taskRequests)
      expect(await other.rpc.receive({ jsonrpc: '2.0', id: randomUUID(), method, params }, undefined)).toMatchObject({
        error: { data: { reason: 'FORBIDDEN' } }
      })
    other.dispose()
  })

  it.each([
    [20, 20],
    [20_000, 20],
    [20, 20_000]
  ])(
    'appends through the desktop journal without reading %i old messages or %i sibling IDs',
    async (history, siblings) => {
      const journal = hub.journal(sessionId)
      await journal.startRun('hi', 'agent-1', () => {})
      const sink = [...(fake.streams.get(`agent-session:${sessionId}`) ?? [])].find(
        (listener) => listener.content
      )?.content
      if (!sink) throw new Error('Missing live feed')
      const answer = randomUUID()
      sink.snapshot({ id: answer, role: 'assistant', parts: [] }, 'messages')
      sink.part({ type: 'part-open', messageId: answer, partId: 'tail', pos: 1, kind: 'text' })
      const state = journal.projection
      const row = Object.values(state.messages).find((message) => message.role === 'assistant')!
      const active = row.partIds[0]
      for (let i = 0; i < history; i++) {
        const id = `prior-${i}`
        state.messages[id] = { ...row, messageId: id, partIds: [] }
        state.parts[id] = { ...state.parts[active], partId: id }
      }
      const visited = () => {
        throw new Error('Unrelated projection data was visited')
      }
      const guard = {
        ownKeys: visited,
        get<T extends object>(target: T, key: PropertyKey, receiver: unknown) {
          if (typeof key === 'string' && key.startsWith('prior-')) visited()
          return Reflect.get(target, key, receiver)
        }
      }
      state.messages = new Proxy<typeof state.messages>(state.messages, guard)
      state.parts = new Proxy<typeof state.parts>(state.parts, guard)
      row.partIds = new Proxy([...Array.from({ length: siblings }, (_, i) => `sibling-${i}`), active], { get: visited })
      sink.part({ type: 'part-append', partId: 'tail', text: '世界' })
      await settleDeltas()
      expect(journal.projection.parts[active]).toMatchObject({ content: { text: '世界' } })
    }
  )

  it('replays a targeted insertion, suffix and tool output with stable remote identities', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const epoch = journal.epoch
    const answer = randomUUID()
    const call = { type: 'dynamic-tool', toolCallId: 'tool', toolName: 'Read', input: {} } as const
    for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? []) {
      const sink = listener.content
      if (!sink) continue
      sink.snapshot(
        {
          id: answer,
          role: 'assistant',
          partIds: ['tool', 'tail'],
          parts: [
            { ...call, state: 'input-available' },
            { type: 'text', text: 'Tail', state: 'done' }
          ]
        },
        'messages'
      )
      sink.part({ type: 'part-open', messageId: answer, partId: 'answer', pos: 3, kind: 'text' })
      sink.part({ type: 'part-append', partId: 'answer', text: '界'.repeat(4200) })
      sink.part({ type: 'part-finish', partId: 'answer' })
      sink.part({
        type: 'part-put',
        archiveMessageId: answer,
        partId: 'tool',
        part: { ...call, state: 'output-available', output: 'result' }
      })
    }
    const parts = journal.projection.messages[answer].partIds.map((id) => journal.projection.parts[id])
    expect(parts).toMatchObject([
      { kind: 'tool-input' },
      { kind: 'tool-output', content: { text: '"result"' } },
      { kind: 'text', content: { text: 'Tail' } },
      { kind: 'text', content: { text: '界'.repeat(4200) }, state: 'completed' }
    ])
    expect(journal.epoch).toBe(epoch)
  })

  it('keeps streaming replacements across the content-reference threshold in the same journal epoch', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const epoch = journal.epoch
    const answerId = randomUUID()
    for (const length of [4096, 4097, 5000]) {
      const text = '界'.repeat(length)
      for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? [])
        listener.content?.snapshot(
          { id: answerId, role: 'assistant', parts: [{ type: 'text', text, state: 'streaming' }] },
          'messages'
        )
      expect(journal.epoch).toBe(epoch)
      const part = journal.projection.parts[journal.projection.messages[answerId].partIds[0]]
      expect(part).toMatchObject({ state: 'streaming', content: { text } })
      const checkpoint = journal.capture()
      const installed = installAgentCheckpoint(
        checkpoint.descriptor,
        checkpoint.pages,
        Object.fromEntries(checkpoint.content),
        integrity
      )
      if (!installed.ok) throw new Error(installed.reason)
      expect(installed.projection.parts[part.partId]).toMatchObject({ content: { text } })
    }
    await finish(answerId, [{ type: 'text', text: 'Final', state: 'done' }])
    expect(journal.epoch).toBe(epoch)
    expect(Object.values(journal.projection.executions)).toEqual([
      expect.objectContaining({ status: 'completed', durable: true })
    ])
  })

  // An offline client must resolve every retained streaming reference even after the answer commits.
  it('keeps terminal replay content until the replay window is evicted', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const checkpoint = journal.capture()
    const baseline = installAgentCheckpoint(checkpoint.descriptor, checkpoint.pages, {}, integrity)
    if (!baseline.ok) throw new Error(baseline.reason)
    const answerId = randomUUID()
    const text = '界'.repeat(5000)
    for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? []) {
      listener.content?.snapshot(
        { id: answerId, role: 'assistant', parts: [{ type: 'text', text, state: 'streaming' }] },
        'messages'
      )
    }
    await finish(answerId, [{ type: 'text', text: 'Final', state: 'done' }])
    const events = journal.eventsAfter(Number(baseline.cursor.seq), Infinity)
    const content: Record<string, Uint8Array> = {}
    for (const event of events) {
      if (event.kind !== 'part.created' && event.kind !== 'part.replaced') continue
      const part = event.payload.part
      if (part.kind === 'file' || !('ref' in part.content)) continue
      const ref = part.content.ref
      const read = await call('agent.content.read', {
        sessionId,
        contentId: ref.contentId,
        revision: ref.revision,
        offset: '0',
        maxBytes: 24_576
      })
      expect(Buffer.from(read.dataBase64, 'base64').toString()).toBe(text)
      content[`${ref.contentId}:${ref.revision}`] = Buffer.from(read.dataBase64, 'base64')
    }
    expect(Object.keys(content)).toHaveLength(1)
    const applied = applyAgentEvents(
      baseline.projection,
      { subscriptionId: 'replay', sessionId, streamEpoch: journal.epoch, events },
      content,
      integrity
    )
    if (!applied.ok) throw new Error(applied.reason)
    expect(applied.projection.messages[answerId]).toBeUndefined()
    expect(Object.values(applied.projection.executions)).toEqual([
      expect.objectContaining({ status: 'completed', durable: true })
    ])
    journal.trimReplay(0)
    expect(journal.firstRetainedSeq).toBe(Number(journal.cursor.seq) + 1)
    expect(journal.pins.size).toBe(0)
    expect(journal.replayBytes).toBe(0)
  })

  it('projects inline data-URL ACP image files as readable file parts live and persisted while skipping hidden retracted parts', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const answerId = randomUUID()
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const imagePart = {
      type: 'file' as const,
      mediaType: 'image/png',
      url: `data:image/png;base64,${pngBytes.toString('base64')}`
    }
    const hiddenFile = {
      type: 'file' as const,
      mediaType: 'application/octet-stream',
      url: '',
      providerMetadata: { cherry: { hidden: true } }
    } as unknown as CherryMessagePart
    const hiddenText = {
      type: 'text' as const,
      text: '',
      state: 'done' as const,
      providerMetadata: { cherry: { hidden: true } }
    } as unknown as CherryMessagePart

    for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? []) {
      listener.content?.snapshot(
        { id: answerId, role: 'assistant', parts: [imagePart, hiddenFile, hiddenText] },
        'messages'
      )
    }

    const liveParts = Object.values(journal.projection.parts)
    expect(liveParts).toHaveLength(1)
    const liveFile = liveParts[0]
    if (liveFile.kind !== 'file') throw new Error(`Expected live kind file, got ${liveFile.kind}`)
    expect(liveFile.name).toBe('image.png')
    expect(liveFile.ref).toMatchObject({
      mediaType: 'image/png',
      byteLength: String(pngBytes.byteLength),
      sha256: sha256(pngBytes)
    })

    const liveRead = await call('agent.content.read', {
      sessionId,
      contentId: liveFile.ref.contentId,
      revision: liveFile.ref.revision,
      offset: '0',
      maxBytes: 24_576
    })
    expect(Buffer.from(liveRead.dataBase64, 'base64')).toEqual(pngBytes)

    await finish(answerId, [imagePart, hiddenFile, hiddenText])
    const { session: current } = await call('agent.sessions.get', { sessionId })
    const history = await call('agent.messages.list', { sessionId, historyRevision: current.historyRevision })
    const saved = history.items.find((item: { messageId: string }) => item.messageId === answerId)
    expect(saved).toBeDefined()
    const listed = await call('agent.parts.list', {
      sessionId,
      messageId: saved.messageId,
      messageRevision: saved.revision
    })
    expect(listed.items).toHaveLength(1)
    const persistedFile = listed.items[0]
    expect(persistedFile).toMatchObject({
      kind: 'file',
      name: 'image.png',
      ref: {
        mediaType: 'image/png',
        byteLength: String(pngBytes.byteLength),
        sha256: sha256(pngBytes)
      }
    })
    const persistedRead = await call('agent.content.read', {
      sessionId,
      contentId: persistedFile.ref.contentId,
      revision: persistedFile.ref.revision,
      offset: '0',
      maxBytes: 24_576
    })
    expect(Buffer.from(persistedRead.dataBase64, 'base64')).toEqual(pngBytes)
  })

  it('projects persisted entry-only managed file parts without a URL while skipping hidden retired slots', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-entry-only-'))
    const prevGetPhysicalPath = fake.files.getPhysicalPath.getMockImplementation()
    try {
      const entryId = randomUUID()
      const filePath = path.join(dir, 'notes.md')
      const bytes = Buffer.from('# Persisted managed attachment\n')
      await writeFile(filePath, bytes)
      fake.files.getPhysicalPath.mockImplementation((id) => (id === entryId ? filePath : ''))

      const msgId = randomUUID()
      agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          id: msgId,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'file',
                mediaType: 'text/markdown',
                filename: 'notes.md',
                url: '',
                providerMetadata: { cherry: { fileEntryId: entryId } }
              },
              {
                type: 'file',
                mediaType: 'application/octet-stream',
                url: '',
                providerMetadata: { cherry: { hidden: true } }
              }
            ] as CherryMessagePart[]
          }
        }
      })

      const { session: current } = await call('agent.sessions.get', { sessionId })
      const history = await call('agent.messages.list', { sessionId, historyRevision: current.historyRevision })
      const saved = history.items.find((item: { messageId: string }) => item.messageId === msgId)
      expect(saved).toBeDefined()
      const listed = await call('agent.parts.list', {
        sessionId,
        messageId: msgId,
        messageRevision: saved.revision
      })
      expect(listed.items).toHaveLength(1)
      const projectedFile = listed.items[0]
      expect(projectedFile).toMatchObject({
        kind: 'file',
        name: 'notes.md',
        ref: {
          mediaType: 'text/markdown',
          byteLength: String(bytes.byteLength),
          sha256: sha256(bytes)
        }
      })
      const read = await call('agent.content.read', {
        sessionId,
        contentId: projectedFile.ref.contentId,
        revision: projectedFile.ref.revision,
        offset: '0',
        maxBytes: 24_576
      })
      expect(Buffer.from(read.dataBase64, 'base64')).toEqual(bytes)
    } finally {
      fake.files.getPhysicalPath.mockImplementation(prevGetPhysicalPath ?? (() => ''))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('emits part.removed and clears slot mapping when live ACP part-put retires an image slot before turn completion', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const answerId = randomUUID()
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const textPart = { type: 'text' as const, text: 'Keep me', state: 'done' as const }
    const imagePart = {
      type: 'file' as const,
      mediaType: 'image/png',
      url: `data:image/png;base64,${pngBytes.toString('base64')}`
    }
    const hiddenRetiredSlot = {
      type: 'file' as const,
      mediaType: 'application/octet-stream',
      url: '',
      providerMetadata: { cherry: { hidden: true } }
    } as unknown as Extract<CherryMessagePart, { type: 'file' }>

    const listeners = fake.streams.get(`agent-session:${sessionId}`) ?? []
    for (const listener of listeners) {
      listener.content?.snapshot(
        { id: answerId, role: 'assistant', partIds: ['slot-text', 'slot-img'], parts: [textPart, imagePart] },
        'messages'
      )
    }

    const checkpoint = journal.capture()
    const baseline = installAgentCheckpoint(checkpoint.descriptor, checkpoint.pages, {}, integrity)
    if (!baseline.ok) throw new Error(baseline.reason)
    expect(baseline.projection.messages[answerId].partIds).toHaveLength(2)

    for (const listener of listeners) {
      listener.content?.part({
        type: 'part-put',
        archiveMessageId: answerId,
        partId: 'slot-img',
        part: hiddenRetiredSlot
      })
    }

    const events = journal.eventsAfter(Number(baseline.cursor.seq), Infinity)
    expect(events.some((event) => event.kind === 'part.removed')).toBe(true)

    const batch: AgentEventBatch = { subscriptionId: 'test', sessionId, streamEpoch: journal.epoch, events }
    const applied = applyAgentEvents(baseline.projection, batch, {}, integrity)
    if (!applied.ok) throw new Error(applied.reason)
    expect(applied.projection.messages[answerId].partIds).toHaveLength(1)
    expect(applied.projection.parts[applied.projection.messages[answerId].partIds[0]]).toMatchObject({
      kind: 'text',
      content: { text: 'Keep me' }
    })
  })

  it('emits part.removed immediately when late-join snapshot has trailing hidden slot aliasing text part and live part-put withdraws text slot', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const answerId = randomUUID()
    const textPart = { type: 'text' as const, text: 'Transient reply', state: 'done' as const }
    const hiddenSlot = {
      type: 'file' as const,
      mediaType: 'application/octet-stream',
      url: '',
      providerMetadata: { cherry: { hidden: true } }
    } as unknown as Extract<CherryMessagePart, { type: 'file' }>

    const listeners = fake.streams.get(`agent-session:${sessionId}`) ?? []
    for (const listener of listeners) {
      listener.content?.snapshot(
        { id: answerId, role: 'assistant', partIds: ['slot-text', 'slot-img'], parts: [textPart, hiddenSlot] },
        'messages'
      )
    }

    const checkpoint = journal.capture()
    const baseline = installAgentCheckpoint(checkpoint.descriptor, checkpoint.pages, {}, integrity)
    if (!baseline.ok) throw new Error(baseline.reason)
    expect(baseline.projection.messages[answerId].partIds).toHaveLength(1)

    for (const listener of listeners) {
      listener.content?.part({
        type: 'part-put',
        archiveMessageId: answerId,
        partId: 'slot-text',
        part: hiddenSlot
      })
    }

    const events = journal.eventsAfter(Number(baseline.cursor.seq), Infinity)
    expect(events.some((event) => event.kind === 'part.removed')).toBe(true)

    const batch: AgentEventBatch = { subscriptionId: 'test', sessionId, streamEpoch: journal.epoch, events }
    const applied = applyAgentEvents(baseline.projection, batch, {}, integrity)
    if (!applied.ok) throw new Error(applied.reason)
    expect(applied.projection.messages[answerId].partIds).toHaveLength(0)
  })

  it('updates streamed terminal part-put without scanning unrelated projectedPartIds entries', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const answerId = randomUUID()
    const toolPart = (stdout: string) =>
      ({
        type: 'dynamic-tool',
        toolCallId: 'term-1',
        toolName: 'Bash',
        state: 'output-available',
        input: { command: 'echo ok' },
        output: stdout,
        callProviderMetadata: {
          cherry: {
            tool: {
              version: 1,
              kind: 'core',
              toolKey: 'bash',
              input: { command: 'echo ok' },
              output: { stdout }
            }
          }
        }
      }) as unknown as Extract<CherryMessagePart, { type: 'dynamic-tool' }>

    const listeners = fake.streams.get(`agent-session:${sessionId}`) ?? []
    for (const listener of listeners) {
      listener.content?.part({
        type: 'part-put',
        archiveMessageId: answerId,
        partId: 'slot-term',
        part: toolPart('line-1\n')
      })
      const ids = (listener as unknown as { projectedPartIds: Map<string, string> }).projectedPartIds
      for (let i = 0; i < 10_000; i++) ids.set(`other:part:${i}`, `other:view:${i}`)
      const entriesSpy = vi.spyOn(ids, 'entries')
      const valuesSpy = vi.spyOn(ids, 'values')
      const keysSpy = vi.spyOn(ids, 'keys')
      const iterSpy = vi.spyOn(ids, Symbol.iterator)

      listener.content?.part({
        type: 'part-put',
        archiveMessageId: answerId,
        partId: 'slot-term',
        part: toolPart('line-1\nline-2\n')
      })

      expect(entriesSpy).not.toHaveBeenCalled()
      expect(valuesSpy).not.toHaveBeenCalled()
      expect(keysSpy).not.toHaveBeenCalled()
      expect(iterSpy).not.toHaveBeenCalled()
    }
  })

  it('projects replacement views in order and replays removals without reviving old content', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const publish = (parts: CherryMessagePart[]) => {
      for (const listener of fake.streams.get(`agent-session:${sessionId}`) ?? [])
        listener.content?.snapshot({ id: 'answer', role: 'assistant', parts }, 'messages')
    }
    publish([
      { type: 'text', text: 'Withdrawn', state: 'streaming' },
      { type: 'text', text: 'Tail', state: 'done' }
    ])
    const checkpoint = journal.capture()
    const baseline = installAgentCheckpoint(checkpoint.descriptor, checkpoint.pages, {}, integrity)
    if (!baseline.ok) throw new Error(baseline.reason)
    publish([
      {
        type: 'dynamic-tool',
        toolCallId: 'call',
        toolName: 'Bash',
        state: 'input-available',
        input: { command: 'pwd' }
      },
      { type: 'text', text: 'Tail', state: 'done' }
    ])
    publish([{ type: 'text', text: 'Replacement', state: 'done' }])
    const events = journal.eventsAfter(Number(baseline.cursor.seq), Infinity)
    const batch: AgentEventBatch = { subscriptionId: 'test', sessionId, streamEpoch: journal.epoch, events }
    const applied = applyAgentEvents(baseline.projection, batch, {}, integrity)
    if (!applied.ok) throw new Error(applied.reason)
    expect(applied.projection.messages.answer.partIds).toHaveLength(1)
    expect(applied.projection.parts[applied.projection.messages.answer.partIds[0]]).toMatchObject({
      kind: 'text',
      content: { text: 'Replacement' },
      state: 'completed'
    })
    expect(applyAgentEvents(applied.projection, batch, {}, integrity)).toEqual(applied)
    const legacy = installLegacyCheckpoint(
      checkpoint.descriptor,
      checkpoint.pages.map((page) => legacyPageSchema.parse(page)),
      {},
      integrity
    )
    if (!legacy.ok) throw new Error(legacy.reason)
    expect(applyLegacyEvents(legacy.projection, legacyBatchSchema.parse(batch), {}, integrity).ok).toBe(true)
  })

  it('coalesces Unicode deltas within a bounded window and replays them from a checkpoint', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    emit({ type: 'text-start', id: 'text' }, 'answer')
    const checkpoint = journal.capture()
    const baseline = installAgentCheckpoint(checkpoint.descriptor, checkpoint.pages, {}, integrity)
    if (!baseline.ok) throw new Error(baseline.reason)
    emit({ type: 'text-delta', id: 'text', delta: '你' }, 'answer')
    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS / 2)
    emit({ type: 'text-delta', id: 'text', delta: '好🌍' }, 'answer')
    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS / 2 - 1)
    expect(journal.cursor).toEqual(checkpoint.descriptor.cursor)
    await vi.advanceTimersByTimeAsync(1)
    emit({ type: 'text-delta', id: 'text', delta: '！' }, 'answer')
    emit({ type: 'text-end', id: 'text' }, 'answer')
    const events = journal.eventsAfter(Number(baseline.cursor.seq), Infinity)
    expect(events.filter((event) => event.kind === 'part.append').map((event) => event.payload)).toMatchObject([
      { offsetUtf8: '0', text: '你好🌍' },
      { offsetUtf8: '10', text: '！' }
    ])
    const batch: AgentEventBatch = { subscriptionId: 'test', sessionId, streamEpoch: journal.epoch, events }
    const applied = applyAgentEvents(baseline.projection, batch, {}, integrity)
    if (!applied.ok) throw new Error(applied.reason)
    expect(applied.projection.parts['answer:text:text']).toMatchObject({
      content: { text: '你好🌍！' },
      state: 'completed'
    })
    const replayed = applyAgentEvents(applied.projection, batch, {}, integrity)
    expect(replayed).toEqual(applied)
  })

  it.each(['你', '你'.repeat(6000)])(
    'keeps journal checkpoints and merged events compatible with published 0.1.0 (%#)',
    async (prefix) => {
      const answerId = randomUUID()
      const journal = hub.journal(sessionId)
      await journal.startRun('hi', 'agent-1', () => {})
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      emit({ type: 'text-start', id: 'text' }, answerId)
      emit({ type: 'text-delta', id: 'text', delta: prefix }, answerId)
      await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS)
      const checkpoint = journal.capture()
      const baseline = installLegacyCheckpoint(
        JSON.parse(JSON.stringify(checkpoint.descriptor)),
        JSON.parse(JSON.stringify(checkpoint.pages)),
        Object.fromEntries(checkpoint.content),
        integrity
      )
      if (!baseline.ok) throw new Error(baseline.reason)
      const before = baseline.projection.parts[`${answerId}:text:text`]
      expect(Object.keys(before).sort()).toEqual(['content', 'executionId', 'kind', 'partId', 'revision', 'state'])
      expect(before.content).toEqual({ text: prefix })
      emit({ type: 'text-delta', id: 'text', delta: '好' }, answerId)
      emit({ type: 'text-delta', id: 'text', delta: '🌍' }, answerId)
      emit({ type: 'text-end', id: 'text' }, answerId)
      let projection = baseline.projection
      const applySuffix = () => {
        while (Number(projection.cursor.seq) < Number(journal.cursor.seq)) {
          const events = journal.eventsAfter(Number(projection.cursor.seq), 12_000)
          const batch = legacyBatchSchema.parse(
            JSON.parse(
              JSON.stringify({
                subscriptionId: 'legacy-phone',
                sessionId,
                streamEpoch: journal.epoch,
                events
              })
            )
          )
          const applied = applyLegacyEvents(projection, batch, {}, integrity)
          if (!applied.ok) throw new Error(applied.reason)
          projection = applied.projection
        }
      }
      const events = journal.eventsAfter(Number(baseline.cursor.seq), Infinity)
      const append = events.find((event) => event.kind === 'part.append')!
      expect(append.payload).toMatchObject({
        baseRevision: before.revision,
        offsetUtf8: String(prefix.length * 3),
        text: '好🌍'
      })
      expect(BigInt(append.payload.revision)).toBeGreaterThan(BigInt(before.revision))
      applySuffix()
      expect(projection.parts[`${answerId}:text:text`]).toMatchObject({
        content: { text: prefix + '好🌍' },
        state: 'completed'
      })
      const finalCheckpoint = journal.capture()
      expect(
        installLegacyCheckpoint(
          JSON.parse(JSON.stringify(finalCheckpoint.descriptor)),
          JSON.parse(JSON.stringify(finalCheckpoint.pages)),
          Object.fromEntries(finalCheckpoint.content),
          integrity
        ).ok
      ).toBe(true)
      vi.useRealTimers()
      await finish(answerId, [{ type: 'text', text: prefix + '好🌍' }])
      applySuffix()
      expect(projection.messages[answerId]).toBeUndefined()
      expect(Object.values(projection.executions)).toEqual([
        expect.objectContaining({ status: 'completed', durable: true })
      ])
    }
  )

  it('rejects deleting an active session without dropping its buffered text', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    emit({ type: 'text-start', id: 'text' }, 'answer')
    emit({ type: 'text-delta', id: 'text', delta: 'Tail' }, 'answer')
    BaseService.resetInstances()
    const lifecycle = new AgentLifecycleService()
    await expect(lifecycle.archiveSessions([sessionId])).rejects.toMatchObject({ name: 'AgentSessionArchiveBusyError' })
    expect(agentSessionService.getConversationById(sessionId).id).toBe(sessionId)
    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS)
    expect(journal.projection.parts['answer:text:text']).toMatchObject({ content: { text: 'Tail' } })
  })

  it('flushes the terminal tail before deleting the containing workspace', async () => {
    const answerId = randomUUID()
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const workspaceId = agentSessionService.getConversationById(sessionId).workspaceId
    emit({ type: 'text-start', id: 'text' }, answerId)
    emit({ type: 'text-delta', id: 'text', delta: 'Tail' }, answerId)
    fake.manager.abortAndDrain.mockImplementationOnce(async () => {
      expect(journal.projection.parts[`${answerId}:text:text`]).toMatchObject({ content: { text: '' } })
      await finish(answerId, [{ type: 'text', text: 'Tail' }], 'paused')
      expect(agentSessionMessageService.getSessionMessage(sessionId, answerId).data.parts).toEqual([
        { type: 'text', text: 'Tail' }
      ])
    })
    BaseService.resetInstances()
    const lifecycle = new AgentLifecycleService()
    await expect(lifecycle.deleteWorkspace(workspaceId)).resolves.toEqual({ deletedIds: [sessionId] })
    const events = journal.eventsAfter(0, Infinity)
    expect(events.find((event) => event.kind === 'part.append')?.payload).toMatchObject({ text: 'Tail' })
    expect(events.findIndex((event) => event.kind === 'part.append')).toBeLessThan(
      events.findIndex((event) => event.kind === 'message.removed')
    )
    expect(() => agentSessionService.getConversationById(sessionId)).toThrow()
  })

  it('keeps the live journal readable when a runtime emits a long tool title', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    const epoch = journal.epoch
    const toolName = `Run ${'x'.repeat(8000)}`
    emit({ type: 'tool-input-start', toolCallId: 'call', toolName }, 'answer')
    emit({ type: 'tool-input-available', toolCallId: 'call', toolName, input: { command: 'pwd' } }, 'answer')
    emit({ type: 'tool-output-available', toolCallId: 'call', output: '/workspace' }, 'answer')
    expect(journal.epoch).toBe(epoch)
    expect(journal.projection.parts['answer:tool:call:in']).toMatchObject({
      toolName: 'Run ' + 'x'.repeat(252),
      content: { text: '{"command":"pwd"}' }
    })
    expect(journal.projection.parts['answer:tool:call:out']).toMatchObject({
      toolName: 'Run ' + 'x'.repeat(252),
      content: { text: '"/workspace"' }
    })
  })

  it('serializes live externalTool inputs under the legacy localAcpTool wire key', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    emit(
      {
        type: 'tool-input-available',
        toolCallId: 'call-ext',
        toolName: 'run_command',
        input: { externalTool: { name: 'run_command', title: 'Run pwd', rawInput: { command: 'pwd' } } }
      },
      'answer'
    )
    expect(journal.projection.parts['answer:tool:call-ext:in']).toMatchObject({
      toolName: 'ACP: Run pwd',
      content: {
        text: JSON.stringify({ localAcpTool: { name: 'run_command', title: 'Run pwd', rawInput: { command: 'pwd' } } })
      }
    })
  })

  it('flushes reasoning and tool input before changing parts or replacing input', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    emit({ type: 'reasoning-start', id: 'reason' }, 'answer')
    emit({ type: 'reasoning-delta', id: 'reason', delta: 'Think' }, 'answer')
    emit({ type: 'reasoning-delta', id: 'reason', delta: ' first' }, 'answer')
    emit({ type: 'tool-input-start', toolCallId: 'call', toolName: 'read' }, 'answer')
    emit({ type: 'tool-input-delta', toolCallId: 'call', inputTextDelta: '{"path":' }, 'answer')
    emit({ type: 'tool-input-delta', toolCallId: 'call', inputTextDelta: '"a"}' }, 'answer')
    emit({ type: 'tool-input-available', toolCallId: 'call', toolName: 'read', input: { path: 'a' } }, 'answer')
    const events = journal.eventsAfter(0, Infinity)
    expect(events.filter((event) => event.kind === 'part.append').map((event) => event.payload)).toMatchObject([
      { partId: 'answer:reasoning:reason', text: 'Think first' },
      { partId: 'answer:tool:call:in', text: '{"path":"a"}' }
    ])
    expect(events.at(-1)?.kind).toBe('part.replaced')
    expect(journal.projection.parts['answer:tool:call:in']).toMatchObject({
      content: { text: '{"path":"a"}' },
      state: 'completed'
    })
  })

  it.each(['success', 'paused', 'error'] as const)('flushes pending text before terminal %s events', async (status) => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    emit({ type: 'text-start', id: 'text' }, 'answer')
    emit({ type: 'text-delta', id: 'text', delta: 'Last words' }, 'answer')
    const listener = fake.streams.get(`agent-session:${sessionId}`)![0]
    if (status === 'success') await listener.onDone({ status, anchorMessageId: 'answer' })
    else if (status === 'paused') await listener.onPaused({ status, anchorMessageId: 'answer' })
    else
      await listener.onError({
        status,
        anchorMessageId: 'answer',
        error: { name: 'Error', message: 'Failed', stack: null }
      })
    expect(journal.projection.parts['answer:text:text']).toMatchObject({ content: { text: 'Last words' } })
    expect(journal.projection.messages.answer.status).toBe(status)
    const events = journal.eventsAfter(0, Infinity)
    expect(events.findIndex((event) => event.kind === 'part.append')).toBeLessThan(
      events.findIndex((event) => event.kind === 'message.updated')
    )
    const cursor = journal.cursor
    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS)
    expect(journal.cursor).toEqual(cursor)
  })

  it('splits escaped text below the wire limit and cancels pending flushes on disposal', async () => {
    const journal = hub.journal(sessionId)
    await journal.startRun('hi', 'agent-1', () => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const epoch = journal.epoch
    emit({ type: 'text-start', id: 'text' }, 'answer')
    const text = '\u0000'.repeat(8192) + '🌍'
    emit({ type: 'text-delta', id: 'text', delta: text }, 'answer')
    expect(journal.epoch).toBe(epoch)
    expect(journal.projection.parts['answer:text:text']).toMatchObject({ content: { text } })
    emit({ type: 'text-delta', id: 'text', delta: 'pending' }, 'answer')
    const cursor = journal.cursor
    journal.dispose()
    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS)
    expect(journal.cursor).toEqual(cursor)
    expect(journal.projection.parts['answer:text:text']).toMatchObject({ content: { text } })
  })

  it('streams a remote send through checkpoint, live events, approval and durable history without gaps', async () => {
    expect(await call('agent.agents.list', {})).toMatchObject({
      items: [{ agentId: 'agent-1', name: 'Agent', emoji: '🧑🏽‍💻' }],
      nextCursor: null
    })
    const { session } = await call('agent.sessions.get', { sessionId })
    expect(session.idleRevision).toBe(session.historyRevision)

    const subscribed = await call('agent.sessions.subscribe', { sessionId })
    expect(subscribed.mode).toBe('checkpoint')
    let projection = (await installCheckpoint(subscribed.subscriptionId, subscribed.checkpoint)).projection
    expect(projection.session.sessionId).toBe(sessionId)
    await call('agent.subscriptions.activate', {
      subscriptionId: subscribed.subscriptionId,
      appliedCursor: subscribed.checkpoint.cursor
    })

    const commandId = randomUUID()
    const receipt = await call('agent.messages.send', {
      commandId,
      sessionId,
      text: 'hi',
      expectedIdleRevision: session.idleRevision
    })
    expect(receipt).toMatchObject({ status: 'applied', commandId, executionId: expect.any(String) })
    expect(
      await call('agent.messages.send', {
        commandId,
        sessionId,
        text: 'hi',
        expectedIdleRevision: session.idleRevision
      })
    ).toEqual(receipt)
    await expect(
      call('agent.messages.send', { commandId, sessionId, text: 'changed', expectedIdleRevision: session.idleRevision })
    ).rejects.toMatchObject({ data: { reason: 'IDEMPOTENCY_CONFLICT' } })
    expect(
      await call('agent.messages.send', {
        commandId: randomUUID(),
        sessionId,
        text: 'again',
        expectedIdleRevision: session.idleRevision
      })
    ).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const assistantId = randomUUID()
    emit({ type: 'start' }, assistantId)
    emit({ type: 'text-start', id: 't1' }, assistantId)
    emit({ type: 'text-delta', id: 't1', delta: 'Hello ' }, assistantId)
    emit({ type: 'text-delta', id: 't1', delta: '世界🌍' }, assistantId)
    emit({ type: 'text-end', id: 't1' }, assistantId)
    emit(
      { type: 'tool-input-available', toolCallId: 'call-1', toolName: 'read', input: { path: 'a.txt' } },
      assistantId
    )
    emit({ type: 'tool-approval-request', approvalId: 'approval-1', toolCallId: 'call-1' }, assistantId)
    projection = await drain(projection)

    const live = projection.messages[assistantId]
    expect(live.partIds).toEqual([`${assistantId}:text:t1`, `${assistantId}:tool:call-1:in`])
    expect(projection.parts[`${assistantId}:text:t1`]).toMatchObject({
      kind: 'text',
      state: 'completed',
      content: { text: 'Hello 世界🌍' }
    })
    expect(projection.executions[receipt.executionId]).toMatchObject({
      status: 'awaiting-approval',
      messageId: assistantId
    })
    const interaction = projection.interactions['approval-1']
    expect(interaction).toMatchObject({
      status: 'pending',
      executionId: receipt.executionId,
      toolCallId: 'call-1',
      // the title stays a short operation label; raw arguments live only in the input resource
      summary: 'read'
    })
    expect(
      (await call('agent.interactions.get', { sessionId, interactionId: 'approval-1' })).interaction.input
    ).toEqual({ text: '{"path":"a.txt"}' })

    const respond = await call('agent.interactions.respond', {
      commandId: randomUUID(),
      sessionId,
      interactionId: 'approval-1',
      expectedRevision: interaction.revision,
      expectedExecutionId: receipt.executionId,
      inputDigest: interaction.inputDigest,
      decision: 'approve'
    })
    expect(respond.status).toBe('applied')
    expect(fake.runtime.respondToolApproval).toHaveBeenCalledWith(
      'approval-1',
      { approved: true },
      assistantId,
      `agent-session:${sessionId}`
    )
    emit({ type: 'tool-output-available', toolCallId: 'call-1', output: 'x'.repeat(5000) }, assistantId)
    projection = await drain(projection)
    expect(projection.interactions['approval-1'].status).toBe('approved')
    const output = projection.parts[`${assistantId}:tool:call-1:out`]
    expect(output).toMatchObject({
      kind: 'tool-output',
      state: 'completed',
      content: { ref: { contentId: `${assistantId}:tool:call-1:out` } }
    })
    const ref = (output.content as { ref: { revision: string; byteLength: string; sha256: string } }).ref
    const read = await call('agent.content.read', {
      sessionId,
      contentId: `${assistantId}:tool:call-1:out`,
      revision: ref.revision,
      offset: '0',
      maxBytes: 24_576
    })
    expect(Buffer.from(read.dataBase64, 'base64').toString()).toBe(JSON.stringify('x'.repeat(5000)))
    expect(read).toMatchObject({ eof: true, nextOffset: ref.byteLength, sha256: ref.sha256 })

    await finish(assistantId, [
      { type: 'text', text: 'Hello 世界🌍', state: 'done' },
      {
        type: 'tool-read',
        toolCallId: 'call-1',
        state: 'output-available',
        input: { path: 'a.txt' },
        output: 'x'.repeat(5000),
        approval: { id: 'approval-1', approved: true }
      }
    ])
    projection = await drain(projection)
    expect(projection.executions[receipt.executionId]).toMatchObject({ status: 'completed', durable: true })
    const interactions = await call('agent.interactions.list', { sessionId })
    expect(interactions.items).toHaveLength(1)
    expect(interactions.items[0]).toMatchObject({
      interactionId: 'approval-1',
      status: 'approved',
      executionId: assistantId,
      // the title stays a short operation label; raw arguments live only in the input resource
      summary: 'read',
      input: { text: '{"path":"a.txt"}' }
    })
    expect((await call('agent.interactions.get', { sessionId, interactionId: 'approval-1' })).interaction).toEqual(
      interactions.items[0]
    )
    expect(projection.messages[assistantId]).toBeUndefined()
    expect(projection.session.idleRevision).toBe(projection.session.historyRevision)
    expect(Number(projection.session.historyRevision)).toBeGreaterThan(Number(session.historyRevision))

    const history = await call('agent.messages.list', {
      sessionId,
      historyRevision: projection.session.historyRevision
    })
    expect(history.items.map((item: { role: string }) => item.role)).toEqual(['assistant', 'user'])
    const [assistant] = history.items
    const parts = await call('agent.parts.list', {
      sessionId,
      messageId: assistant.messageId,
      messageRevision: assistant.revision
    })
    expect(parts.items.map((part: { kind: string }) => part.kind)).toEqual(['text', 'tool-input', 'tool-output'])
    await expect(
      call('agent.messages.list', { sessionId, historyRevision: session.historyRevision })
    ).rejects.toMatchObject({ data: { reason: 'REVISION_EXPIRED' } })
    expect(await call('agent.commands.get', { commandId })).toEqual(receipt)
  })

  it('replays retained events to a reconnecting cursor and demands a checkpoint after an epoch change', async () => {
    const first = await call('agent.sessions.subscribe', { sessionId })
    let projection = (await installCheckpoint(first.subscriptionId, first.checkpoint)).projection
    await call('agent.subscriptions.activate', {
      subscriptionId: first.subscriptionId,
      appliedCursor: first.checkpoint.cursor
    })
    const { session } = await call('agent.sessions.get', { sessionId })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'hi',
      expectedIdleRevision: session.idleRevision
    })
    const assistantId = randomUUID()
    emit({ type: 'text-start', id: 't1' }, assistantId)
    emit({ type: 'text-delta', id: 't1', delta: 'partial' }, assistantId)
    projection = await drain(projection)
    await call('agent.subscriptions.close', { subscriptionId: first.subscriptionId })
    emit({ type: 'text-delta', id: 't1', delta: ' text' }, assistantId)

    const other: unknown[] = []
    const reconnect = new RemoteConnection(
      makeChannel('phone', other),
      new RemotePairing(),
      new RemoteTokens(),
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop', endpoints: [] })
    )
    const { device } = { device: apiGatewayPairedDeviceService.list()[0] }
    await reconnect.rpc.receive(
      { jsonrpc: '2.0', id: 1, method: 'connection.hello', params: { protocolVersions: [1] } },
      undefined
    )
    await reconnect.rpc.receive(
      { jsonrpc: '2.0', id: 2, method: 'connection.authenticate', params: { deviceId: device.id } },
      undefined
    )
    const resumed = (await reconnect.rpc.receive(
      { jsonrpc: '2.0', id: 3, method: 'agent.sessions.subscribe', params: { sessionId, cursor: projection.cursor } },
      undefined
    )) as { result: { subscriptionId: string; mode: string; fromCursor: unknown } }
    expect(resumed.result).toMatchObject({ mode: 'replay', fromCursor: projection.cursor })
    await reconnect.rpc.receive(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'agent.subscriptions.activate',
        params: { subscriptionId: resumed.result.subscriptionId, appliedCursor: projection.cursor }
      },
      undefined
    )
    await settleDeltas()
    const batch = (other[0] as { params: AgentEventBatch }).params
    expect(Number(batch.events[0].seq)).toBe(Number(projection.cursor.seq) + 1)
    const applied = applyAgentEvents(projection, batch, {}, integrity)
    expect(applied.ok && applied.projection.parts[`${assistantId}:text:t1`]).toMatchObject({
      content: { text: 'partial text' }
    })

    const stale = await call('agent.sessions.subscribe', {
      sessionId,
      cursor: { ...projection.cursor, streamEpoch: 'old-epoch' }
    })
    expect(stale).toMatchObject({ mode: 'checkpoint', reason: 'epoch changed' })
    expect(projection.executions[receipt.executionId]).toBeDefined()
  })

  it('rejects cancellation if another execution wins admission before the dispatch lock', async () => {
    const journal = hub.journal(sessionId)
    journal.ensureExecution('old')
    fake.manager.abortAndDrain.mockImplementationOnce(async (_topic, _reason, beforeAbort) => {
      journal.ensureExecution('new')
      beforeAbort?.()
    })
    const result = await call('agent.executions.cancel', {
      commandId: randomUUID(),
      sessionId,
      expectedExecutionId: 'old'
    })
    expect(result).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(journal.activeExecutionId).toBe('new')
    expect(await call('agent.commands.get', { commandId: result.commandId })).toEqual(result)
  })

  it.each([false, true])('retains leased journals (active=%s) until disconnect', async (active) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const journal = hub.journal(sessionId)
    const pending = await call('agent.sessions.subscribe', { sessionId })
    if (active)
      await call('agent.subscriptions.activate', {
        subscriptionId: pending.subscriptionId,
        appliedCursor: pending.checkpoint.cursor
      })
    if (active) await tick()
    vi.setSystemTime(Date.now() + remoteLimits.replayMs + 1)
    hub.sweep()
    expect(hub.journal(sessionId).epoch).toBe(journal.epoch)
    const auth = connection.requireCapability('agent')
    connection.dispose()
    vi.setSystemTime(Date.now() + remoteLimits.replayMs + 1)
    hub.sweep()
    await call('connection.authenticate', { deviceId: auth.deviceId })
    const resumed = await call('agent.sessions.subscribe', { sessionId, cursor: pending.checkpoint.cursor })
    expect(resumed).toMatchObject({ mode: 'checkpoint', reason: 'epoch changed' })
  })

  it('enforces the aggregate replay budget and makes an evicted cursor recover through a checkpoint', async () => {
    fake.replayBudget = 8000
    const first = hub.journal(sessionId)
    const cursor = first.cursor
    const other = agentSessionService.create({ agentId: 'agent-1', name: 'Other', workspace: { type: 'system' } })
    const second = hub.journal(other.id)
    for (const journal of [first, second]) {
      await journal.startRun('hi', 'agent-1', () => {})
      const listener = fake.streams.get(`agent-session:${journal.sessionId}`)![0]
      listener.onChunk({ type: 'text-start', id: 'text' }, undefined, 'message')
      listener.onChunk({ type: 'text-delta', id: 'text', delta: 'a'.repeat(6000) }, undefined, 'message')
    }
    expect(first.replayBytes + second.replayBytes).toBeLessThanOrEqual(remoteLimits.globalReplayBytes)
    expect(first.activeExecutionId).toBeDefined()
    expect(second.activeExecutionId).toBeDefined()
    expect(await call('agent.sessions.subscribe', { sessionId, cursor })).toMatchObject({
      mode: 'checkpoint',
      reason: 'replay window evicted'
    })
  })

  it('caps idle journal count without evicting a subscribed session', async () => {
    const pinned = hub.journal(sessionId)
    await call('agent.sessions.subscribe', { sessionId })
    let first: ReturnType<typeof hub.journal> | undefined
    for (let i = 0; i < 130; i++) {
      const session = agentSessionService.create({
        agentId: 'agent-1',
        name: `Chat ${i}`,
        workspace: { type: 'system' }
      })
      const journal = hub.journal(session.id)
      first ??= journal
    }
    expect(hub.journal(sessionId).epoch).toBe(pinned.epoch)
    expect(hub.journal(first!.sessionId).epoch).not.toBe(first!.epoch)
  })

  it('preserves receipts at device capacity and refuses new commands even after grant rotation', async () => {
    const auth = connection.requireCapability('agent')
    dbh.sqlite
      .prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 10000)
      INSERT INTO remote_command (device_id, grant_id, command_id, method, identity_digest, status, admitted_at, created_at, updated_at)
      SELECT ?, ?, CAST(x AS TEXT), 'agent.executions.cancel', 'digest', 'applied', 1000, 1000, 1000 FROM n`)
      .run(auth.deviceId, auth.grantId)
    const key = { ...auth, commandId: '1' }
    const input = { method: 'agent.executions.cancel', identityDigest: 'digest' }
    expect(remoteCommandService.admit(key, input)).toMatchObject({ kind: 'existing', receipt: { status: 'applied' } })
    expect(remoteCommandService.admit(key, { ...input, identityDigest: 'changed' })).toEqual({ kind: 'conflict' })
    expect(remoteCommandService.admit({ ...key, grantId: 'rotated' }, input)).toEqual({ kind: 'exhausted' })
    await expect(
      call('agent.executions.cancel', { commandId: randomUUID(), sessionId, expectedExecutionId: 'old' })
    ).rejects.toMatchObject({ data: { reason: 'RESOURCE_EXHAUSTED' } })
    const before = agentSessionService.listIdsByAgent('agent-1')
    await expect(
      call('agent.sessions.create', { commandId: randomUUID(), agentId: 'agent-1', workspace: { kind: 'system' } })
    ).rejects.toMatchObject({ data: { reason: 'RESOURCE_EXHAUSTED' } })
    expect(agentSessionService.listIdsByAgent('agent-1')).toEqual(before)
    expect(dbh.sqlite.prepare('SELECT count(*) AS n FROM remote_command').get()).toEqual({ n: 10000 })
  })

  it('enforces desktop receipt capacity across devices while keeping existing receipts readable', async () => {
    const insert = dbh.sqlite.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 10000)
      INSERT INTO remote_command (device_id, grant_id, command_id, method, identity_digest, status, admitted_at, created_at, updated_at)
      SELECT ?, 'grant', CAST(x AS TEXT), 'agent.executions.cancel', 'digest', 'applied', 1000, 1000, 1000 FROM n`)
    for (let i = 0; i < 10; i++) {
      const { device } = apiGatewayPairedDeviceService.approveRemote({
        name: `Phone ${i}`,
        platform: 'ios',
        peerIdentity: `phone-${i}`,
        capabilities: ['agent']
      })
      insert.run(device.id)
      expect(remoteCommandService.get({ deviceId: device.id, grantId: 'grant', commandId: '1' })).toMatchObject({
        status: 'applied'
      })
    }
    const key = { ...connection.requireCapability('agent'), commandId: 'new' }
    const input = { method: 'agent.executions.cancel', identityDigest: 'digest' }
    expect(remoteCommandService.admit(key, input)).toEqual({ kind: 'exhausted' })
    const device = apiGatewayPairedDeviceService.list().find((value) => value.name === 'Phone 0')!
    dbh.sqlite.prepare('DELETE FROM api_gateway_paired_device WHERE id = ?').run(device.id)
    expect(remoteCommandService.admit(key, input)).toMatchObject({ kind: 'accepted' })
    expect(dbh.sqlite.prepare('SELECT count(*) AS n FROM remote_command').get()).toEqual({ n: 90001 })
  })

  it('cancels only the execution the phone expects', async () => {
    const { session } = await call('agent.sessions.get', { sessionId })
    const receipt = await call('agent.messages.send', {
      commandId: randomUUID(),
      sessionId,
      text: 'hi',
      expectedIdleRevision: session.idleRevision
    })
    expect(
      await call('agent.executions.cancel', { commandId: randomUUID(), sessionId, expectedExecutionId: 'stale' })
    ).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })
    expect(
      await call('agent.executions.cancel', {
        commandId: randomUUID(),
        sessionId,
        expectedExecutionId: receipt.executionId
      })
    ).toMatchObject({ status: 'applied', result: { disposition: 'cancelled' } })
  })

  describe('Local Agent model discovery and per-session selection', () => {
    function seedLocalAgent(
      id: string,
      name: string,
      runtime: Partial<LocalAgentConfiguration> & { presetId?: string }
    ) {
      dbh.db.insert(agentTable).values({ id, type: 'local', name, instructions: '', model: null, orderKey: 'a1' }).run()
      return agentProviderService.setBindingTx(dbh.db, id, {
        enabled: true,
        args: [],
        env: {},
        ...runtime
      })
    }

    async function withPackagedAvatarCatalog(
      run: (assetDir: string, bundle: Awaited<ReturnType<typeof buildLocalAgentAvatarAssets>>) => Promise<void>
    ) {
      const bundle = await buildLocalAgentAvatarAssets(application.getPath('feature.agents.local_avatar_sources'))
      const assetDir = await mkdtemp(path.join(tmpdir(), 'remote-agent-rpc-avatars-'))
      const pathMock = vi.mocked(application.getPath)
      const getPath = pathMock.getMockImplementation()!
      pathMock.mockImplementation((key, filename) => {
        return key === 'feature.agents.remote_avatar_assets'
          ? path.join(assetDir, filename ?? '')
          : getPath(key, filename)
      })
      try {
        // Each packaged fixture needs a fresh copy of the real in-memory catalog.
        vi.resetModules()
        const catalog = await vi.importActual<typeof localAgentAvatars>('../localAgentAvatars')
        vi.mocked(localAgentAvatars.resolveRemoteAgentAvatar).mockImplementation(catalog.resolveRemoteAgentAvatar)
        vi.mocked(localAgentAvatars.readRemoteAgentAvatar).mockImplementation(catalog.readRemoteAgentAvatar)
        await run(assetDir, bundle)
      } finally {
        vi.mocked(localAgentAvatars.resolveRemoteAgentAvatar).mockReset()
        vi.mocked(localAgentAvatars.readRemoteAgentAvatar).mockReset()
        pathMock.mockImplementation(getPath)
        await rm(assetDir, { recursive: true, force: true })
      }
    }

    it('lists avatar descriptors and limits a corrupt packaged asset to NOT_FOUND for its own digest', async () => {
      seedLocalAgent('codex', 'Codex', { presetId: 'codex' })
      seedLocalAgent('qwen', 'Qwen', { presetId: 'qwen' })
      await withPackagedAvatarCatalog(async (assetDir, { manifest, assets }) => {
        const badDigest = manifest.presets.codex.lightDigest
        const goodDigest = manifest.presets.qwen.lightDigest
        const goodBytes = assets.get(goodDigest)!
        const codex = { mediaType: 'image/webp', lightDigest: badDigest }
        const qwen = { mediaType: 'image/webp', lightDigest: goodDigest }
        await Promise.all([
          writeFile(path.join(assetDir, 'manifest.json'), JSON.stringify({ fallback: qwen, presets: { codex, qwen } })),
          writeFile(path.join(assetDir, `${badDigest}.webp`), goodBytes),
          writeFile(path.join(assetDir, `${goodDigest}.webp`), goodBytes)
        ])
        const listed: AgentResult<'agent.agents.list'> = await call('agent.agents.list', {})
        const byId = new Map(listed.items.map((item) => [item.agentId, item]))
        expect(byId.get('codex')).toMatchObject({ emoji: '🤖', avatar: { lightDigest: badDigest } })
        expect(byId.get('qwen')).toMatchObject({ emoji: '🤖', avatar: { lightDigest: goodDigest } })
        await expect(call('agent.avatars.read', { digest: badDigest })).rejects.toMatchObject({
          data: { reason: 'NOT_FOUND' }
        })
        expect(await call('agent.avatars.read', { digest: goodDigest })).toMatchObject({
          digest: goodDigest,
          dataBase64: goodBytes.toString('base64')
        })
      })
    })

    it('preserves emoji and pagination while the packaged manifest is corrupt, and retries after repair', async () => {
      seedLocalAgent('codex', 'Codex', { presetId: 'codex' })
      await withPackagedAvatarCatalog(async (assetDir, { manifest }) => {
        const manifestPath = path.join(assetDir, 'manifest.json')
        await writeFile(manifestPath, '{broken')
        const first: AgentResult<'agent.agents.list'> = await call('agent.agents.list', { limit: 1 })
        expect(first.items).toHaveLength(1)
        expect(first.nextCursor).toEqual(expect.any(String))
        const second: AgentResult<'agent.agents.list'> = await call('agent.agents.list', {
          limit: 1,
          cursor: first.nextCursor
        })
        expect(second.items).toHaveLength(1)
        expect(second.nextCursor).toBeNull()
        const byId = new Map([...first.items, ...second.items].map((item) => [item.agentId, item]))
        expect(byId.get('agent-1')).toMatchObject({ emoji: '🧑🏽‍💻' })
        expect(byId.get('codex')).toMatchObject({ emoji: '🤖' })
        expect(byId.get('codex')).not.toHaveProperty('avatar')

        await writeFile(manifestPath, JSON.stringify(manifest))
        const recovered: AgentResult<'agent.agents.list'> = await call('agent.agents.list', {})
        expect(recovered.items.find((item) => item.agentId === 'codex')).toMatchObject({
          avatar: manifest.presets.codex
        })
      })
    })

    it('advertises and serves Local Agent avatars under the Agent grant', async () => {
      expect(hello.agentAvatarsVersion).toBe(1)
      for (const presetId of ['codex', 'devin', 'qoder']) {
        seedLocalAgent(presetId, presetId, { presetId })
      }
      const listed: AgentResult<'agent.agents.list'> = await call('agent.agents.list', {})
      const byId = new Map(listed.items.map((item) => [item.agentId, item]))
      expect(byId.get('agent-1')).toMatchObject({ emoji: '🧑🏽‍💻' })
      expect(byId.get('agent-1')).not.toHaveProperty('avatar')
      const digests = new Set<string>()
      for (const id of ['codex', 'devin', 'qoder']) {
        expect(byId.get(id)).toMatchObject({
          emoji: '🤖',
          avatar: { mediaType: 'image/webp', lightDigest: expect.any(String) }
        })
        const digest = byId.get(id)!.avatar!.lightDigest
        digests.add(digest)
        const image: AgentResult<'agent.avatars.read'> = await call('agent.avatars.read', { digest })
        const bytes = Buffer.from(image.dataBase64, 'base64')
        expect(image).toMatchObject({ digest, mediaType: 'image/webp', byteLength: bytes.length })
        expect(bytes.toString('ascii', 8, 12)).toBe('WEBP')
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest)
      }
      expect(digests.size).toBe(3)
      await expect(call('agent.avatars.read', { digest: '0'.repeat(64) })).rejects.toMatchObject({
        data: { reason: 'NOT_FOUND' }
      })

      const unauthenticated = new RemoteConnection(
        makeChannel('unpaired-phone', []),
        new RemotePairing(),
        new RemoteTokens(),
        () => {},
        hub,
        async () => ({ desktopIdentity: 'desktop', endpoints: [] })
      )
      try {
        await unauthenticated.rpc.receive(
          { jsonrpc: '2.0', id: 'hello', method: 'connection.hello', params: { protocolVersions: [1] } },
          undefined
        )
        expect(
          await unauthenticated.rpc.receive(
            {
              jsonrpc: '2.0',
              id: 'read',
              method: 'agent.avatars.read',
              params: { digest: byId.get('codex')!.avatar!.lightDigest }
            },
            undefined
          )
        ).toMatchObject({ error: { data: { reason: 'UNAUTHENTICATED' } } })
      } finally {
        unauthenticated.dispose()
      }
    })

    function seedGatewayProvider(
      providerId: string,
      name: string,
      extra?: { presetProviderId?: string; isEnabled?: boolean }
    ) {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId,
          name,
          isEnabled: extra?.isEnabled ?? true,
          presetProviderId: extra?.presetProviderId,
          orderKey: 'a0'
        })
        .onConflictDoUpdate({
          target: userProviderTable.providerId,
          set: { name, isEnabled: extra?.isEnabled ?? true, presetProviderId: extra?.presetProviderId }
        })
        .run()
    }

    function seedGatewayModel(
      providerId: string,
      modelId: string,
      name: string,
      extra?: {
        isEnabled?: boolean
        capabilities?: Array<'embedding' | 'reasoning'>
      }
    ) {
      dbh.db
        .insert(userModelTable)
        .values({
          id: `${providerId}::${modelId}`,
          providerId,
          modelId,
          name,
          capabilities: extra?.capabilities ?? [],
          supportsStreaming: true,
          isEnabled: extra?.isEnabled ?? true,
          orderKey: 'a0'
        })
        .run()
    }

    it('classifies Cherry Gateway support across all Local Agent presets and custom ACP agents', () => {
      const expectedGatewayPresets = new Set([
        'claude',
        'codex',
        'opencode',
        'kilo',
        'goose',
        'kimi',
        'mimocode',
        'pi-acp',
        'omp',
        'qwen',
        'codebuddy-code',
        'copilot',
        'mistral-vibe',
        'grok-build',
        'cline',
        'zcode',
        'snow',
        'deepagents',
        'junie',
        CodeCli.DEEPSEEK_HARNESS
      ])

      const actualGatewayPresets = new Set(
        LOCAL_AGENT_PRESETS.filter((preset) =>
          supportsLocalAgentGatewayModels({
            presetId: preset.id,
            args: 'args' in preset && preset.args ? [...preset.args] : [],
            env: {}
          })
        ).map((preset) => preset.id)
      )
      expect(actualGatewayPresets).toEqual(expectedGatewayPresets)

      // Overrides, retired presets, non-default DSH configs, and custom ACP must not advertise Cherry Gateway models.
      expect(
        supportsLocalAgentGatewayModels({ presetId: 'codex', executableOverride: '/tmp/codex', args: [], env: {} })
      ).toBe(false)
      expect(supportsLocalAgentGatewayModels({ presetId: 'glm', args: [], env: {} })).toBe(false)
      expect(supportsLocalAgentGatewayModels({ presetId: 'poolside', args: [], env: {} })).toBe(false)
      expect(
        supportsLocalAgentGatewayModels({
          presetId: CodeCli.DEEPSEEK_HARNESS,
          args: ['--profile', 'acp'],
          env: { DSH_HOME: '/tmp/custom-dsh' }
        })
      ).toBe(false)
      expect(supportsLocalAgentGatewayModels({ presetId: CodeCli.DEEPSEEK_HARNESS, args: ['--custom'], env: {} })).toBe(
        false
      )
      expect(
        supportsLocalAgentGatewayModels({ presetId: undefined, executableOverride: '/tmp/acp', args: [], env: {} })
      ).toBe(false)
    })

    it('lists native and eligible Cherry Gateway choices for Codex with TOML filtering and TTL caching', async () => {
      const binding = seedLocalAgent('local-codex', 'Codex Agent', { presetId: 'codex' })
      seedGatewayProvider('openai', 'OpenAI')
      seedGatewayModel('openai', 'gpt-5', 'GPT-5')
      seedGatewayModel('openai', "bad'quote", 'Bad Quote Model')
      seedGatewayModel('openai', 'bad\nline', 'Bad Line Model')
      seedGatewayModel('openai', 'disabled-chat', 'Disabled Chat', { isEnabled: false })
      seedGatewayModel('openai', 'text-embedding-3-small', 'Embedding Model', { capabilities: ['embedding'] })
      seedGatewayProvider('claude-code', 'Claude Code CLI', { presetProviderId: 'claude-code' })
      seedGatewayModel('claude-code', 'sonnet', 'Agent Only Model')
      seedGatewayProvider('disabled-provider', 'Disabled Provider', { isEnabled: false })
      seedGatewayModel('disabled-provider', 'hidden', 'Hidden Model')

      fake.listLocalAgentModels.mockResolvedValue({
        models: [
          { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
          { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex' },
          { id: '   ', name: 'Blank Id' }
        ]
      })

      const page1 = await call('agent.models.list', { agentId: 'local-codex', limit: 2 })
      expect(page1.items).toEqual([
        expect.objectContaining({
          providerId: localNativeProviderId(binding.providerId),
          modelId: 'gpt-5.3-codex',
          name: 'GPT-5.3 Codex',
          providerName: 'Codex',
          source: 'local-native'
        }),
        expect.objectContaining({
          providerId: localNativeProviderId(binding.providerId),
          modelId: 'gpt-5.2-codex',
          name: 'GPT-5.2 Codex',
          providerName: 'Codex',
          source: 'local-native'
        })
      ])
      expect(page1.nextCursor).toBeTruthy()
      const page2 = await call('agent.models.list', { agentId: 'local-codex', cursor: page1.nextCursor, limit: 5 })
      expect(page2.items).toEqual([
        expect.objectContaining({
          providerId: 'openai',
          modelId: 'gpt-5',
          name: 'GPT-5',
          providerName: 'OpenAI',
          source: 'cherry'
        })
      ])
      expect(page2.nextCursor).toBeNull()

      const searched = await call('agent.models.list', { agentId: 'local-codex', search: 'codex' })
      expect(searched.items).toHaveLength(2)
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(1)
      expect(fake.listLocalAgentModels.mock.calls[0][0]).toMatchObject({
        presetId: 'codex',
        nativeModel: undefined,
        sourceModelId: undefined,
        sourceModelViaGateway: undefined
      })
    })

    it('lists native and Cherry Gateway models for Claude Code and native-only for Cursor, Antigravity, and custom ACP', async () => {
      const claudeBinding = seedLocalAgent('local-claude', 'Claude Code', { presetId: 'claude' })
      const cursorBinding = seedLocalAgent('local-cursor', 'Cursor', { presetId: 'cursor' })
      const antigravityBinding = seedLocalAgent('local-antigravity', 'Antigravity', { presetId: 'antigravity-acp' })
      const customBinding = seedLocalAgent('local-custom', 'Custom ACP', { executableOverride: '/tmp/custom-acp' })
      seedGatewayProvider('anthropic', 'Anthropic')
      seedGatewayModel('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6')

      fake.listLocalAgentModels.mockImplementation(async (cfg) => ({
        models: [{ id: `${cfg.presetId ?? 'custom'}-native`, name: 'Native Choice' }]
      }))

      const claudeList = await call('agent.models.list', { agentId: 'local-claude' })
      expect(claudeList.items).toEqual([
        expect.objectContaining({
          providerId: localNativeProviderId(claudeBinding.providerId),
          modelId: 'claude-native',
          name: 'Native Choice',
          providerName: 'Claude Code',
          source: 'local-native'
        }),
        expect.objectContaining({
          providerId: 'anthropic',
          modelId: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          providerName: 'Anthropic',
          source: 'cherry'
        })
      ])

      for (const [id, binding, expectedModelId] of [
        ['local-cursor', cursorBinding, 'cursor-native'],
        ['local-antigravity', antigravityBinding, 'antigravity-acp-native'],
        ['local-custom', customBinding, 'custom-native']
      ] as const) {
        const res = await call('agent.models.list', { agentId: id })
        expect(
          res.items.map((item: { providerId: string; modelId: string }) => [item.providerId, item.modelId])
        ).toEqual([[localNativeProviderId(binding.providerId), expectedModelId]])
      }
    })

    it('keeps Cherry Cloud Auto out of Local Agent gateway choices', async () => {
      seedLocalAgent('local-claude-auto', 'Claude Code', { presetId: 'claude' })
      seedGatewayProvider(CHERRY_CLOUD_PROVIDER_ID, 'Cherry Cloud')
      seedGatewayModel(CHERRY_CLOUD_PROVIDER_ID, 'cloud-pro', 'Cloud Pro')
      seedGatewayModel(CHERRY_CLOUD_PROVIDER_ID, 'auto', 'Default')
      fake.cloud.receipt = {
        models: {
          freshness: 'fresh',
          observedRevision: 1,
          value: {
            availableModelIds: {
              agent: [`${CHERRY_CLOUD_PROVIDER_ID}::cloud-pro`, CHERRY_CLOUD_AUTO_MODEL_ID],
              general: []
            },
            quotaExhaustedModelIds: []
          }
        }
      }
      fake.listLocalAgentModels.mockResolvedValue({ models: [] })
      modelRouterRegistry.clearForTest()
      modelRouterRegistry.register({
        modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
        agentConversationId: (sessionId: string) => sessionId,
        route: async () => {
          throw new Error('unused')
        }
      })

      const list = await call('agent.models.list', { agentId: 'local-claude-auto' })
      expect(
        list.items.map((item: { providerId: string; modelId: string }) => [item.providerId, item.modelId])
      ).toEqual([[CHERRY_CLOUD_PROVIDER_ID, 'cloud-pro']])
    })

    it('suppresses ACP current-only or empty native catalogs and isolates DSH synthetic gateway routes', async () => {
      seedLocalAgent('local-acp-current-only', 'Current Only', { presetId: 'openclaw' })
      seedLocalAgent('local-codex-fail', 'Codex Failing Probe', { presetId: 'codex' })
      const dshBinding = seedLocalAgent('local-dsh', 'DeepSeek Harness', {
        presetId: CodeCli.DEEPSEEK_HARNESS,
        args: ['--profile', 'acp']
      })
      seedLocalAgent('local-disabled', 'Disabled Agent', { presetId: 'codex', enabled: false })
      seedGatewayProvider('openai', 'OpenAI')
      seedGatewayModel('openai', 'gpt-5', 'GPT-5')

      fake.listLocalAgentModels.mockResolvedValueOnce({
        models: [{ id: 'only-current', name: 'Only Current' }],
        activeModel: { id: 'only-current' }
      })
      expect((await call('agent.models.list', { agentId: 'local-acp-current-only' })).items).toEqual([])

      fake.listLocalAgentModels.mockRejectedValueOnce(new Error('probe timed out'))
      const codexFallback = await call('agent.models.list', { agentId: 'local-codex-fail' })
      expect(codexFallback.items).toEqual([
        expect.objectContaining({
          providerId: 'openai',
          modelId: 'gpt-5',
          name: 'GPT-5',
          providerName: 'OpenAI',
          source: 'cherry'
        })
      ])

      fake.listLocalAgentModels.mockResolvedValueOnce({
        models: [
          { id: JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, 'openai:gpt-5']), name: 'Synthetic Gateway' },
          { id: '["deepseek","deepseek-chat"]', name: 'DeepSeek Chat' },
          { id: '["deepseek","deepseek-reasoner"]', name: 'DeepSeek Reasoner' }
        ],
        activeModel: { id: '["deepseek","deepseek-chat"]' }
      })
      const dshModels = await call('agent.models.list', { agentId: 'local-dsh' })
      expect(dshModels.items).toEqual([
        expect.objectContaining({
          providerId: localNativeProviderId(dshBinding.providerId),
          modelId: '["deepseek","deepseek-chat"]',
          name: 'DeepSeek Chat',
          providerName: 'DeepSeek Harness',
          source: 'local-native'
        }),
        expect.objectContaining({
          providerId: localNativeProviderId(dshBinding.providerId),
          modelId: '["deepseek","deepseek-reasoner"]',
          name: 'DeepSeek Reasoner',
          providerName: 'DeepSeek Harness',
          source: 'local-native'
        }),
        expect.objectContaining({
          providerId: 'openai',
          modelId: 'gpt-5',
          name: 'GPT-5',
          providerName: 'OpenAI',
          source: 'cherry'
        })
      ])

      const probeCallsBeforeDisabled = fake.listLocalAgentModels.mock.calls.length
      expect((await call('agent.models.list', { agentId: 'local-disabled' })).items).toEqual([])
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(probeCallsBeforeDisabled)
    })

    it('reports configured Local Agent defaults in agent.agents.list', async () => {
      const nativeBinding = seedLocalAgent('local-default-native', 'Native Default', {
        presetId: 'codex',
        nativeModel: 'gpt-5.3-codex'
      })
      seedGatewayProvider('openai', 'OpenAI')
      seedGatewayModel('openai', 'gpt-5', 'GPT 5 Display')
      seedLocalAgent('local-default-gateway', 'Gateway Default', {
        presetId: 'codex',
        sourceModelViaGateway: true,
        sourceModelId: 'openai::gpt-5'
      })
      seedLocalAgent('local-default-follow', 'Follow CLI', { presetId: 'codex' })
      seedLocalAgent('local-default-disabled', 'Disabled CLI', {
        presetId: 'codex',
        enabled: false,
        nativeModel: 'hidden'
      })

      const listed = await call('agent.agents.list', {})
      const byId = new Map(listed.items.map((item: { agentId: string; model: unknown }) => [item.agentId, item.model]))
      expect(byId.get('local-default-native')).toEqual({
        providerId: localNativeProviderId(nativeBinding.providerId),
        modelId: 'gpt-5.3-codex',
        name: 'gpt-5.3-codex',
        source: 'local-native',
        iconModelId: 'gpt-5.3-codex',
        providerIconHint: 'openai-codex'
      })
      expect(byId.get('local-default-gateway')).toEqual({
        providerId: 'openai',
        modelId: 'gpt-5',
        name: 'GPT 5 Display',
        source: 'cherry',
        iconModelId: 'gpt-5',
        providerIconHint: 'openai'
      })
      expect(byId.get('local-default-follow')).toBeNull()
      expect(byId.get('local-default-disabled')).toBeNull()
    })

    it('reports managed DeepSeek Harness gateway preferences in agent.agents.list unless overridden', async () => {
      seedGatewayProvider('openai', 'OpenAI')
      seedGatewayModel('openai', 'gpt-5', 'GPT 5 Display')
      seedLocalAgent('dsh-managed', 'DSH Managed', { presetId: CodeCli.DEEPSEEK_HARNESS })
      const dshNativeBinding = seedLocalAgent('dsh-native', 'DSH Native', {
        presetId: CodeCli.DEEPSEEK_HARNESS,
        nativeModel: '["deepseek","deepseek-chat"]'
      })
      seedLocalAgent('dsh-custom-home', 'DSH Custom Home', {
        presetId: CodeCli.DEEPSEEK_HARNESS,
        env: { DSH_HOME: '/tmp/custom-dsh' }
      })

      try {
        MockMainPreferenceServiceUtils.setPreferenceValue('feature.code_cli.configs', {
          [CodeCli.DEEPSEEK_HARNESS]: {
            current: CLI_API_GATEWAY_PROVIDER_ID,
            providers: {
              [CLI_API_GATEWAY_PROVIDER_ID]: { modelId: 'openai::gpt-5', config: { agentPreset: 'code' } }
            }
          }
        })

        const listed = await call('agent.agents.list', {})
        const byId = new Map(
          listed.items.map((item: { agentId: string; model: unknown }) => [item.agentId, item.model])
        )
        expect(byId.get('dsh-managed')).toEqual({
          providerId: 'openai',
          modelId: 'gpt-5',
          name: 'GPT 5 Display',
          source: 'cherry',
          iconModelId: 'gpt-5',
          providerIconHint: 'openai'
        })
        expect(byId.get('dsh-native')).toEqual({
          providerId: localNativeProviderId(dshNativeBinding.providerId),
          modelId: '["deepseek","deepseek-chat"]',
          name: '["deepseek","deepseek-chat"]',
          source: 'local-native',
          iconModelId: '["deepseek","deepseek-chat"]',
          providerIconHint: CodeCli.DEEPSEEK_HARNESS
        })
        expect(byId.get('dsh-custom-home')).toBeNull()
      } finally {
        MockMainPreferenceServiceUtils.resetMocks()
      }
    })

    it('validates and persists per-session native and gateway choices while isolating Agent defaults and replays', async () => {
      const codex = seedLocalAgent('local-create-codex', 'Codex', { presetId: 'codex', nativeModel: 'gpt-5.1-codex' })
      seedLocalAgent('local-create-cursor', 'Cursor', { presetId: 'cursor' })
      seedGatewayProvider('openai', 'OpenAI')
      seedGatewayModel('openai', 'gpt-5', 'GPT-5')
      seedGatewayProvider(CHERRY_CLOUD_PROVIDER_ID, 'Cherry Cloud')
      seedGatewayModel(CHERRY_CLOUD_PROVIDER_ID, 'cloud-pro', 'Cloud Pro')
      const cloudId = `${CHERRY_CLOUD_PROVIDER_ID}::cloud-pro`
      fake.cloud.receipt = {
        models: {
          freshness: 'fresh',
          observedRevision: 1,
          value: { availableModelIds: { agent: [cloudId], general: [] }, quotaExhaustedModelIds: [] }
        }
      }

      // 1. Omitted model does not probe CLI and leaves localModel null.
      const followReceipt = await call('agent.sessions.create', {
        commandId: randomUUID(),
        agentId: 'local-create-codex',
        workspace: { kind: 'system' as const }
      })
      expect(followReceipt.status).toBe('applied')
      expect(fake.listLocalAgentModels).not.toHaveBeenCalled()
      expect(agentSessionService.getLocalModel(followReceipt.sessionId)).toBeUndefined()

      // 2. Warm list cache, then verify creation bypasses the cache via fresh probe and leaves binding untouched.
      fake.listLocalAgentModels.mockResolvedValue({
        models: [
          { id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' },
          { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }
        ]
      })
      await call('agent.models.list', { agentId: 'local-create-codex' })
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(1)

      const nativeCmd = {
        commandId: randomUUID(),
        agentId: 'local-create-codex',
        workspace: { kind: 'system' as const },
        model: { providerId: localNativeProviderId(codex.providerId), modelId: 'gpt-5.3-codex' }
      }
      const nativeReceipt = await call('agent.sessions.create', nativeCmd)
      expect(nativeReceipt.status).toBe('applied')
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(2)
      expect(agentSessionService.getLocalModel(nativeReceipt.sessionId)).toEqual({
        kind: 'native',
        modelId: 'gpt-5.3-codex'
      })
      expect(agentSessionService.getById(nativeReceipt.sessionId).model).toBeNull()
      expect(agentProviderService.getBinding('local-create-codex')?.nativeModel).toBe('gpt-5.1-codex')

      // 3. Replay returns the recorded receipt even after the native model disappears.
      fake.listLocalAgentModels.mockResolvedValue({ models: [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }] })
      expect(await call('agent.sessions.create', nativeCmd)).toEqual(nativeReceipt)
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(2)

      // 4. Stale native choice must reject with MODEL_UNAVAILABLE.
      const staleNative = await call('agent.sessions.create', {
        ...nativeCmd,
        commandId: randomUUID()
      })
      expect(staleNative).toMatchObject({ status: 'rejected', error: { reason: 'MODEL_UNAVAILABLE' } })
      expect(await call('agent.sessions.create', { ...nativeCmd, commandId: staleNative.commandId })).toEqual(
        staleNative
      )

      // 5. Fingerprint race during probe (TOCTOU) must also reject inside the SQLite transaction.
      fake.listLocalAgentModels.mockImplementationOnce(async () => {
        agentProviderService.setBindingTx(dbh.db, 'local-create-codex', {
          account: { methodId: 'oauth', accountId: 'changed-during-probe' }
        })
        return { models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }] }
      })
      expect(
        await call('agent.sessions.create', {
          commandId: randomUUID(),
          agentId: 'local-create-codex',
          workspace: { kind: 'system' as const },
          model: { providerId: localNativeProviderId(codex.providerId), modelId: 'gpt-5.3-codex' }
        })
      ).toMatchObject({ status: 'rejected', error: { reason: 'MODEL_UNAVAILABLE' } })

      // 6. Valid Cherry Gateway selection persists cleanly without altering Agent default.
      const gatewayReceipt = await call('agent.sessions.create', {
        commandId: randomUUID(),
        agentId: 'local-create-codex',
        workspace: { kind: 'system' as const },
        model: { providerId: 'openai', modelId: 'gpt-5' }
      })
      expect(gatewayReceipt.status).toBe('applied')
      expect(agentSessionService.getLocalModel(gatewayReceipt.sessionId)).toEqual({
        kind: 'cherry',
        modelId: 'openai::gpt-5'
      })
      expect(agentProviderService.getBinding('local-create-codex')?.sourceModelViaGateway).toBeUndefined()

      // 7. Non-gateway Local Agent rejects Cherry Gateway models.
      expect(
        await call('agent.sessions.create', {
          commandId: randomUUID(),
          agentId: 'local-create-cursor',
          workspace: { kind: 'system' as const },
          model: { providerId: 'openai', modelId: 'gpt-5' }
        })
      ).toMatchObject({ status: 'rejected', error: { reason: 'MODEL_UNAVAILABLE' } })

      // 8. Cloud refresh failure rejects Cherry Cloud model for Local Agent.
      fake.cloud.syncEntitledModelsIfStale.mockRejectedValueOnce(new Error('offline'))
      expect(
        await call('agent.sessions.create', {
          commandId: randomUUID(),
          agentId: 'local-create-codex',
          workspace: { kind: 'system' as const },
          model: { providerId: CHERRY_CLOUD_PROVIDER_ID, modelId: 'cloud-pro' }
        })
      ).toMatchObject({ status: 'rejected', error: { reason: 'MODEL_UNAVAILABLE' } })

      // 9. Non-local Agent rejects synthetic local-agent provider IDs.
      expect(
        await call('agent.sessions.create', {
          commandId: randomUUID(),
          agentId: 'agent-1',
          workspace: { kind: 'system' as const },
          model: { providerId: localNativeProviderId(codex.providerId), modelId: 'gpt-5.3-codex' }
        })
      ).toMatchObject({ status: 'rejected', error: { reason: 'MODEL_UNAVAILABLE' } })

      // 10. Disabled Local Agent rejects even when model choice is passed.
      agentService.updateAgent('local-create-codex', { localRuntime: { enabled: false } })
      expect(
        await call('agent.sessions.create', {
          commandId: randomUUID(),
          agentId: 'local-create-codex',
          workspace: { kind: 'system' as const },
          model: { providerId: 'openai', modelId: 'gpt-5' }
        })
      ).toMatchObject({ status: 'rejected', error: { reason: 'MODEL_UNAVAILABLE' } })
    })

    it('evicts cached native catalog when bypassCache create probe fails', async () => {
      const codex = seedLocalAgent('local-evict-codex', 'Codex', { presetId: 'codex', nativeModel: 'gpt-5.1-codex' })
      fake.listLocalAgentModels.mockResolvedValueOnce({
        models: [
          { id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' },
          { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }
        ]
      })

      const listed = await call('agent.models.list', { agentId: 'local-evict-codex' })
      expect(listed.items.map((item: { modelId: string }) => item.modelId)).toContain('gpt-5.3-codex')
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(1)

      fake.listLocalAgentModels.mockRejectedValueOnce(new Error('probe offline'))
      expect(
        await call('agent.sessions.create', {
          commandId: randomUUID(),
          agentId: 'local-evict-codex',
          workspace: { kind: 'system' as const },
          model: { providerId: localNativeProviderId(codex.providerId), modelId: 'gpt-5.3-codex' }
        })
      ).toMatchObject({ status: 'rejected', error: { reason: 'MODEL_UNAVAILABLE' } })
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(2)

      fake.listLocalAgentModels.mockResolvedValueOnce({
        models: [{ id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex' }]
      })
      const relisted = await call('agent.models.list', { agentId: 'local-evict-codex' })
      expect(fake.listLocalAgentModels).toHaveBeenCalledTimes(3)
      expect(relisted.items.map((item: { modelId: string }) => item.modelId)).toContain('gpt-5.4-codex')
      expect(relisted.items.map((item: { modelId: string }) => item.modelId)).not.toContain('gpt-5.3-codex')
    })
  })

  it('normalizes oversized Gemini/LiteLLM toolCallId values consistently across live chunks, v0.1.0 replay, approvals, and persisted reload', async () => {
    mockMainLoggerService.error.mockClear()
    const cases = [
      { rawId: 'toolu_01ClaudeShort', approvalId: 'ap-short' },
      { rawId: 'b'.repeat(240) },
      { rawId: 'g'.repeat(257) },
      { rawId: 's'.repeat(3811), approvalId: 'ap-3811' },
      { rawId: 't'.repeat(18120) }
    ]
    const answerId = randomUUID()
    const journal = hub.journal(sessionId)
    const initialEpoch = journal.epoch
    await journal.startRun('run tools', 'agent-1', () => {})

    const checkpoint = journal.capture()
    const currentBase = installAgentCheckpoint(checkpoint.descriptor, checkpoint.pages, {}, integrity)
    if (!currentBase.ok) throw new Error(currentBase.reason)
    const legacyBase = installLegacyCheckpoint(
      JSON.parse(JSON.stringify(checkpoint.descriptor)),
      checkpoint.pages.map((page) => legacyPageSchema.parse(JSON.parse(JSON.stringify(page)))),
      Object.fromEntries(checkpoint.content),
      integrity
    )
    if (!legacyBase.ok) throw new Error(legacyBase.reason)

    const liveListeners = fake.streams.get(`agent-session:${sessionId}`) ?? []
    expect(liveListeners.length).toBeGreaterThan(0)
    for (const item of cases) {
      emit({ type: 'tool-input-start', toolCallId: item.rawId, toolName: 'search' }, answerId)
      emit({ type: 'tool-input-delta', toolCallId: item.rawId, inputTextDelta: '{"q":' }, answerId)
      emit({ type: 'tool-input-delta', toolCallId: item.rawId, inputTextDelta: '"hi"}' }, answerId)
      emit({ type: 'tool-input-available', toolCallId: item.rawId, toolName: 'search', input: { q: 'hi' } }, answerId)
      if (item.approvalId) {
        emit({ type: 'tool-approval-request', approvalId: item.approvalId, toolCallId: item.rawId }, answerId)
        expect(journal.projection.interactions[item.approvalId]).toMatchObject({
          status: 'pending',
          toolCallId: wireToolCallId(item.rawId)
        })
        for (const listener of liveListeners) listener.onApprovalResolved?.(item.approvalId, item.rawId, true)
        expect(journal.projection.interactions[item.approvalId]).toMatchObject({
          status: 'approved',
          toolCallId: wireToolCallId(item.rawId)
        })
      }
      emit({ type: 'tool-output-available', toolCallId: item.rawId, output: { ok: true } }, answerId)
    }
    await settleDeltas()

    expect(journal.epoch).toBe(initialEpoch)
    const rejectionLogs = mockMainLoggerService.error.mock.calls.filter(
      (call) => call[0] === 'Remote journal rejected its own event; starting a new epoch'
    )
    expect(rejectionLogs).toEqual([])

    let currentProjection = currentBase.projection
    let legacyProjection = legacyBase.projection
    while (Number(currentProjection.cursor.seq) < Number(journal.cursor.seq)) {
      const events = journal.eventsAfter(Number(currentProjection.cursor.seq), 12_000)
      expect(events.length).toBeGreaterThan(0)
      const batch: AgentEventBatch = {
        subscriptionId: 'test',
        sessionId,
        streamEpoch: journal.epoch,
        events
      }
      const appliedCurrent = applyAgentEvents(currentProjection, batch, {}, integrity)
      if (!appliedCurrent.ok) throw new Error(`Current reducer rejected batch: ${appliedCurrent.reason}`)
      currentProjection = appliedCurrent.projection

      const legacyBatch = legacyBatchSchema.parse(JSON.parse(JSON.stringify(batch)))
      const appliedLegacy = applyLegacyEvents(legacyProjection, legacyBatch, {}, integrity)
      if (!appliedLegacy.ok) throw new Error(`Legacy reducer rejected batch: ${appliedLegacy.reason}`)
      legacyProjection = appliedLegacy.projection
    }

    for (const item of cases) {
      const expectedCallId = wireToolCallId(item.rawId)
      const inputPart = currentProjection.parts[wireToolPartId(answerId, item.rawId, 'in')]
      const outputPart = currentProjection.parts[wireToolPartId(answerId, item.rawId, 'out')]
      expect(inputPart).toMatchObject({ kind: 'tool-input', toolCallId: expectedCallId })
      expect(outputPart).toMatchObject({ kind: 'tool-output', toolCallId: expectedCallId })
      if (item.approvalId) {
        expect(currentProjection.interactions[item.approvalId]).toMatchObject({
          status: 'approved',
          toolCallId: expectedCallId
        })
      }
    }

    await finish(
      answerId,
      cases.map((item) => ({
        type: 'dynamic-tool',
        toolName: 'search',
        toolCallId: item.rawId,
        state: 'output-available',
        input: { q: 'hi' },
        output: { ok: true },
        ...(item.approvalId ? { approval: { id: item.approvalId, approved: true } } : {})
      }))
    )
    await settleDeltas()

    // Reload from a fresh journal/epoch to verify persisted queries and cross-epoch stability.
    hub.evictSession(sessionId)
    const { session } = await call('agent.sessions.get', { sessionId })
    const messagesPage = await call('agent.messages.list', {
      sessionId,
      historyRevision: session.historyRevision
    })
    const persistedMessage = messagesPage.items.find((item: { messageId: string }) => item.messageId === answerId)
    expect(persistedMessage).toBeDefined()

    const partsPage = await call('agent.parts.list', {
      sessionId,
      messageId: answerId,
      messageRevision: persistedMessage.revision
    })
    for (const item of cases) {
      const expectedCallId = wireToolCallId(item.rawId)
      const matching = partsPage.items.filter(
        (part: { kind: string; toolCallId?: string }) => part.toolCallId === expectedCallId
      )
      expect(matching.map((part: { kind: string }) => part.kind).sort()).toEqual(['tool-input', 'tool-output'])
    }
    expect(partsPage.items.some((part: { toolCallId?: string }) => part.toolCallId === 'toolu_01ClaudeShort')).toBe(
      true
    )

    const interactionsPage = await call('agent.interactions.list', { sessionId })
    for (const item of cases.filter((entry) => entry.approvalId)) {
      expect(
        interactionsPage.items.find(
          (interaction: { interactionId: string }) => interaction.interactionId === item.approvalId
        )
      ).toMatchObject({
        interactionId: item.approvalId,
        toolCallId: wireToolCallId(item.rawId),
        status: 'approved'
      })
    }
  })

  it('logs the JSON-RPC method name and error cause when a RemoteConnection RPC handler throws unexpectedly', async () => {
    mockMainLoggerService.warn.mockClear()
    const cause = new Error('unexpected parts failure')
    const spy = vi.spyOn(agentSessionMessageService, 'getSessionMessage').mockImplementationOnce(() => {
      throw cause
    })
    try {
      const response = (await connection.rpc.receive(
        {
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'agent.parts.list',
          params: { sessionId, messageId: 'missing-message', messageRevision: '1' }
        },
        undefined
      )) as { error?: { code: number; message: string } }
      expect(response.error).toMatchObject({ code: -32603, message: 'Internal error' })
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Remote RPC handler failed',
        expect.objectContaining({
          method: 'agent.parts.list',
          detail: expect.stringContaining('agent.parts.list'),
          error: cause
        })
      )
    } finally {
      spy.mockRestore()
    }
  })
})
