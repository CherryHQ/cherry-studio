import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { PluginError, PluginErrorCode, type StandardSchemaV1 } from '@cherrystudio/plugin-sdk'
import {
  createPluginApi,
  type HostApiContract,
  type HostApiTransport,
  type HostOperation,
  type ServerPluginApi,
  type WorkspaceEnvironmentProgress
} from '@cherrystudio/plugin-sdk/api'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { type AgentWorkspaceProvisioner, agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import '@data/services/AgentSessionMessageService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'

import { createHostApiIpcDispatcher } from '../ipcTransport'
import { createHostApiRuntime, defineHostOperation, type HostDomainRouter } from '../runtime'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

describe('Host API runtime, transports, and domain parity', () => {
  const dbh = setupTestDatabase()
  let registry: PluginRegistryService
  let tempDirs: string[]
  let destroyed: Emitter<{ id: string }>
  let pooled: Emitter<{ id: string }>
  let reset: Emitter<{ id: string }>
  let dispatchCommand: ReturnType<typeof vi.fn>
  let abortAndDrain: ReturnType<typeof vi.fn>
  let sharedCache: Map<string, unknown>
  let sentProgress: Array<{ windowId: string; event: string; payload: { callId: string; progress: unknown } }>
  let progressListeners: Set<(payload: { callId: string; progress: unknown }) => void>

  beforeEach(async () => {
    BaseService.resetInstances()
    tempDirs = []
    destroyed = new Emitter<{ id: string }>()
    pooled = new Emitter<{ id: string }>()
    reset = new Emitter<{ id: string }>()
    sharedCache = new Map()
    sentProgress = []
    progressListeners = new Set()
    dispatchCommand = vi.fn(async () => ({ mode: 'started' as const }))
    abortAndDrain = vi.fn(async () => undefined)

    registry = new PluginRegistryService()
    const storage = new AgentWorkspaceStorageService()

    MockApplicationUtils.setService('PluginRegistryService', registry)
    MockApplicationUtils.setService('AgentWorkspaceStorageService', storage)
    MockApplicationUtils.setService('AiStreamManager', { dispatchCommand, abortAndDrain })
    MockApplicationUtils.setService('CacheService', {
      getShared: (key: string) => sharedCache.get(key),
      setShared: (key: string, value: unknown) => {
        sharedCache.set(key, value)
      }
    })
    MockApplicationUtils.setService('WindowManager', {
      getWindow: (id: string) => ({ id, isDestroyed: () => false }),
      onWindowDestroyed: destroyed.event,
      onWindowRendererReset: reset.event,
      onWindowReleasedToPool: pooled.event,
      broadcast: vi.fn()
    })
    MockApplicationUtils.setService('IpcApiService', {
      send: (windowId: string, event: string, payload: { callId: string; progress: unknown }) => {
        sentProgress.push({ windowId, event, payload })
        if (event === 'plugin.host.progress') {
          for (const listener of [...progressListeners]) listener(payload)
        }
      },
      broadcast: vi.fn()
    })

    dbh.db
      .insert(agentTable)
      .values([
        {
          id: 'agent-1',
          name: 'Assistant',
          type: 'claude-code',
          instructions: '',
          model: null,
          orderKey: 'a0'
        },
        {
          id: 'local-disabled',
          name: 'Disabled Local',
          type: 'local',
          instructions: '',
          model: null,
          orderKey: 'a1'
        }
      ])
      .run()
  })

  afterEach(async () => {
    await registry._doDestroy()
    destroyed.dispose()
    pooled.dispose()
    BaseService.resetInstances()
    MockApplicationUtils.resetServices()
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function createIpcClient(senderId: string, pluginId: string): HostApiTransport<HostApiContract> {
    const { generation } = registry.getRuntime(pluginId)
    let seq = 0
    return {
      async call(operationPath, input, options?) {
        const signal = options?.signal
        if (signal?.aborted) {
          throw new PluginError(PluginErrorCode.CANCELLED, 'Aborted before dispatch', { outcome: 'not-dispatched' })
        }
        const callId = `${senderId}-call-${++seq}`
        let done = false
        const listener = (event: { callId: string; progress: unknown }) => {
          if (done || event.callId !== callId) return
          options?.onProgress?.(event.progress as never)
        }
        if (options?.onProgress) progressListeners.add(listener)
        const onAbort = () => {
          void pluginHandlers['plugin.host.cancel']({ callId }, { senderId })
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          const response = await pluginHandlers['plugin.host.call'](
            {
              caller: { kind: 'plugin', pluginId, generation },
              path: [...operationPath],
              input,
              callId
            },
            { senderId }
          )
          if (response.ok) return response.data as never
          throw PluginError.fromJSON(response.error)
        } finally {
          done = true
          progressListeners.delete(listener)
          signal?.removeEventListener('abort', onAbort)
        }
      }
    }
  }

  it('checks the current grant for both server and renderer calls before creating a workspace', async () => {
    let api!: ServerPluginApi
    const id = 'cherry.fixture'
    const plugin = defineServerPlugin({
      id,
      setup(ctx) {
        api = ctx.api
      }
    })
    const granted = new Set<string>()
    const prepared = await registry.preparePlugin(plugin, 4, new AbortController().signal, undefined, undefined, {
      hook: () => 'allowed',
      allows: (operation) => granted.has(operation)
    })
    prepared.publish(new Map())
    const ipc = createIpcClient('win-1', id)
    const path = makeTempDir('restricted-')
    const list = () => ipc.call(['workspace', 'list'], undefined)
    granted.add('workspace.list')
    await expect(api.workspace.register(path)).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })
    await expect(ipc.call(['workspace', 'register'], { path })).rejects.toMatchObject({
      code: PluginErrorCode.PERMISSION_DENIED
    })
    expect(await list()).toEqual([])
    granted.add('workspace.register')
    await api.workspace.register(path, 'Fixture')
    granted.delete('workspace.register')
    await expect(api.workspace.register(makeTempDir('revoked-'))).rejects.toMatchObject({
      code: PluginErrorCode.PERMISSION_DENIED
    })
    expect(await list()).toHaveLength(1)
    await prepared.dispose()
    await expect(list()).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })
    await expect(api.workspace.register(path)).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
  })

  it('supports adding a new host domain without modifying runtime or transports', async () => {
    type NotesDomainContract = {
      readonly read: HostOperation<{ readonly id: string }, { readonly title: string; readonly mode: string }>
      readonly sync: HostOperation<{ readonly id: string }, { readonly ok: true }, { readonly step: string }>
    }

    const notesRouter: HostDomainRouter<{ readonly notes: NotesDomainContract }> = {
      notes: {
        read: defineHostOperation<NotesDomainContract['read']>({
          input: z.strictObject({ id: z.string().min(1) }),
          handler: ({ id }, ctx) => ({ title: `Note:${id}`, mode: ctx.interaction.kind })
        }),
        sync: defineHostOperation<NotesDomainContract['sync']>({
          input: z.strictObject({ id: z.string().min(1) }),
          handler: async (_input, ctx) => {
            ctx.onProgress({ step: 'fetching' })
            return { ok: true }
          }
        })
      }
    }

    const runtime = createHostApiRuntime<{ readonly notes: NotesDomainContract }>(notesRouter)
    const ipc = createHostApiIpcDispatcher(runtime)
    const local = runtime.createLocalTransport({
      caller: { kind: 'plugin', pluginId: 'fixture.notes', generation: 1 },
      interaction: { kind: 'headless' },
      lifetime: new AbortController().signal
    })

    await expect(local.call(['notes', 'read'], { id: 'n1' })).resolves.toEqual({
      title: 'Note:n1',
      mode: 'headless'
    })

    const progressEvents: unknown[] = []
    const wire = await ipc.dispatch(
      { caller: { kind: 'host' }, path: ['notes', 'sync'], input: { id: 'n1' }, callId: 'c1' },
      {
        senderId: 'win-1',
        signal: new AbortController().signal,
        resolvePluginCaller: () => ({ ok: false, error: new PluginError(PluginErrorCode.PERMISSION_DENIED) }),
        sendProgress: (_callId, progress) => progressEvents.push(progress)
      }
    )
    expect(wire).toEqual({ ok: true, data: { ok: true } })
    expect(progressEvents).toEqual([{ step: 'fetching' }])
  })

  it('rejects undeclared paths, prototype segments, non-leaf paths, and invalid inputs at runtime', async () => {
    const sender = { senderId: 'win-1' }
    await expect(
      pluginHandlers['plugin.host.call'](
        { caller: { kind: 'host' }, path: ['agent', 'unknown'], input: undefined, callId: 'u1' },
        sender
      )
    ).resolves.toMatchObject({ ok: false, error: { code: PluginErrorCode.NOT_FOUND, outcome: 'not-dispatched' } })

    await expect(
      pluginHandlers['plugin.host.call'](
        { caller: { kind: 'host' }, path: ['agent', 'sessions'], input: undefined, callId: 'u2' },
        sender
      )
    ).resolves.toMatchObject({ ok: false, error: { code: PluginErrorCode.NOT_FOUND, outcome: 'not-dispatched' } })

    await expect(
      pluginHandlers['plugin.host.call'](
        { caller: { kind: 'host' }, path: ['__proto__', 'toString'], input: undefined, callId: 'u3' },
        sender
      )
    ).resolves.toMatchObject({ ok: false, error: { code: PluginErrorCode.NOT_FOUND, outcome: 'not-dispatched' } })

    await expect(
      pluginHandlers['plugin.host.call'](
        {
          caller: { kind: 'host' },
          path: ['agent', 'sessions', 'create'],
          input: { agentId: 'agent-1', name: 'Bad', provisioner: { pluginId: 'p', provisionerId: 'x', options: {} } },
          callId: 'u4'
        },
        sender
      )
    ).resolves.toMatchObject({ ok: false, error: { code: PluginErrorCode.INVALID_ARGUMENT } })
  })

  it('enforces server and renderer parity against the same Main domain logic while preserving headless vs window interaction', async () => {
    let serverApi!: ServerPluginApi
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.parity',
        setup(ctx) {
          serverApi = ctx.api
        }
      })
    )
    const rendererLifetime = new AbortController()
    const rendererApi = createPluginApi(createIpcClient('win-main', 'fixture.parity'), rendererLifetime.signal)

    // agent.list returns identical selectable agents
    const serverAgents = await serverApi.agent.list()
    const rendererAgents = await rendererApi.agent.list()
    expect(serverAgents).toEqual([{ id: 'agent-1', name: 'Assistant', model: null }])
    expect(rendererAgents).toEqual(serverAgents)

    // workspace.register & workspace.list share the exact same storage and summary whitelist
    const repoDir = makeTempDir('host-api-repo-')
    const registered = await serverApi.workspace.register(repoDir, 'Demo Repo')
    expect(registered).toEqual({ id: expect.any(String), name: 'Demo Repo', path: repoDir, icon: null })
    expect(await rendererApi.workspace.list()).toEqual([registered])
    expect(await serverApi.workspace.list()).toEqual([registered])

    const iconRepoDir = makeTempDir('host-api-repo-icon-')
    const registeredWithIcon = await serverApi.workspace.register(iconRepoDir, 'Icon Repo', 'lucide:rocket')
    expect(registeredWithIcon).toEqual({
      id: expect.any(String),
      name: 'Icon Repo',
      path: iconRepoDir,
      icon: 'lucide:rocket'
    })
    expect(await rendererApi.workspace.list()).toEqual([registeredWithIcon, registered])
    expect(await serverApi.workspace.list()).toEqual([registeredWithIcon, registered])

    // agent.sessions.create & get return identical summaries on both sides
    const serverSession = await serverApi.agent.sessions.create({
      agentId: 'agent-1',
      name: 'Server Session',
      workspaceId: registered.id
    })
    const rendererSession = await rendererApi.agent.sessions.create({
      agentId: 'agent-1',
      name: 'Renderer Session',
      workspaceId: registered.id
    })
    expect(await rendererApi.agent.sessions.get(serverSession.id)).toEqual(serverSession)
    expect(await serverApi.agent.sessions.get(rendererSession.id)).toEqual(rendererSession)
    expect(await serverApi.agent.sessions.get('missing-session')).toBeNull()
    expect(await rendererApi.agent.sessions.get('missing-session')).toBeNull()

    // Background sessions are rejected consistently by both sides
    const now = Date.now()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'bg-session',
        agentId: 'agent-1',
        name: 'Background',
        type: 'background',
        workspaceId: registered.id,
        orderKey: 'a0',
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now
      })
      .run()
    expect(await serverApi.agent.sessions.get('bg-session')).toBeNull()
    expect(await rendererApi.agent.sessions.get('bg-session')).toBeNull()
    await expect(serverApi.agent.turns.submit('bg-session', 'hi')).rejects.toMatchObject({
      code: PluginErrorCode.NOT_FOUND
    })
    await expect(rendererApi.agent.turns.submit('bg-session', 'hi')).rejects.toMatchObject({
      code: PluginErrorCode.NOT_FOUND
    })

    // turns.submit binds headless: true for server and interactionWindowId for renderer
    dispatchCommand.mockResolvedValueOnce({ mode: 'started' }).mockResolvedValueOnce({ mode: 'blocked' })
    await expect(
      serverApi.agent.turns.submit(serverSession.id, 'Run headless', [{ id: 'p', content: 'ctx' }])
    ).resolves.toBe(true)
    await expect(rendererApi.agent.turns.submit(rendererSession.id, 'Run interactive')).resolves.toBe(false)
    expect(dispatchCommand).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        trigger: 'submit-message',
        topicId: `agent-session:${serverSession.id}`,
        headless: true
      })
    )
    expect(dispatchCommand.mock.calls[0][0]).not.toHaveProperty('interactionWindowId')
    expect(dispatchCommand).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        trigger: 'submit-message',
        topicId: `agent-session:${rendererSession.id}`,
        interactionWindowId: 'win-main'
      })
    )
    expect(dispatchCommand.mock.calls[1][0]).not.toHaveProperty('headless')

    // turns.cancel resolves Main's live stream topic for both sides
    sharedCache.set(
      AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(rendererSession.id),
      `agent-session:${rendererSession.id}/context/live`
    )
    await rendererApi.agent.turns.cancel(rendererSession.id)
    expect(abortAndDrain).toHaveBeenCalledWith(`agent-session:${rendererSession.id}/context/live`, 'user-requested')

    // Deactivating the plugin does NOT cancel an already-accepted turn
    abortAndDrain.mockClear()
    await registry.deactivatePlugin('fixture.parity')
    expect(abortAndDrain).not.toHaveBeenCalled()
    await expect(serverApi.agent.list()).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    await expect(rendererApi.agent.list()).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
  })

  it('rejects a client captured before the same plugin was reactivated', async () => {
    const id = 'fixture.generation'
    await registry.registerPlugin(defineServerPlugin({ id, setup() {} }))
    const oldClient = createIpcClient('win-1', id)
    await registry.deactivatePlugin(id)
    await registry.activatePlugin(id)
    await expect(oldClient.call(['agent', 'list'], undefined)).rejects.toMatchObject({
      code: PluginErrorCode.UNAVAILABLE
    })
    await expect(createIpcClient('win-1', id).call(['agent', 'list'], undefined)).resolves.toHaveLength(1)
  })

  it('rejects a sender that has already left the window registry', async () => {
    MockApplicationUtils.setService('WindowManager', {
      getWindow: () => undefined,
      onWindowDestroyed: destroyed.event,
      onWindowRendererReset: reset.event,
      onWindowReleasedToPool: pooled.event
    })
    await expect(
      pluginHandlers['plugin.host.call'](
        { caller: { kind: 'host' }, path: ['agent', 'list'], input: undefined, callId: 'gone' },
        { senderId: 'gone' }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })
  })

  it('rejects untrusted senders, unregistered or isolated plugins', async () => {
    await expect(
      pluginHandlers['plugin.host.call'](
        { caller: { kind: 'host' }, path: ['agent', 'list'], input: undefined, callId: 'c1' },
        { senderId: null }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })

    MockApplicationUtils.setService('WindowManager', {
      getWindow: () => ({ isDestroyed: () => true }),
      onWindowDestroyed: destroyed.event,
      onWindowRendererReset: reset.event,
      onWindowReleasedToPool: pooled.event
    })
    await expect(
      pluginHandlers['plugin.host.call'](
        { caller: { kind: 'host' }, path: ['agent', 'list'], input: undefined, callId: 'c2' },
        { senderId: 'win-dead' }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })

    MockApplicationUtils.setService('WindowManager', {
      getWindow: (id: string) => ({ id, isDestroyed: () => false }),
      onWindowDestroyed: destroyed.event,
      onWindowRendererReset: reset.event,
      onWindowReleasedToPool: pooled.event
    })

    // Unregistered plugin is denied
    await expect(
      pluginHandlers['plugin.host.call'](
        {
          caller: { kind: 'plugin', pluginId: 'unknown.plugin', generation: 1 },
          path: ['agent', 'list'],
          input: undefined,
          callId: 'c3'
        },
        { senderId: 'win-1' }
      )
    ).resolves.toMatchObject({ ok: false, error: { code: PluginErrorCode.PERMISSION_DENIED } })

    // Data/isolated plugin without trusted-worker execution is denied
    await registry.registerPlugin(defineServerPlugin({ id: 'fixture.data', execution: 'data' }))
    await expect(
      pluginHandlers['plugin.host.call'](
        {
          caller: { kind: 'plugin', pluginId: 'fixture.data', generation: 1 },
          path: ['agent', 'list'],
          input: undefined,
          callId: 'c4'
        },
        { senderId: 'win-1' }
      )
    ).resolves.toMatchObject({ ok: false, error: { code: PluginErrorCode.PERMISSION_DENIED } })
  })

  it.each(['cancel', 'destroyed', 'reset', 'pooled', 'deactivate'] as const)(
    'aborts pending environment provisioning on %s, rolls back resources, isolates progress per call, and cleans listeners',
    async (trigger) => {
      const repoDir = makeTempDir('host-api-prov-repo-')
      const envDir = makeTempDir('host-api-prov-env-')
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const rollback = vi.fn(async () => {})
      let progressEmitter: ((progress: WorkspaceEnvironmentProgress) => void) | undefined

      const provisioner: AgentWorkspaceProvisioner<{ tag: string }, { dir: string }> = {
        id: 'env',
        labelKey: 'env.label',
        optionsSchema: z.object({ tag: z.string() }),
        stateSchema: z.object({ dir: z.string() }),
        isApplicable: async () => true,
        provision: async ({ onProgress }) => {
          progressEmitter = onProgress
          onProgress({ stageKey: 'starting' })
          entered.resolve()
          await release.promise
          return { path: envDir, name: 'env', state: { dir: envDir } }
        },
        rollback,
        inspectRelease: async () => ({ risks: [], options: [] }),
        release: async () => {}
      }

      await registry.registerPlugin(
        defineServerPlugin({
          id: 'fixture.provider',
          setup: (ctx) => void ctx.registerProvider(agentWorkspaceProvisionerToken, provisioner)
        })
      )
      await registry.registerPlugin(defineServerPlugin({ id: 'fixture.caller', setup() {} }))

      const hostApi = createPluginApi(createIpcClient('win-a', 'fixture.caller'), new AbortController().signal)
      const ws = await hostApi.workspace.register(repoDir, 'Repo')
      const userAbort = new AbortController()
      const seenA: string[] = []
      const seenB: string[] = []
      const unrelatedListener = (event: { callId: string; progress: unknown }) => {
        if (event.callId === 'other-call') seenB.push(String(event.progress))
      }
      progressListeners.add(unrelatedListener)

      const pending = hostApi.agent.sessions.create(
        {
          agentId: 'agent-1',
          name: 'Env Session',
          workspaceId: ws.id,
          provisioner: { pluginId: 'fixture.provider', provisionerId: 'env', options: { tag: trigger } }
        },
        {
          signal: userAbort.signal,
          onProgress(progress) {
            seenA.push(progress.stageKey)
            if (progress.stageKey === 'starting') throw new Error('observer boom')
          }
        }
      )

      await entered.promise
      // Broadcast is never used for Host API progress — only directed send to win-a
      expect(sentProgress.every((item) => item.windowId === 'win-a' && item.event === 'plugin.host.progress')).toBe(
        true
      )
      expect(application.get('IpcApiService').broadcast).not.toHaveBeenCalledWith(
        'agent.workspace.environment.progress',
        expect.anything()
      )
      expect(seenA).toEqual(['starting'])
      expect(seenB).toEqual([])

      // Trigger cancellation from the chosen source
      if (trigger === 'cancel') userAbort.abort()
      else if (trigger === 'destroyed') destroyed.fire({ id: 'win-a' })
      else if (trigger === 'reset') reset.fire({ id: 'win-a' })
      else if (trigger === 'pooled') pooled.fire({ id: 'win-a' })
      else await registry.deactivatePlugin('fixture.caller')

      // Late progress after abort is dropped
      progressEmitter?.({ stageKey: 'late' })
      release.resolve()

      await expect(pending).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
      expect(rollback).toHaveBeenCalledOnce()
      expect(seenA).toEqual(['starting'])
      expect(destroyed.listenerCount).toBe(0)
      expect(pooled.listenerCount).toBe(0)
      expect(reset.listenerCount).toBe(0)
      progressListeners.delete(unrelatedListener)
    }
  )

  it('aborts calls cancelled or deactivated during async input validation before domain write handlers run', async () => {
    type WriteContract = {
      readonly write: {
        readonly mutate: HostOperation<{ readonly name: string }, { readonly saved: string }>
      }
    }

    const createDeferredSchema = () => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const schema: StandardSchemaV1<unknown, { readonly name: string }> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: async (value) => {
            entered.resolve()
            await release.promise
            return { value: value as { readonly name: string } }
          }
        }
      }
      return { entered, release, schema }
    }

    // 1. Local server transport deactivated during async validation never enters the domain handler.
    const localSchema = createDeferredSchema()
    const localHandler = vi.fn(({ name }: { readonly name: string }) => ({ saved: name }))
    const localRouter: HostDomainRouter<WriteContract> = {
      write: {
        mutate: defineHostOperation<WriteContract['write']['mutate']>({
          input: localSchema.schema,
          handler: localHandler
        })
      }
    }
    const localRuntime = createHostApiRuntime<WriteContract>(localRouter)
    const pluginLifetime = new AbortController()
    const localTransport = localRuntime.createLocalTransport({
      caller: { kind: 'plugin', pluginId: 'fixture.deactivating', generation: 1 },
      interaction: { kind: 'headless' },
      lifetime: pluginLifetime.signal
    })

    const localPending = localTransport.call(['write', 'mutate'], { name: 'local-write' })
    await localSchema.entered.promise
    pluginLifetime.abort()
    localSchema.release.resolve()

    await expect(localPending).rejects.toMatchObject({
      code: PluginErrorCode.CANCELLED,
      outcome: 'not-dispatched'
    })
    expect(localHandler).not.toHaveBeenCalled()

    // 2. IPC dispatcher deactivated during async validation never enters the domain handler either.
    const ipcSchema = createDeferredSchema()
    const ipcHandler = vi.fn(({ name }: { readonly name: string }) => ({ saved: name }))
    const ipcRouter: HostDomainRouter<WriteContract> = {
      write: {
        mutate: defineHostOperation<WriteContract['write']['mutate']>({
          input: ipcSchema.schema,
          handler: ipcHandler
        })
      }
    }
    const ipcRuntime = createHostApiRuntime<WriteContract>(ipcRouter)
    const ipcDispatcher = createHostApiIpcDispatcher(ipcRuntime)
    const ipcPluginLifetime = new AbortController()

    const ipcPending = ipcDispatcher.dispatch(
      {
        caller: { kind: 'plugin', pluginId: 'fixture.deactivating', generation: 1 },
        path: ['write', 'mutate'],
        input: { name: 'ipc-write' },
        callId: 'async-val-1'
      },
      {
        senderId: 'win-1',
        signal: new AbortController().signal,
        resolvePluginCaller: () => ({
          ok: true,
          caller: { kind: 'plugin', pluginId: 'fixture.deactivating', generation: 1 },
          lifetime: ipcPluginLifetime.signal
        }),
        sendProgress: vi.fn()
      }
    )

    await ipcSchema.entered.promise
    ipcPluginLifetime.abort()
    ipcSchema.release.resolve()

    await expect(ipcPending).resolves.toMatchObject({
      ok: false,
      error: {
        code: PluginErrorCode.CANCELLED,
        outcome: 'not-dispatched'
      }
    })
    expect(ipcHandler).not.toHaveBeenCalled()
    ipcDispatcher.dispose()
  })

  it('disposes the Host API IPC dispatcher on PluginRegistryService shutdown and aborts in-flight host-page calls', async () => {
    const repoDir = makeTempDir('host-api-shutdown-repo-')
    const envDir = makeTempDir('host-api-shutdown-env-')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const rollback = vi.fn(async () => {})
    let progressEmitter: ((progress: WorkspaceEnvironmentProgress) => void) | undefined

    const provisioner: AgentWorkspaceProvisioner<{ tag: string }, { dir: string }> = {
      id: 'env',
      labelKey: 'env.label',
      optionsSchema: z.object({ tag: z.string() }),
      stateSchema: z.object({ dir: z.string() }),
      isApplicable: async () => true,
      provision: async ({ onProgress }) => {
        progressEmitter = onProgress
        onProgress({ stageKey: 'starting' })
        entered.resolve()
        await release.promise
        return { path: envDir, name: 'env', state: { dir: envDir } }
      },
      rollback,
      inspectRelease: async () => ({ risks: [], options: [] }),
      release: async () => {}
    }

    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.shutdown.provider',
        setup: (ctx) => void ctx.registerProvider(agentWorkspaceProvisionerToken, provisioner)
      })
    )

    const wsResponse = await pluginHandlers['plugin.host.call'](
      {
        caller: { kind: 'host' },
        path: ['workspace', 'register'],
        input: { path: repoDir, name: 'Shutdown Repo' },
        callId: 'host-ws-1'
      },
      { senderId: 'win-host' }
    )
    expect(wsResponse).toMatchObject({ ok: true })
    const workspaceId = (wsResponse as { ok: true; data: { id: string } }).data.id

    const pendingHostCall = pluginHandlers['plugin.host.call'](
      {
        caller: { kind: 'host' },
        path: ['agent', 'sessions', 'create'],
        input: {
          agentId: 'agent-1',
          name: 'Host Page Session',
          workspaceId,
          provisioner: { pluginId: 'fixture.shutdown.provider', provisionerId: 'env', options: { tag: 'shutdown' } }
        },
        callId: 'host-prov-1'
      },
      { senderId: 'win-host' }
    )

    await entered.promise
    const progressCountBeforeDestroy = sentProgress.length
    expect(progressCountBeforeDestroy).toBe(1)

    const destroyPromise = registry._doDestroy()
    progressEmitter?.({ stageKey: 'after-destroy' })
    release.resolve()

    await expect(pendingHostCall).resolves.toMatchObject({
      ok: false,
      error: { code: PluginErrorCode.CANCELLED }
    })
    await destroyPromise

    expect(rollback).toHaveBeenCalledOnce()
    expect(sentProgress).toHaveLength(progressCountBeforeDestroy)
    expect(destroyed.listenerCount).toBe(0)
    expect(pooled.listenerCount).toBe(0)

    await expect(
      pluginHandlers['plugin.host.call'](
        {
          caller: { kind: 'host' },
          path: ['agent', 'list'],
          input: undefined,
          callId: 'host-after-destroy'
        },
        { senderId: 'win-host' }
      )
    ).resolves.toMatchObject({
      ok: false,
      error: { code: PluginErrorCode.UNAVAILABLE, outcome: 'not-dispatched' }
    })
  })
})
