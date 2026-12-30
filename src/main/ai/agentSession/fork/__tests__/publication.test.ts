import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { and, eq, ne } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { type AgentWorkspaceProvisioner, agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginEntityStateTable } from '@data/db/schemas/pluginStorage'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { PromptBuilder } from '@main/ai/agents/prompt/promptContext'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { inspectTurnBranchTx, resolveExecutionTransition } from '@main/ai/agentSession/threadOwnership'
import { AgentSessionForkError } from '@main/ai/runtime/fork'
import type { RuntimeForkInput, RuntimeForkResult } from '@main/ai/runtime/fork'
import { allocateDurableBackendTx, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { DurableForkCheckpointSchema } from '@main/ai/runtime/piDurable/forkCheckpoint'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import * as fileUtils from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { AgentSessionForkOperations } from '../AgentSessionForkOperations'
import { forkDirectoryIdentity } from '../environment'
import { forkFileIdentity } from '../files'
import { findTaskRunForkPoint } from '../readHistoryActions'
import { readForkResources, writeForkResources } from '../resources'

// Catch publication without durable file ownership, partial DB commits and cleanup of a live fork.
describe('Agent fork publication', () => {
  const dbh = setupTestDatabase()
  const BACKEND_ID = randomUUID()
  const CHILD_BACKEND_ID = randomUUID()
  const durableCheckpoint = (entryId: string, backendId = BACKEND_ID) => ({
    runtime: 'pi-durable' as const,
    backendId,
    conversationId: '1',
    entryId
  })
  const reserveEditBranchTx = (tx: DbOrTx, anchorMessageId: string, nativeId: string) => {
    const reserved = agentSessionContextService.reserveBranchTx(tx, {
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: allocateDurableBackendTx(tx).id,
      nativeThreadId: nativeId,
      status: 'pending',
      handoffCutoffMessageId: anchorMessageId,
      handoffStatus: 'pending'
    })
    tx.update(agentSessionMessageTable)
      .set({ contextId: reserved.id })
      .where(eq(agentSessionMessageTable.id, anchorMessageId))
      .run()
    return reserved
  }
  let directory: string
  let forkRoot: string
  let sessionId: string
  let messageId: string
  let publishedFile: string
  let beforeForkResult: (input: RuntimeForkInput) => Promise<void>
  let invalidCheckpoint: boolean
  let artifactSourceFor: (artifactDirectory: string) => string
  let previous: ReturnType<typeof runtimeDriverRegistry.getAgentSessionDriver>

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'fork-publication-'))
    forkRoot = path.join(directory, 'forks')
    publishedFile = path.join(directory, 'native', 'child.jsonl')
    beforeForkResult = async () => {}
    invalidCheckpoint = false
    artifactSourceFor = (artifactDirectory) => path.join(artifactDirectory, 'native.jsonl')
    vi.spyOn(application, 'getPath').mockImplementation((_key, filename) =>
      filename ? path.join(forkRoot, filename) : forkRoot
    )
    const agentId = randomUUID()
    const workspaceId = randomUUID()
    sessionId = randomUUID()
    messageId = randomUUID()
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'pi-durable', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Workspace', path: directory, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId, name: 'Source', orderKey: 'a0' })
      .run()
    const sourceCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: allocateDurableBackendTx(dbh.db).id,
      nativeThreadId: 'native-parent',
      status: 'active'
    })
    agentSessionMessageService.saveMessage({
      sessionId,
      nativeContextId: sourceCtx.id,
      nativeThreadId: 'native-parent',
      runtimeAnchor: { checkpoint: durableCheckpoint('1') },
      message: {
        id: messageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Preserved answer' }] }
      }
    })
    previous = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      isForkCheckpoint: (value) => DurableForkCheckpointSchema.safeParse(value).success,
      validateSession() {},
      async connect() {
        throw new Error('Fork must not start a conversation')
      },
      async fork(input): Promise<RuntimeForkResult> {
        const source = artifactSourceFor(input.artifactDirectory)
        await mkdir(path.dirname(source), { recursive: true })
        await writeFile(source, 'native child history')
        await beforeForkResult(input)
        return {
          resumeToken: 'native-child',
          publish: [{ source, target: publishedFile }],
          checkpoints: input.checkpoints.map((checkpoint) => ({
            ...checkpoint,
            runtime: invalidCheckpoint ? '' : checkpoint.runtime,
            backendId: CHILD_BACKEND_ID
          }))
        }
      }
    })
  })

  afterEach(async () => {
    dbh.sqlite.exec('DROP TRIGGER IF EXISTS reject_fork_messages')
    runtimeDriverRegistry.clearForTest()
    if (previous) runtimeDriverRegistry.register(previous)
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it('keeps persisted bootstrap completion when publishing a fork from before setup was declined', async () => {
    const source = agentSessionService.getById(sessionId)
    agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'skip' }] } }
    })
    const sourceAgentId = source.agentId!
    agentService.updateAgent(sourceAgentId, { configuration: { bootstrap_completed: true } })

    const childId = await new AgentSessionForkOperations().fork(sessionId, messageId)
    const child = agentSessionService.getById(childId)
    expect(child.agentId).toBe(source.agentId)
    expect(agentSessionMessageService.listSessionMessages(childId).items.map((row) => row.data.parts)).toEqual([
      [
        { type: 'text', text: 'Preserved answer' },
        { type: 'data-agent-session-fork', data: { sourceSessionId: sessionId } }
      ]
    ])
    const agent = agentService.getAgent(sourceAgentId)!
    expect(agent.configuration?.bootstrap_completed).toBe(true)
    const agentDataPath = path.join(directory, 'agent-data')
    await mkdir(agentDataPath)
    const { context } = await new PromptBuilder().buildPromptParts(directory, agent.configuration, true, agentDataPath)
    expect(context).not.toMatch(/## Bootstrap [Mm]ode/)
  })

  describe('workspace targets', () => {
    const target = {
      kind: 'provision',
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      options: { label: 'child' }
    } as const
    let registry: PluginRegistryService
    let provider: AgentWorkspaceProvisioner<{ label: string }, { source: string }>
    let childPath: string
    let workspaceId: string
    const register = () => {
      dbh.db
        .insert(pluginTable)
        .values({ id: target.pluginId, source: 'local', enabled: true })
        .onConflictDoNothing()
        .run()
      return registry.registerPlugin(
        defineServerPlugin({
          id: target.pluginId,
          setup: (ctx) => void ctx.registerProvider(agentWorkspaceProvisionerToken, provider)
        })
      )
    }
    const attachSource = async () => {
      const sourcePath = path.join(directory, 'source')
      await mkdir(sourcePath)
      const environment = dbh.db.transaction((tx) =>
        agentWorkspaceEnvironmentService.createTx(tx, {
          workspaceId,
          path: sourcePath,
          pluginId: target.pluginId,
          provisionerId: target.provisionerId,
          provisionerStateJson: JSON.stringify({ source: 'original' })
        })
      )
      dbh.db
        .update(agentSessionTable)
        .set({ environmentId: environment.id })
        .where(eq(agentSessionTable.id, sessionId))
        .run()
      return environment
    }

    beforeEach(() => {
      BaseService.resetInstances()
      registry = new PluginRegistryService()
      MockApplicationUtils.setService('PluginRegistryService', registry)
      MockApplicationUtils.setService('AgentWorkspaceStorageService', new AgentWorkspaceStorageService())
      workspaceId = dbh.db.select().from(agentSessionTable).get()!.workspaceId!
      childPath = path.join(directory, 'child')
      provider = {
        id: target.provisionerId,
        labelKey: 'copy.label',
        optionsSchema: z.object({ label: z.string().min(1) }),
        stateSchema: z.object({ source: z.string() }),
        isApplicable: async () => true,
        provision: vi.fn<AgentWorkspaceProvisioner<{ label: string }, { source: string }>['provision']>(
          async ({ options, source, onProgress }) => {
            await source!.prepareDirectory(childPath, { source: source!.workingDirectory })
            onProgress({ stageKey: 'copy.created' })
            return {
              path: childPath,
              name: options.label,
              state: { source: source!.workingDirectory },
              entityWrites: [{ target: 'created-session', namespace: 'binding', key: 'label', value: options.label }]
            }
          }
        ),
        rollback: vi.fn(async ({ path: directoryToRemove }, ctx) => {
          ctx.signal.throwIfAborted()
          await rm(directoryToRemove, { recursive: true, force: true })
        }),
        inspectRelease: async () => ({ risks: [], options: [] }),
        release: async () => {}
      }
    })
    afterEach(() => MockApplicationUtils.resetServices())

    it('journals a provisioned directory before native history, then atomically binds the child and plugin state', async () => {
      await register()
      const source = await attachSource()
      const operationId = randomUUID()
      beforeForkResult = async ({ targetCwd }) => {
        expect(targetCwd).toBe(childPath)
        expect((await readForkResources())[0].provisionedEnvironment).toEqual({
          pluginId: target.pluginId,
          provisionerId: target.provisionerId,
          path: childPath,
          identity: forkDirectoryIdentity(childPath),
          state: { source: source.path }
        })
        expect(agentWorkspaceEnvironmentService.listActiveByWorkspace(workspaceId)).toHaveLength(1)
      }
      const childId = await new AgentSessionForkOperations().fork(sessionId, messageId, target, operationId)
      expect(provider.provision).toHaveBeenCalledWith(
        expect.objectContaining({
          source: expect.objectContaining({
            kind: 'fork',
            workingDirectory: source.path,
            environmentState: { source: 'original' }
          })
        }),
        expect.anything()
      )
      expect(application.get('IpcApiService').broadcast).toHaveBeenCalledWith('agent.workspace.environment.progress', {
        operationId,
        progress: { stageKey: 'copy.created' }
      })
      expect(application.get('IpcApiService').broadcast).toHaveBeenCalledWith('agent.workspace.environment.changed', {
        workspaceId
      })
      const child = agentSessionService.getById(childId)
      expect(child.environment?.path).toBe(childPath)
      expect(agentWorkspaceEnvironmentService.getProvisionerState(child.environmentId!)).toEqual({
        source: source.path
      })
      expect(pluginStorageService.getEntity(target.pluginId, 'session', childId, 'binding', 'label')?.value).toBe(
        'child'
      )
      expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBe('native-child')
      dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, childId)).run()
      await new AgentSessionForkOperations().recover()
      expect(await readdir(childPath)).toEqual([])
      expect(provider.rollback).not.toHaveBeenCalled()
    })

    it('uses the same normalized provider path in native history, the journal and SQLite', async () => {
      await register()
      vi.mocked(provider.provision).mockImplementationOnce(async ({ source }) => {
        await source!.prepareDirectory(childPath, { source: directory })
        return {
          path: childPath.replaceAll('\\', '/') + '/./',
          name: 'child',
          state: { source: directory }
        }
      })
      beforeForkResult = async ({ targetCwd }) => {
        expect(targetCwd).toBe(childPath)
        expect((await readForkResources())[0].provisionedEnvironment?.path).toBe(childPath)
      }
      const child = await new AgentSessionForkOperations().fork(sessionId, messageId, target)
      expect(agentSessionService.getById(child).environment?.path).toBe(childPath)
    })

    it('blocks workspace registration through native preparation and compensation, then releases the directory', async () => {
      await register()
      const storage = application.get('AgentWorkspaceStorageService')
      const nested = path.join(childPath, 'nested')
      const registration = () => storage.registerWorkspace(nested)
      beforeForkResult = async () => {
        expect(registration).toThrow('Workspace storage is in use')
        expect(() => storage.reserveEnvironmentPath(nested)).toThrow('Workspace storage is in use')
        throw new Error('native failure')
      }
      vi.mocked(provider.rollback).mockImplementationOnce(async () => {
        expect(registration).toThrow('Workspace storage is in use')
        await rm(childPath, { recursive: true })
      })
      await expect(new AgentSessionForkOperations().fork(sessionId, messageId, target)).rejects.toThrow(
        'native failure'
      )
      expect(await readForkResources()).toEqual([])
      expect(() => storage.assertWorkspacePathRegistrable(nested)).not.toThrow()
    })

    it('uses the inherited environment directory for both history and the new session', async () => {
      const source = await attachSource()
      beforeForkResult = async ({ targetCwd }) => {
        expect(targetCwd).toBe(source.path)
      }
      const childId = await new AgentSessionForkOperations().fork(sessionId, messageId, { kind: 'inherit' })
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, childId)).get()?.environmentId
      ).toBe(source.id)
      expect(agentSessionService.getById(sessionId).environmentId).toBe(source.id)
    })

    it('deduplicates the same fork without merging a concurrent invalid target into it', async () => {
      await register()
      const operations = new AgentSessionForkOperations()
      const pending = operations.fork(sessionId, messageId, target)
      const duplicate = operations.fork(sessionId, messageId, target)
      const invalid = operations.fork(sessionId, messageId, { ...target, options: { label: '' } })
      await expect(invalid).rejects.toThrow()
      const [first, second] = await Promise.all([pending, duplicate])
      expect(first).toBe(second)
      expect(provider.provision).toHaveBeenCalledOnce()
    })

    it('selects the requested plugin when providers share a local id', async () => {
      const otherProvision = vi.fn<typeof provider.provision>((input, ctx) => provider.provision(input, ctx))
      await registry.registerPlugin(
        defineServerPlugin({
          id: 'fixture.other',
          setup: (ctx) =>
            void ctx.registerProvider(agentWorkspaceProvisionerToken, { ...provider, provision: otherProvision })
        })
      )
      await register()
      const childId = await new AgentSessionForkOperations().fork(sessionId, messageId, target)
      expect(otherProvision).not.toHaveBeenCalled()
      expect(agentSessionService.getById(childId).environment).toMatchObject({
        pluginId: target.pluginId,
        provisionerId: target.provisionerId,
        path: childPath
      })
    })

    it('compensates with the provider that created the directory even after its registration is replaced', async () => {
      const replacementRollback = vi.fn(async () => {})
      let replaceProvider!: () => void
      await registry.registerPlugin(
        defineServerPlugin({
          id: target.pluginId,
          setup(ctx) {
            const registration = ctx.registerProvider(agentWorkspaceProvisionerToken, provider)
            replaceProvider = () => {
              registration.dispose()
              ctx.registerProvider(agentWorkspaceProvisionerToken, { ...provider, rollback: replacementRollback })
            }
          }
        })
      )
      beforeForkResult = async () => {
        replaceProvider()
        throw new Error('native history failed')
      }

      await expect(new AgentSessionForkOperations().fork(sessionId, messageId, target)).rejects.toThrow(
        'native history failed'
      )
      expect(replacementRollback).not.toHaveBeenCalled()
      expect(provider.rollback).toHaveBeenCalledOnce()
      await expect(readdir(childPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readForkResources()).toEqual([])
    })

    it('rejects invalid options before allocating a provider directory', async () => {
      await register()
      await expect(
        new AgentSessionForkOperations().fork(sessionId, messageId, { ...target, options: { label: '' } })
      ).rejects.toMatchObject({ reason: 'operation_failed' })
      expect(provider.provision).not.toHaveBeenCalled()
      expect(await readForkResources()).toEqual([])
    })

    it.each(['insert', 'cancel', 'disable', 'source changed'] as const)(
      'rolls back plugin, history and environment together on %s',
      async (failure) => {
        await register()
        const operationId = randomUUID()
        const operations = new AgentSessionForkOperations()
        const entered = Promise.withResolvers<void>()
        beforeForkResult = async ({ signal }) => {
          if (failure === 'insert')
            dbh.sqlite.exec(
              `CREATE TRIGGER reject_fork_messages BEFORE INSERT ON agent_session_message BEGIN SELECT RAISE(ABORT, 'reject'); END`
            )
          if (failure === 'source changed')
            dbh.db
              .update(agentWorkspaceTable)
              .set({ path: path.join(directory, 'changed') })
              .where(eq(agentWorkspaceTable.id, workspaceId))
              .run()
          if (failure === 'cancel' || failure === 'disable') {
            entered.resolve()
            await once(signal, 'abort')
            signal.throwIfAborted()
          }
        }
        const result = operations.fork(sessionId, messageId, target, operationId)
        const rejected =
          failure === 'cancel' || failure === 'disable'
            ? expect(result).rejects.toMatchObject({ reason: 'cancelled' })
            : expect(result).rejects.toThrow()
        if (failure === 'cancel' || failure === 'disable') {
          await entered.promise
          if (failure === 'disable') await registry.deactivatePlugin(target.pluginId)
          else expect(operations.cancelOperation(operationId)).toBe(true)
        }
        await rejected
        expect(provider.rollback).toHaveBeenCalledOnce()
        expect(agentWorkspaceEnvironmentService.listActiveByWorkspace(workspaceId)).toEqual([])
        expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
        expect(dbh.db.select().from(pluginEntityStateTable).all()).toEqual([])
        await expect(readFile(publishedFile)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(readdir(childPath)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readForkResources()).toEqual([])
      }
    )

    it('journals rollback state and exclusive ownership while provisioning is still pending', async () => {
      await register()
      vi.mocked(provider.provision).mockImplementationOnce(async ({ source }) => {
        const state = { source: source!.workingDirectory }
        await source!.prepareDirectory(childPath, state)
        await writeFile(path.join(childPath, 'partial'), 'interrupted copy')
        expect((await readForkResources())[0].provisionedEnvironment).toEqual({
          pluginId: target.pluginId,
          provisionerId: target.provisionerId,
          path: childPath,
          identity: forkDirectoryIdentity(childPath),
          state
        })
        throw new Error('interrupted before returning')
      })
      await expect(new AgentSessionForkOperations().fork(sessionId, messageId, target)).rejects.toThrow(
        'interrupted before returning'
      )
      expect(provider.rollback).toHaveBeenCalledOnce()
      await expect(readdir(childPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readForkResources()).toEqual([])
    })

    it('retries checkpointed provider cleanup after rollback removed only the directory', async () => {
      await register()
      const resource = path.join(directory, 'provider-resource')
      vi.mocked(provider.provision).mockImplementationOnce(async ({ source }) => {
        const journal = await source!.prepareDirectory(childPath, { source: '' })
        await writeFile(resource, 'pending')
        await journal.checkpoint({ source: resource })
        throw new Error('checkout failed')
      })
      vi.mocked(provider.rollback)
        .mockImplementationOnce(async ({ path }) => {
          await rm(path, { recursive: true })
          throw new Error('interrupted rollback')
        })
        .mockImplementationOnce(async ({ state }) => rm(state.source))

      await expect(new AgentSessionForkOperations().fork(sessionId, messageId, target)).rejects.toThrow(
        'checkout failed'
      )
      expect((await readForkResources())[0].provisionedEnvironment?.state).toEqual({ source: resource })
      await expect(readdir(childPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await new AgentSessionForkOperations().recover()
      expect(provider.rollback).toHaveBeenLastCalledWith(
        { path: childPath, state: { source: resource }, directoryMissing: true },
        expect.anything()
      )
      await expect(readFile(resource)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readForkResources()).toEqual([])
    })

    it.each(['replaced', 'missing identity', 'invalid state', 'migrated state'] as const)(
      'recovers only a verified environment with current provider state (%s)',
      async (scenario) => {
        await mkdir(childPath)
        await mkdir(forkRoot)
        const operationId = randomUUID()
        const journal = {
          version: 1 as const,
          operationId,
          targetSessionId: randomUUID(),
          createdAt: Date.now(),
          artifactDirectory: path.join(forkRoot, operationId),
          published: [],
          provisionedEnvironment: {
            pluginId: target.pluginId,
            provisionerId: target.provisionerId,
            path: AbsoluteFilePathSchema.parse(childPath),
            identity: scenario === 'missing identity' ? undefined : forkDirectoryIdentity(childPath),
            state: scenario === 'invalid state' ? null : { source: directory }
          }
        }
        await writeForkResources(journal)
        const operations = new AgentSessionForkOperations()
        await operations.recover()
        if (scenario === 'replaced') {
          await rename(childPath, childPath + '-original')
          await mkdir(childPath)
        }
        await writeFile(path.join(childPath, 'contents'), 'must survive unverified rollback')
        provider = {
          ...provider,
          stateSchema: z.object({ source: z.string() }).transform(({ source }) => ({ source: source + '-migrated' }))
        }
        await register()
        await operations.recoverForPlugin(target.pluginId)
        if (scenario === 'migrated state') {
          expect(provider.rollback).toHaveBeenCalledWith(
            { path: childPath, state: { source: directory + '-migrated' } },
            expect.anything()
          )
          expect(await readForkResources()).toEqual([])
        } else {
          expect(provider.rollback).not.toHaveBeenCalled()
          expect(await readFile(path.join(childPath, 'contents'), 'utf8')).toBe('must survive unverified rollback')
          expect(await readForkResources()).toEqual([journal])
        }
      }
    )

    async function pendingRollback(pluginId: string, provisionerId: string) {
      await mkdir(childPath)
      await mkdir(forkRoot)
      const operationId = randomUUID()
      const journal = {
        version: 1 as const,
        operationId,
        targetSessionId: randomUUID(),
        createdAt: Date.now(),
        artifactDirectory: path.join(forkRoot, operationId),
        published: [],
        provisionedEnvironment: {
          pluginId,
          provisionerId,
          path: AbsoluteFilePathSchema.parse(childPath),
          identity: forkDirectoryIdentity(childPath),
          state: { source: directory }
        }
      }
      await writeForkResources(journal)
      return journal
    }

    it.each([
      ['worktree', 'builtin', 'official', true],
      ['worktree', undefined, 'official', true],
      ['worktree', 'local', 'official', false],
      ['worktree', 'builtin', 'local', false],
      ['other', 'builtin', 'official', false]
    ] as const)(
      'retries pending %s rollback after Git moves from %s to %s',
      async (provisionerId, source, installed, retry) => {
        if (source) dbh.db.insert(pluginTable).values({ id: 'builtin.vcs', source, enabled: false }).run()
        const journal = await pendingRollback('builtin.vcs', provisionerId)
        const operations = new AgentSessionForkOperations()
        await operations.recover()
        expect(await readForkResources()).toEqual([journal])

        dbh.db.insert(pluginTable).values({ id: 'cherry.git', source: installed, enabled: true }).run()
        await registry.registerPlugin(
          defineServerPlugin({
            id: 'cherry.git',
            setup: (ctx) =>
              void ctx.registerProvider(agentWorkspaceProvisionerToken, { ...provider, id: provisionerId })
          })
        )
        await operations.recoverForPlugin('cherry.git')
        if (retry) {
          expect(provider.rollback).toHaveBeenCalledWith(
            { path: childPath, state: { source: directory } },
            expect.anything()
          )
          expect(await readForkResources()).toEqual([])
          await expect(readdir(childPath)).rejects.toMatchObject({ code: 'ENOENT' })
        } else {
          expect(provider.rollback).not.toHaveBeenCalled()
          expect(await readForkResources()).toEqual([journal])
          expect(await readdir(childPath)).toEqual([])
        }
      }
    )

    it.each(['after', 'during'] as const)(
      'recovers when the owner activates %s an unavailable rollback attempt',
      async (timing) => {
        const journal = await pendingRollback(target.pluginId, target.provisionerId)
        const operations = new AgentSessionForkOperations()
        let recovery: Promise<void> | undefined
        registry.onDidActivate((id) => {
          recovery = operations.recoverForPlugin(id)
        })
        if (timing === 'during') {
          // Complete activation between the registry refusing admission and recovery observing that failure.
          const attempt = registry.runPluginOperation.bind(registry)
          vi.spyOn(registry, 'runPluginOperation').mockImplementationOnce(async (pluginId, run, signal) => {
            try {
              return await attempt(pluginId, run, signal)
            } catch (error) {
              await register()
              throw error
            }
          })
        }
        await operations.recover()
        if (timing === 'after') {
          expect(await readForkResources()).toEqual([journal])
          expect(await readdir(childPath)).toEqual([])
          await register()
        }
        await recovery
        expect(provider.rollback).toHaveBeenCalledOnce()
        await expect(readdir(childPath)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readForkResources()).toEqual([])
      }
    )
  })

  it('rebuilds a child when the runtime cannot fork natively', async () => {
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    runtimeDriverRegistry.register({ ...driver, fork: undefined })
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        id: messageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Answer without a checkpoint' }] }
      }
    })
    const user = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Question' }] } }
    })
    const operations = new AgentSessionForkOperations()
    const childId = await operations.fork(sessionId, messageId)
    expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBeNull()
    const child = agentSessionMessageService.listSessionMessages(childId).items
    expect(child.map((row) => row.role)).toEqual(['assistant'])
    expect(child[0].data.parts).toEqual([
      { type: 'text', text: 'Answer without a checkpoint' },
      { type: 'data-agent-session-fork', data: { sourceSessionId: sessionId } }
    ])
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, child[0].id)).get()
        ?.contextId
    ).toBeNull()
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, childId)).all()
    ).toEqual([])
    expect(agentSessionMessageService.listSessionMessages(sessionId).items.some((row) => row.id === user.id)).toBe(true)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(2)
  })

  it('keeps the compaction summary and unsummarized turns in a rebuilt fork', async () => {
    const kept = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: messageId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Keep this turn' }] } }
    })
    const anchor = {
      type: 'data-compaction-anchor',
      data: { phase: 'agent-session', status: 'done', summary: 'Earlier decision', firstKeptMessageId: kept.id }
    } as const
    const reply = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: kept.id,
      message: { role: 'assistant', status: 'success', data: { parts: [anchor] } }
    })

    const child = await new AgentSessionForkOperations().fork(sessionId, reply.id)
    const history = await readSessionHistory(child, agentSessionMessageService.captureHead(child), undefined, true)
    const text = history?.[0]?.type === 'text' ? history[0].text : ''
    expect(text).toContain('Earlier decision')
    expect(text).toContain('Keep this turn')
    expect(text).not.toContain('Preserved answer')
  })

  it('rebuilds a failed assistant reply from product history when native fork is unavailable', async () => {
    let nativeForkCalled = false
    beforeForkResult = async () => {
      nativeForkCalled = true
    }
    const head = agentSessionMessageService.captureHead(sessionId)
    const input = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: head,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Retry this' }] } }
    })
    const failed = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: input.id,
      message: {
        role: 'assistant',
        status: 'error',
        data: { parts: [{ type: 'text', text: 'Provider rate limited' }] }
      }
    })
    const childId = await new AgentSessionForkOperations().fork(sessionId, failed.id)
    expect(nativeForkCalled).toBe(false)
    expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBeNull()
    const rows = agentSessionMessageService.listSessionMessages(childId).items.toReversed()
    expect(rows.map((row) => row.role)).toEqual(['assistant', 'user', 'assistant'])
    expect(rows.at(-1)?.data.parts).toEqual([
      { type: 'text', text: 'Provider rate limited' },
      { type: 'data-agent-session-fork', data: { sourceSessionId: sessionId } }
    ])
    for (const row of rows) {
      const stored = dbh.db
        .select({ contextId: agentSessionMessageTable.contextId })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, row.id))
        .get()
      expect(stored?.contextId).toBeNull()
    }
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, childId)).all()
    ).toEqual([])
    const childHead = agentSessionMessageService.captureHead(childId)
    const view = inspectTurnBranchTx(dbh.db, childId, childHead, 'pi-durable')
    expect(view).toMatchObject({ kind: 'settled', hasVisibleHistory: true, branchContext: undefined })
    const plan = resolveExecutionTransition({
      target: { kind: 'pi-durable', agentId: 'fork-agent', agentUpdatedAt: '' },
      branchContext: view.branchContext,
      branchHead: view.settledHead,
      hasVisibleHistory: view.hasVisibleHistory
    })
    expect(plan).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: childHead })
    const next = agentSessionMessageService.saveMessage({
      sessionId: childId,
      parentId: childHead,
      message: { role: 'user', status: 'pending', data: { parts: [{ type: 'text', text: 'Continue' }] } }
    })
    const cutoff = plan.kind === 'create_fresh' ? plan.handoffCutoffMessageId : null
    const reserved = cutoff
      ? agentSessionContextService.reserveBranchTx(dbh.db, {
          sessionId: childId,
          runtimeKind: 'pi-durable',
          durableStoreId: allocateDurableBackendTx(dbh.db).id,
          nativeThreadId: 'native-child',
          status: 'pending',
          handoffCutoffMessageId: cutoff,
          handoffStatus: 'pending'
        })
      : undefined
    const reference = await readSessionHistory(childId, next.id, reserved?.id)
    expect(reference?.[0]).toMatchObject({ type: 'text' })
    const referenceText = reference?.[0]?.type === 'text' ? reference[0].text : ''
    expect(referenceText).toContain('Provider rate limited')
  })

  it('forks a ready user input boundary into a rebuilt child ending at that input', async () => {
    const head = agentSessionMessageService.captureHead(sessionId)
    const input = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: head,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Fork here' }] } }
    })
    const childId = await new AgentSessionForkOperations().fork(sessionId, input.id)
    expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBeNull()
    const rows = agentSessionMessageService.listSessionMessages(childId).items.toReversed()
    expect(rows.map((row) => row.role)).toEqual(['assistant', 'user'])
    expect(rows.at(-1)?.data.parts).toEqual([
      { type: 'text', text: 'Fork here' },
      { type: 'data-agent-session-fork', data: { sourceSessionId: sessionId } }
    ])
  })

  it.each(['commit', 'write failed', 'withdrawn'])(
    'edits queued C from Run B without removing the earlier completed Run: %s',
    async (outcome) => {
      const root = dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, messageId))
        .get()!.parentId!
      const input = (text: string, parentId: string) =>
        agentSessionMessageService.saveMessage({
          sessionId,
          parentId,
          message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
        })
      const a = input('A', root)
      const b = input('B', messageId)
      const steer = input('S', b.id)
      const withdrawn = outcome === 'withdrawn' ? input('Withdrawn Q', steer.id) : undefined
      if (withdrawn) {
        const context = agentSessionContextService.resolveBranchContextTx(dbh.db, sessionId, steer.id).branchContext
          ?.row!
        dbh.db
          .update(agentSessionMessageTable)
          .set({ inputContextId: context.id, status: 'paused' })
          .where(eq(agentSessionMessageTable.id, withdrawn.id))
          .run()
      }
      const c = input('C', withdrawn?.id ?? steer.id)
      dbh.db
        .update(agentSessionMessageTable)
        .set({ parentId: a.id })
        .where(eq(agentSessionMessageTable.id, messageId))
        .run()
      const reply = (text: string, parentId: string, entryId: string) =>
        agentSessionMessageService.saveMessage({
          sessionId,
          parentId,
          contextId: agentSessionContextService.resolveBranchContextTx(dbh.db, sessionId, parentId).branchContext?.row
            .id,
          runtimeAnchor: { checkpoint: durableCheckpoint(entryId) },
          message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text }] } }
        })
      const rb = reply('B reply', c.id, '2')
      const rc = reply('C reply', rb.id, '3')
      const sibling = input('Independent sibling', rb.id)
      for (const [row, pos, owner] of [
        [a, 1, messageId],
        [steer, 2, messageId],
        [b, 3, rb.id],
        [c, 4, rc.id]
      ] as const) {
        dbh.db
          .update(agentSessionMessageTable)
          .set({ pos, replyId: owner })
          .where(eq(agentSessionMessageTable.id, row.id))
          .run()
      }
      dbh.db.update(agentSessionTable).set({ activeNodeId: rc.id }).where(eq(agentSessionTable.id, sessionId)).run()
      beforeForkResult = async (input) => {
        expect(input.checkpoint).toMatchObject({ entryId: '2' })
      }
      const version = agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, c.id).version
      const before = dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, sessionId))
        .all()
      const operation = new AgentSessionForkOperations().edit(
        sessionId,
        { messageId: c.id, version },
        async () => {},
        (tx, nativeSessionId) => {
          const saved = agentSessionMessageService.saveMessagesTx(tx, {
            sessionId,
            messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited C' }] } }]
          })[0]
          reserveEditBranchTx(tx, saved.id, nativeSessionId)
          if (outcome === 'write failed') throw new Error('write failed')
          return saved.id
        }
      )
      if (outcome === 'write failed') {
        await expect(operation).rejects.toThrow('write failed')
        expect(
          dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.sessionId, sessionId)).all()
        ).toEqual(before)
        return
      }
      const next = await operation
      const kept = agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, next).prefix
      expect(agentSessionMessageService.getSessionMessage(sessionId, sibling.id).data.parts).toEqual([
        { type: 'text', text: 'Independent sibling' }
      ])
      expect(kept.map((row) => row.id)).toEqual([a.id, messageId, steer.id, b.id, rb.id])
      expect(agentSessionMessageService.getSessionMessage(sessionId, b.id).replyId).toBe(rb.id)
      expect(agentSessionMessageService.getSessionMessage(sessionId, rb.id).data.parts).toEqual([
        { type: 'text', text: 'B reply' }
      ])
      expect(
        dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, rc.id)).get()
      ).toBeUndefined()
    }
  )

  it('forks a Run without a bound unplaced queue input while retaining positionless legacy input', async () => {
    const context = agentSessionContextService.resolveBranchContextTx(
      dbh.db,
      sessionId,
      agentSessionMessageService.captureHead(sessionId)
    ).branchContext!.row
    const input = (text: string) =>
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
    const legacy = input('Legacy')
    const local = input('/compact')
    dbh.db
      .update(agentSessionMessageTable)
      .set({ inputContextId: context.id, data: { locallyHandled: true } })
      .where(eq(agentSessionMessageTable.id, local.id))
      .run()
    replaceAgentSessionMessagePartsTx(dbh.db, {
      sessionId,
      messageId: local.id,
      timestampMs: Date.now(),
      parts: [{ type: 'text', text: '/compact' }]
    })
    const b = input('B')
    const queued = input('Unplaced D')
    const rb = agentSessionMessageService.saveMessage({
      sessionId,
      contextId: context.id,
      runtimeAnchor: { checkpoint: durableCheckpoint('4') },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'B reply' }] } }
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ pos: 2, replyId: rb.id })
      .where(eq(agentSessionMessageTable.id, b.id))
      .run()
    dbh.db
      .update(agentSessionMessageTable)
      .set({ inputContextId: context.id })
      .where(eq(agentSessionMessageTable.id, queued.id))
      .run()
    const child = await new AgentSessionForkOperations().fork(sessionId, rb.id)
    const texts = agentSessionMessageService
      .listSessionMessages(child)
      .items.flatMap((row) => row.data.parts?.filter((part) => part.type === 'text').map((part) => part.text) ?? [])
    expect(texts).toContain('Legacy')
    expect(texts).toContain('/compact')
    expect(texts).toContain('B reply')
    expect(texts).not.toContain('Unplaced D')
    expect(agentSessionMessageService.getSessionMessage(sessionId, legacy.id).pos).toBeNull()
  })

  it('publishes an independent child without app_state and keeps its files after source deletion', async () => {
    const createdAt = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(createdAt)
    beforeForkResult = async () => {
      now.mockReturnValue(createdAt + 1_000)
    }
    const notified: string[] = []
    vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation((ids) => {
      expect(dbh.sqlite.inTransaction).toBe(false)
      for (const id of ids) {
        expect(agentSessionService.getById(id).name).toBe('Source (1)')
        expect(agentSessionMessageService.getLastRuntimeResumeToken(id)).toBe('native-child')
        notified.push(id)
      }
    })
    const childId = await new AgentSessionForkOperations().fork(sessionId, messageId)
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, childId)).get()).toMatchObject({
      type: 'conversation',
      createdAt
    })
    expect(notified).toEqual([childId])
    expect(agentSessionMessageService.listSessionMessages(childId).items[0].data.parts).toEqual([
      { type: 'text', text: 'Preserved answer' },
      { type: 'data-agent-session-fork', data: { sourceSessionId: sessionId } }
    ])
    expect(agentSessionMessageService.listSessionMessages(sessionId).items[0].data.parts).toEqual([
      { type: 'text', text: 'Preserved answer' }
    ])
    expect(await readForkResources()).toEqual([
      expect.objectContaining({
        targetSessionId: childId,
        published: [expect.objectContaining({ target: publishedFile })]
      })
    ])
    expect(dbh.db.select().from(appStateTable).all()).toEqual([])
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).run()
    await new AgentSessionForkOperations().recover()
    expect(await readFile(publishedFile, 'utf8')).toBe('native child history')
    expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBe('native-child')
    expect(agentSessionMessageService.listSessionMessages(childId).items[0].data.parts?.at(-1)).toEqual({
      type: 'data-agent-session-fork',
      data: { sourceSessionId: sessionId }
    })
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, childId)).run()
    await new AgentSessionForkOperations().recover()
    expect(await readForkResources()).toEqual([])
    await expect(readFile(publishedFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  // AC2: catches a task run fork copying the workspace, sharing another fork's session, or surfacing as a conversation.
  it('forks a task run into a background session of the task that works in the source workspace', async () => {
    dbh.db.update(agentWorkspaceTable).set({ type: 'system' }).run()
    const source = agentSessionService.getById(sessionId)
    const taskId = jobScheduleService.create({
      type: 'agent.task',
      name: 'Daily digest',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    const cwds = new Map<string, string>()
    runtimeDriverRegistry.register({
      ...driver,
      async fork(input): Promise<RuntimeForkResult> {
        cwds.set(input.targetSessionId, input.targetCwd)
        return {
          resumeToken: `native-${input.targetSessionId}`,
          publish: [],
          checkpoints: input.checkpoints.map((checkpoint) => ({ ...checkpoint, backendId: CHILD_BACKEND_ID }))
        }
      }
    })
    const operations = new AgentSessionForkOperations()

    const [runId, otherRunId] = await Promise.all([
      operations.fork(sessionId, messageId, { taskId, name: 'Daily digest' }),
      operations.fork(sessionId, messageId, { taskId, name: 'Daily digest' })
    ])

    expect(runId).not.toBe(otherRunId)
    expect(agentSessionService.getById(runId)).toMatchObject({
      name: 'Daily digest',
      workspaceId: source.workspaceId,
      workspace: { path: directory }
    })
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, runId)).get()).toMatchObject({
      type: 'background',
      taskId
    })
    expect(agentSessionMessageService.listSessionMessages(runId).items[0].data.parts?.[0]).toEqual({
      type: 'text',
      text: 'Preserved answer'
    })
    expect([...cwds.values()]).toEqual([directory, directory])
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(1)
  })

  it('rebuilds a task-run fork when native preparation fails', async () => {
    const taskId = jobScheduleService.create({
      type: 'agent.task',
      name: 'Daily digest',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
    beforeForkResult = async () => {
      throw new AgentSessionForkError('history_missing')
    }
    const runId = await new AgentSessionForkOperations().fork(sessionId, messageId, {
      taskId,
      name: 'Daily digest'
    })
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, runId)).get()).toMatchObject({
      type: 'background',
      taskId,
      name: 'Daily digest'
    })
    expect(agentSessionMessageService.listSessionMessages(runId).items[0].data.parts?.[0]).toEqual({
      type: 'text',
      text: 'Preserved answer'
    })
    expect(agentSessionMessageService.getLastRuntimeResumeToken(runId)).toBeNull()
  })

  it('rejects a withdrawn paused input and omits it from a later fork prefix', async () => {
    const context = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(and(eq(agentSessionContextTable.sessionId, sessionId), eq(agentSessionContextTable.status, 'active')))
      .get()!
    const head = agentSessionMessageService.captureHead(sessionId)
    const paused = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: head,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'WITHDRAWN_TEXT' }] } }
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'paused' })
      .where(eq(agentSessionMessageTable.id, paused.id))
      .run()
    await expect(new AgentSessionForkOperations().fork(sessionId, paused.id)).rejects.toMatchObject({
      reason: 'source_missing'
    })
    const nextUser = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: paused.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Next question' }] } }
    })
    const reply = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: nextUser.id,
      contextId: context.id,
      runtimeAnchor: { checkpoint: durableCheckpoint('9') },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Kept reply' }] } }
    })
    const childId = await new AgentSessionForkOperations().fork(sessionId, reply.id)
    const childTexts = agentSessionMessageService
      .listSessionMessages(childId)
      .items.flatMap((row) => row.data.parts?.filter((part) => part.type === 'text').map((part) => part.text) ?? [])
    expect(childTexts).toContain('Kept reply')
    expect(childTexts).not.toContain('WITHDRAWN_TEXT')
  })

  it('omits a failed cross-session delivery from a rebuilt fork prefix', async () => {
    const head = agentSessionMessageService.captureHead(sessionId)
    const failed = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: head,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'FAILED_DELIVERY_SECRET' }] } }
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({
        delivery: {
          version: 1,
          sender: { agentId: 'agent', sessionId: 'source-session' },
          receiver: { agentId: 'agent', sessionId },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'failed',
          error: { code: 'TARGET_UNAVAILABLE', message: 'Agent disabled' },
          statusAt: '2026-12-27T00:00:00.000Z'
        },
        deliveryStatus: 'failed'
      })
      .where(eq(agentSessionMessageTable.id, failed.id))
      .run()
    const ordinary = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: failed.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Ordinary input' }] } }
    })
    const reply = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: ordinary.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Ordinary reply' }] } }
    })
    expect(findTaskRunForkPoint(sessionId)).toEqual({ messageId: reply.id })
    const childId = await new AgentSessionForkOperations().fork(sessionId, reply.id)
    const childTexts = agentSessionMessageService
      .listSessionMessages(childId)
      .items.flatMap((row) => row.data.parts?.filter((part) => part.type === 'text').map((part) => part.text) ?? [])
    expect(childTexts).toContain('Ordinary reply')
    expect(childTexts).not.toContain('FAILED_DELIVERY_SECRET')
  })

  // AC2/AC3: catches a run forking an unsettled or checkpoint-less reply instead of the newest forkable one.
  it('finds the newest forkable reply for a task run', () => {
    const contextId = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .get()!.id
    expect(findTaskRunForkPoint(sessionId)).toEqual({ messageId })

    agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Again' }] } }
    })
    const later = agentSessionMessageService.saveMessage({
      sessionId,
      nativeContextId: contextId,
      nativeThreadId: 'native-parent',
      runtimeAnchor: { checkpoint: durableCheckpoint('2') },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Later' }] } }
    })
    agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Once more' }] } }
    })
    agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'assistant', status: 'error', data: { parts: [{ type: 'text', text: 'Failed' }] } }
    })
    expect(findTaskRunForkPoint(sessionId)).toEqual({ messageId: later.id })

    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    runtimeDriverRegistry.register({ ...driver, fork: undefined })
    expect(findTaskRunForkPoint(sessionId)).toEqual({ messageId: later.id })
  })

  it('reports a conversation without a forkable reply', () => {
    const empty = agentSessionService.create(
      { agentId: agentSessionService.getById(sessionId).agentId!, name: 'Empty', workspace: { type: 'system' } },
      'conversation'
    )
    agentSessionMessageService.saveMessage({
      sessionId: empty.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Hi' }] } }
    })

    expect(findTaskRunForkPoint(empty.id)).toEqual({ reason: 'no-forkable-reply' })
  })

  it('cancels a prepared native fork without publishing a child or retaining owned resources', async () => {
    const prepared = Promise.withResolvers<void>()
    beforeForkResult = async (input) => {
      prepared.resolve()
      await once(input.signal, 'abort')
      input.signal.throwIfAborted()
    }
    const operations = new AgentSessionForkOperations()
    const fork = operations.fork(sessionId, messageId)
    const rejected = expect(fork).rejects.toMatchObject({ reason: 'cancelled' })
    await prepared.promise
    await operations.cancel(sessionId)
    await rejected
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .map((row) => row.id)
    ).toEqual([sessionId])
    expect(await readForkResources()).toEqual([])
    await expect(readFile(publishedFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('copies conversation content without inheriting approval authority or live task ownership', async () => {
    const source = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, messageId))
      .get()!
    const parts = [
      { type: 'text' as const, text: 'Preserved answer' },
      {
        type: 'dynamic-tool' as const,
        toolName: 'bash',
        toolCallId: 'live-approval',
        state: 'approval-requested' as const,
        input: { command: 'echo protected' },
        approval: { id: 'source-approval' }
      },
      {
        type: 'data-agent-task-event' as const,
        data: { event: 'started' as const, taskId: 'live-task', status: 'in_progress' as const }
      }
    ]
    replaceAgentSessionMessagePartsTx(dbh.db, { sessionId, messageId, parts, timestampMs: source.updatedAt })
    const childId = await new AgentSessionForkOperations().fork(sessionId, messageId)
    const child = agentSessionMessageService.listSessionMessages(childId).items[0]
    expect(child.data.parts).toEqual([
      parts[0],
      {
        type: 'dynamic-tool',
        toolName: 'bash',
        toolCallId: 'live-approval',
        input: { command: 'echo protected' },
        state: 'output-error',
        errorText: expect.any(String)
      },
      { type: 'data-agent-session-fork', data: { sourceSessionId: sessionId } }
    ])
    expect(agentSessionMessageService.getSessionMessage(sessionId, messageId).data.parts).toEqual(parts)
  })

  // Catches a forked conversation losing a task run's report part once its delivery envelope is dropped.
  it('keeps the report marker part of a relayed task run report in the forked copy', async () => {
    const scheduledRun = { taskId: 'task-1', taskName: 'Digest', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
    const reportPart = {
      type: 'data-scheduled-run-report' as const,
      data: { ...scheduledRun, report: 'PR #12 needs review.' }
    }
    const report = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [reportPart] } }
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({
        delivery: {
          version: 1,
          scheduledRun,
          sender: { agentId: 'agent', sessionId: 'run-session' },
          receiver: { agentId: 'agent', sessionId },
          replyPolicy: 'none',
          sourceMessageId: null,
          outcome: 'success',
          error: null,
          statusAt: new Date().toISOString()
        },
        deliveryStatus: 'consumed'
      })
      .where(eq(agentSessionMessageTable.id, report.id))
      .run()
    const relay = agentSessionMessageService.saveMessage({
      sessionId,
      nativeContextId: dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, messageId))
        .get()!.contextId!,
      nativeThreadId: 'native-parent',
      runtimeAnchor: { checkpoint: durableCheckpoint('2') },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Relayed' }] } }
    })

    const childId = await new AgentSessionForkOperations().fork(sessionId, relay.id)

    const copy = agentSessionMessageService.listSessionMessages(childId).items.find((item) => item.role === 'user')!
    expect(copy.delivery).toBeNull()
    expect(copy.data.parts).toEqual([reportPart])
  })

  // Editing must never append the replacement to the old native prompt or partially delete a turn.
  it.each(['commit', 'after steer', 'first message', 'history changed', 'close failed', 'write failed'] as const)(
    'edits a native prefix: %s',
    async (outcome) => {
      if (outcome === 'first message') agentSessionMessageService.deleteSessionMessage(sessionId, messageId)
      const steer =
        outcome === 'after steer'
          ? agentSessionMessageService.saveMessage({
              sessionId,
              message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Steer' }] } }
            })
          : undefined
      if (steer) agentSessionMessageService.linkReply(sessionId, [steer.id], messageId)
      const tail = dbh.db.transaction((tx) =>
        agentSessionMessageService.saveMessagesTx(tx, {
          sessionId,
          messages: [
            { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Old question' }] } },
            { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Old answer' }] } },
            { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Later question' }] } },
            { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Later answer' }] } }
          ]
        })
      )
      const target = {
        messageId: tail[0].id,
        version: agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, tail[0].id).version
      }
      beforeForkResult = async (input) => {
        if (outcome === 'first message') throw new Error('Empty history must not fork the old native session')
        expect(input.targetCwd).toBe(directory)
        expect(input.checkpoint).toMatchObject({ entryId: '1' })
        if (outcome === 'history changed')
          tail.push(
            ...dbh.db.transaction((tx) =>
              agentSessionMessageService.saveMessagesTx(tx, {
                sessionId,
                messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'New input' }] } }]
              })
            )
          )
      }
      let nativeEdit: boolean | undefined
      const operation = new AgentSessionForkOperations().edit(
        sessionId,
        target,
        async () => {
          if (outcome === 'close failed') throw new Error('close failed')
        },
        (tx, nativeSessionId, _nativeContextId, _sourceBackendId, editUsedNative) => {
          nativeEdit = editUsedNative
          const saved = agentSessionMessageService.saveMessagesTx(tx, {
            sessionId,
            messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'New question' }] } }]
          })
          const reserved = reserveEditBranchTx(tx, saved[0].id, nativeSessionId)
          agentSessionMessageService.stampMessageContextTx(tx, sessionId, [saved[0].id], reserved.id)
          if (outcome === 'write failed') throw new Error('write failed')
          return saved[0].id
        }
      )
      if (outcome === 'commit' || outcome === 'after steer' || outcome === 'first message') {
        const newId = await operation
        expect(nativeEdit).toBe(outcome === 'commit' || outcome === 'after steer')
        const rows = agentSessionMessageService.listSessionMessages(sessionId).items.toReversed()
        expect(rows.map((row) => row.id)).toEqual(
          outcome === 'first message' ? [newId] : [messageId, ...(steer ? [steer.id] : []), newId]
        )
        expect(rows.at(-1)?.data).toEqual({ parts: [{ type: 'text', text: 'New question' }] })
        if (outcome === 'commit' || outcome === 'after steer') {
          expect(agentSessionMessageService.getNativeSessionId(sessionId)).toBe('native-child')
          expect(
            agentSessionMessageService
              .readEditSnapshotTx(dbh.db, sessionId, newId)
              .prefix.filter((row) => row.role === 'assistant')
              .map((row) => row.forkAnchor)
          ).toEqual([{ checkpoint: expect.objectContaining({ backendId: CHILD_BACKEND_ID }) }])
        } else expect(agentSessionMessageService.getNativeSessionId(sessionId)).toMatch(/^[\da-f-]{36}$/)
        expect(agentSessionMessageService.getNativeSessionId(sessionId)).not.toBe(sessionId)
        expect(
          agentSessionContextService.resolveBranchContextTx(dbh.db, sessionId, newId).branchContext?.row?.status
        ).toBe(outcome === 'commit' || outcome === 'after steer' ? 'active' : 'pending')
        if (outcome === 'commit' || outcome === 'after steer') {
          expect(agentSessionMessageService.getLastRuntimeResumeToken(sessionId)).toBe('native-child')
        }
        expect(agentSessionService.getById(sessionId).workspace.path).toBe(directory)
        await new AgentSessionForkOperations().recover()
        if (outcome === 'commit' || outcome === 'after steer') {
          expect(rows[0].data.parts).toEqual([{ type: 'text', text: 'Preserved answer' }])
          expect(await readFile(publishedFile, 'utf8')).toBe('native child history')
        } else {
          expect(await readForkResources()).toEqual([])
        }
        await expect(
          new AgentSessionForkOperations().edit(
            sessionId,
            target,
            async () => {},
            () => {}
          )
        ).rejects.toMatchObject({ reason: 'invalid_target' })
        for (const row of tail) expect(() => agentSessionMessageService.getSessionMessage(sessionId, row.id)).toThrow()
        expect(rows.at(-1)?.siblings).toEqual([newId])
        expect(
          agentSessionContextService.resolveBranchContextTx(dbh.db, sessionId, newId).branchContext?.row?.status
        ).toBe(outcome === 'commit' || outcome === 'after steer' ? 'active' : 'pending')
        if (outcome === 'commit' || outcome === 'after steer') {
          expect(agentSessionMessageService.getLastRuntimeResumeToken(sessionId)).toBe('native-child')
        }
      } else {
        await expect(operation).rejects.toThrow()
        expect(
          agentSessionMessageService
            .listSessionMessages(sessionId)
            .items.toReversed()
            .map((row) => row.id)
        ).toEqual([messageId, ...tail.map((row) => row.id)])
        expect(agentSessionMessageService.getLastRuntimeResumeToken(sessionId)).toBe('native-parent')
        expect(await readForkResources()).toEqual([])
      }
    }
  )

  it.each(['missing', 'assistant'] as const)('rejects an invalid edit target: %s', (target) => {
    expect(() =>
      agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, target === 'missing' ? randomUUID() : messageId)
    ).toThrow('invalid_target')
    expect(agentSessionMessageService.listSessionMessages(sessionId).items.map((row) => row.id)).toEqual([messageId])
  })

  it('rebuilds an edit when the boundary before an edited message has no checkpoint', async () => {
    let nativeForkCalled = false
    beforeForkResult = async () => {
      nativeForkCalled = true
    }
    dbh.db.update(agentSessionMessageTable).set({ data: {} }).where(eq(agentSessionMessageTable.id, messageId)).run()
    dbh.db
      .delete(agentSessionContextCheckpointTable)
      .where(eq(agentSessionContextCheckpointTable.messageId, messageId))
      .run()
    const tail = dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId,
        messages: [
          { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Question A' }] } },
          { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Answer A' }] } },
          { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Question B' }] } }
        ]
      })
    )
    const target = {
      messageId: tail[0].id,
      version: agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, tail[0].id).version
    }
    const newId = await new AgentSessionForkOperations().edit(
      sessionId,
      target,
      async () => {},
      (tx, nativeSessionId) => {
        const saved = agentSessionMessageService.saveMessagesTx(tx, {
          sessionId,
          messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited A' }] } }]
        })[0]
        const reserved = reserveDurableBranchTx(tx, sessionId, saved.id, nativeSessionId)
        agentSessionMessageService.stampMessageContextTx(tx, sessionId, [saved.id], reserved.id)
        return saved.id
      }
    )
    expect(nativeForkCalled).toBe(false)
    const rows = agentSessionMessageService.listSessionMessages(sessionId).items.toReversed()
    expect(rows.map((row) => row.id)).toEqual([messageId, newId])
    expect(rows.at(-1)?.data.parts).toEqual([{ type: 'text', text: 'Edited A' }])
    expect(
      agentSessionContextService.resolveBranchContextTx(dbh.db, sessionId, newId).branchContext?.row
    ).toMatchObject({ status: 'pending', handoffStatus: 'pending', handoffCutoffMessageId: messageId })
  })

  it('falls back to a rebuilt edit when native history preparation fails', async () => {
    beforeForkResult = async () => {
      throw new AgentSessionForkError('history_changed')
    }
    const head = agentSessionMessageService.captureHead(sessionId)
    const input = agentSessionMessageService.saveMessage({
      sessionId,
      parentId: head,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edit me' }] } }
    })
    const target = {
      messageId: input.id,
      version: agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, input.id).version
    }
    const newId = await new AgentSessionForkOperations().edit(
      sessionId,
      target,
      async () => {},
      (tx, nativeSessionId, _nativeContextId, _sourceBackendId, nativeEdit) => {
        expect(nativeEdit).toBe(false)
        const saved = agentSessionMessageService.saveMessagesTx(tx, {
          sessionId,
          messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited' }] } }]
        })[0]
        const reserved = reserveDurableBranchTx(tx, sessionId, saved.id, nativeSessionId)
        agentSessionMessageService.stampMessageContextTx(tx, sessionId, [saved.id], reserved.id)
        return saved.id
      }
    )
    expect(
      agentSessionMessageService
        .listSessionMessages(sessionId)
        .items.toReversed()
        .map((row) => row.id)
    ).toEqual([messageId, newId])
    expect(
      agentSessionContextService.resolveBranchContextTx(dbh.db, sessionId, newId).branchContext?.row
    ).toMatchObject({ status: 'pending', handoffStatus: 'pending', handoffCutoffMessageId: messageId })
    expect(await readForkResources()).toEqual([])
  })

  it('replaces inherited links with the direct parent only at the new fork boundary', async () => {
    const childId = await new AgentSessionForkOperations().fork(sessionId, messageId)
    const nextMessageId = randomUUID()
    agentSessionMessageService.saveMessage({
      sessionId: childId,
      contextId: agentSessionContextService.resolveBranchContextTx(
        dbh.db,
        childId,
        agentSessionMessageService.captureHead(childId)
      ).branchContext?.row.id,
      runtimeAnchor: { checkpoint: durableCheckpoint('5', CHILD_BACKEND_ID) },
      message: {
        id: nextMessageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Next answer' }] }
      }
    })
    publishedFile = path.join(directory, 'native', 'grandchild.jsonl')
    const grandchildId = await new AgentSessionForkOperations().fork(childId, nextMessageId)
    const messages = agentSessionMessageService.listSessionMessages(grandchildId).items
    expect(messages.toReversed().map((message) => message.data.parts)).toEqual([
      [{ type: 'text', text: 'Preserved answer' }],
      [
        { type: 'text', text: 'Next answer' },
        { type: 'data-agent-session-fork', data: { sourceSessionId: childId } }
      ]
    ])
  })

  it.each(['database-failure', 'invalid-checkpoint'] as const)(
    'rolls back unpublished child rows and files: %s',
    async (scenario) => {
      invalidCheckpoint = scenario === 'invalid-checkpoint'
      if (scenario === 'database-failure') {
        dbh.sqlite.exec(`CREATE TRIGGER reject_fork_messages BEFORE INSERT ON agent_session_message
        BEGIN SELECT RAISE(ABORT, 'message commit failed'); END`)
      }
      const notifications: string[] = []
      vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation((ids) => notifications.push(...ids))
      await expect(new AgentSessionForkOperations().fork(sessionId, messageId)).rejects.toThrow()
      expect(dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()).toEqual([{ id: sessionId }])
      expect(
        dbh.db
          .select({ id: agentSessionMessageTable.id })
          .from(agentSessionMessageTable)
          .where(ne(agentSessionMessageTable.role, 'root'))
          .all()
      ).toEqual([{ id: messageId }])
      expect(notifications).toEqual([])
      expect(await readForkResources()).toEqual([])
      expect(await readdir(forkRoot)).toEqual([])
      await expect(readFile(publishedFile)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )

  it.each(['before-fork', 'before-publication'])('rejects an archived source: %s', async (stage) => {
    const archive = () => {
      dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, sessionId)).run()
    }
    if (stage === 'before-fork') archive()
    else beforeForkResult = async () => archive()

    await expect(new AgentSessionForkOperations().fork(sessionId, messageId)).rejects.toMatchObject({
      reason: 'source_missing'
    })
    expect(dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()).toEqual([{ id: sessionId }])
    expect(await readForkResources()).toEqual([])
    await expect(readFile(publishedFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not clean an in-flight operation while recovering deleted sessions', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    beforeForkResult = async () => {
      entered.resolve()
      await release.promise
    }
    const owner = new AgentSessionForkOperations()
    const pending = owner.fork(sessionId, messageId)
    try {
      await entered.promise
      await owner.recover()
      const resources = (await readForkResources())[0]
      expect(
        await readFile(
          path.join(resources.artifactDirectory, (await readdir(resources.artifactDirectory))[0], 'native.jsonl'),
          'utf8'
        )
      ).toBe('native child history')
    } finally {
      release.resolve()
    }
    const childId = await pending
    expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBe('native-child')
  })

  it('refuses to publish a runtime artifact from outside the fork artifact directory', async () => {
    artifactSourceFor = (artifactDirectory) => path.join(`${artifactDirectory}-sibling`, 'native.jsonl')
    await expect(new AgentSessionForkOperations().fork(sessionId, messageId)).rejects.toThrow(
      'Unowned SDK fork artifact'
    )
    expect(dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()).toEqual([{ id: sessionId }])
    await expect(readFile(publishedFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rolls back published files if persisting their ownership fails, then allows retry', async () => {
    const write = fileUtils.atomicWriteFile
    const injected = vi.spyOn(fileUtils, 'atomicWriteFile').mockImplementation(async (file, data, options) => {
      if (JSON.parse(String(data)).published[0]?.identity) throw new Error('resource write failed')
      await write(file, data, options)
    })
    await expect(new AgentSessionForkOperations().fork(sessionId, messageId)).rejects.toThrow('resource write failed')
    expect(dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()).toEqual([{ id: sessionId }])
    expect(await readForkResources()).toEqual([])
    await expect(readFile(publishedFile)).rejects.toMatchObject({ code: 'ENOENT' })
    injected.mockRestore()
    const childId = await new AgentSessionForkOperations().fork(sessionId, messageId)
    expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBe('native-child')
    expect(await readFile(publishedFile, 'utf8')).toBe('native child history')
  })

  it('recovers staged resources after restart without a database operation record', async () => {
    const operationId = randomUUID()
    const artifactDirectory = path.join(forkRoot, operationId)
    await mkdir(artifactDirectory, { recursive: true })
    const resources = {
      version: 1 as const,
      operationId,
      targetSessionId: randomUUID(),
      createdAt: Date.now(),
      artifactDirectory,
      artifactIdentity: await forkFileIdentity(artifactDirectory),
      published: []
    }
    await writeFile(path.join(artifactDirectory, 'partial.jsonl'), 'unfinished native fork')
    await writeForkResources(resources)
    await new AgentSessionForkOperations().recover()
    expect(await readdir(forkRoot)).toEqual([])
    expect(dbh.db.select().from(appStateTable).all()).toEqual([])
  })

  it('aborts a task-run fork when the caller signal aborts before publication', async () => {
    const entered = Promise.withResolvers<void>()
    const controller = new AbortController()
    beforeForkResult = async (input) => {
      entered.resolve()
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve(), { once: true }))
    }

    const pending = new AgentSessionForkOperations().fork(
      sessionId,
      messageId,
      { taskId: 'task-1', name: 'Digest' },
      controller.signal
    )
    await entered.promise
    controller.abort(new Error('task timed out'))

    await expect(pending).rejects.toThrow('task timed out')
    expect(dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()).toEqual([{ id: sessionId }])
    expect(await readForkResources()).toEqual([])
  })
})
