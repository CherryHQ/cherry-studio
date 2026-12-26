import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase, seedSessionRoot } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobTable } from '@data/db/schemas/job'
import { assistantAssignmentTable, assistantProjectTable, assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { attachAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { aiHandlers } from '@main/ipc/handlers/ai'
import { aiRequestSchemas } from '@shared/ipc/schemas/ai'

import { agentArchiveWorkspaceJobHandler } from '../agentArchiveWorkspaceJobHandler'
import { AgentLifecycleService, AgentSessionArchiveBusyError } from '../AgentLifecycleService'
import { sweepAgentOrphans } from '../agentOrphanSweep'
import * as workspaceArchive from '../agentWorkspaceStorage'
import { AgentWorkspaceStorageService } from '../AgentWorkspaceStorageService'

let agentWorkspaceStorageService: AgentWorkspaceStorageService

const mocks = vi.hoisted(() => ({
  abortAndDrain: vi.fn(async () => {}),
  kick: vi.fn(),
  busyForArchive: vi.fn().mockReturnValue(false),
  closeSession: vi.fn().mockResolvedValue(undefined),
  closeSessionForArchive: vi.fn().mockResolvedValue(undefined),
  enqueueTx: vi.fn(),
  cancelJob: vi.fn().mockResolvedValue({ outcome: 'cancelled' }),
  suspendQueue: vi.fn(() => ({ dispose: vi.fn() })),
  waitForLocalExecution: vi.fn<(id: string, timeoutMs: number) => Promise<boolean>>(async () => true),
  pauseDispose: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiStreamManager: {
      isWriteQuiesced: false,
      withDispatchLock: (_id: string, operation: () => Promise<unknown>) => operation(),
      hasUnsettledTopicWork: () => false,
      abortAndDrain: mocks.abortAndDrain,
      pauseRuntimeTurn: () => {}
    },
    AgentSessionRuntimeService: {
      retryWorkspaceCleanup: vi.fn(),
      cancelSessionForks: async () => {},
      recoverSessionForks: async () => {},
      isSessionBusy: () => false,
      isSessionBusyForArchive: mocks.busyForArchive,
      closeSession: mocks.closeSession,
      closeSessionForArchive: mocks.closeSessionForArchive
    },
    AgentSessionDeliveryService: {
      // The real disposable is idempotent — repeated dispose() is a no-op.
      pause: () => {
        let disposed = false
        return {
          dispose: () => {
            if (disposed) return
            disposed = true
            mocks.pauseDispose()
          }
        }
      },
      drainSessionQueues: async () => {},
      kick: mocks.kick
    },
    ChannelManager: { reconcileAgent: () => {} },
    JobManager: {
      syncJobScheduleTimerById: () => {},
      enqueue: (type: string, input: unknown, opts: unknown) => mocks.enqueueTx(undefined, type, input, opts),
      enqueueTx: mocks.enqueueTx,
      cancel: mocks.cancelJob,
      suspendQueue: mocks.suspendQueue,
      waitForLocalExecution: mocks.waitForLocalExecution
    }
  } as Parameters<typeof mockApplicationFactory>[0])
})

describe(`Agent lifecycle workspace persistence (${process.platform})`, () => {
  const dbh = setupTestDatabase()
  let root: string
  let lifecycle: AgentLifecycleService

  beforeEach(async () => {
    BaseService.resetInstances()
    agentWorkspaceStorageService = new AgentWorkspaceStorageService()
    MockApplicationUtils.setService('AgentWorkspaceStorageService', agentWorkspaceStorageService)
    mocks.closeSession.mockResolvedValue(undefined)
    mocks.busyForArchive.mockReturnValue(false)
    mocks.closeSessionForArchive.mockResolvedValue(undefined)
    vi.mocked(application.get('TerminalService').closeConversation).mockResolvedValue([])
    root = await mkdtemp(path.join(os.tmpdir(), 'lifecycle-workspace-'))
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'feature.agents.system_workspaces' || key === 'feature.agents.data'
        ? filename
          ? path.join(root, filename)
          : root
        : getPath(key, filename)
    )
    lifecycle = new AgentLifecycleService()
    MockApplicationUtils.setService('AgentLifecycleService', lifecycle)
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent', name: 'Agent', type: 'claude-code', instructions: '', orderKey: 'a0' })
      .run()
    for (const type of ['system', 'user'] as const) {
      const workspace = path.join(root, '2026-10-12', type)
      await mkdir(workspace, { recursive: true })
      await writeFile(path.join(workspace, 'output.txt'), `${type} output`)
      dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: type, name: type, type, path: workspace, orderKey: type === 'system' ? 'a0' : 'a1' })
        .run()
      dbh.db
        .insert(agentSessionTable)
        .values({
          id: type,
          agentId: 'agent',
          workspaceId: type,
          name: type,
          orderKey: type === 'system' ? 'a0' : 'a1'
        })
        .run()
    }
  })

  it('rejects deletion of managed sessions before cancelling or draining ordinary work', async () => {
    dbh.db.update(agentSessionTable).set({ purpose: 'worker' }).where(eq(agentSessionTable.id, 'system')).run()
    const cancelOwnedBy = vi.mocked(application.get('AgentDelegationService').cancelOwnedBy)
    cancelOwnedBy.mockClear()
    mocks.abortAndDrain.mockClear()

    await expect(lifecycle.archiveSessions(['user', 'system'])).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(lifecycle.deleteWorkspace('system')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(lifecycle.deleteActiveAgentPermanently('agent', true)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(cancelOwnedBy).not.toHaveBeenCalled()
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
    expect(
      dbh.db.select({ id: agentSessionTable.id, deletedAt: agentSessionTable.deletedAt }).from(agentSessionTable).all()
    ).toEqual([
      { id: 'system', deletedAt: null },
      { id: 'user', deletedAt: null }
    ])

    await expect(lifecycle.archiveAgentSessions('agent')).resolves.toEqual({ deletedIds: ['user'] })
    expect(agentSessionService.getById('system').id).toBe('system')
  })

  function seedAssignment() {
    const messages = agentSessionMessageService
    const pa = personalAssistantService
    const global = pa.ensureGlobal()
    pa.enableProject({ workspaceId: 'user' })
    const project = pa.ensureProjectCoordinator('user')
    const source = messages.saveMessage({
      sessionId: global.mainSessionId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Keep the workspace result' }] } }
    })
    const reply = messages.saveMessage({
      sessionId: global.mainSessionId,
      message: { role: 'assistant', data: { parts: [] } }
    })
    messages.linkReply(global.mainSessionId, [source.id], reply.id)
    const start = dbh.db.transaction((tx) =>
      messages.acceptCoordinatorNoticeTx(tx, {
        senderAgentId: global.agentId,
        senderSessionId: global.mainSessionId,
        senderMessageId: reply.id,
        receiverSessionId: project.mainSessionId,
        content: 'Keep the workspace result'
      })
    )
    const projectReply = messages.saveMessage({
      sessionId: project.mainSessionId,
      message: { role: 'assistant', data: { parts: [] } }
    })
    const child = dbh.db.transaction((tx) =>
      messages.acceptCoordinatorDeliveryTx(tx, {
        senderAgentId: project.agentId,
        senderSessionId: project.mainSessionId,
        senderMessageId: projectReply.id,
        receiverSessionId: 'user',
        receiverPurpose: 'ordinary',
        content: 'Retain the result'
      })
    )
    dbh.db
      .insert(assistantWorkTable)
      .values([
        {
          deliveryId: start.id,
          workRef: 'project',
          revision: 1,
          ownerSessionId: global.mainSessionId,
          sourceId: source.id,
          item: 1,
          fingerprint: 'project',
          title: 'Project',
          sessionId: project.mainSessionId,
          agentId: project.agentId,
          workspaceId: 'user'
        },
        {
          deliveryId: child.id,
          workRef: 'child',
          revision: 1,
          ownerSessionId: project.mainSessionId,
          sourceId: start.id,
          item: 1,
          fingerprint: 'child',
          title: 'Child',
          sessionId: 'user',
          agentId: 'agent',
          workspaceId: 'user',
          parentDeliveryId: start.id
        }
      ])
      .run()
    dbh.db
      .insert(assistantAssignmentTable)
      .values({
        deliveryId: start.id,
        acceptance: 'Retain result',
        replyAnchor: reply.id,
        projectRevision: 1,
        deadlineAt: Date.now() + 1000
      })
      .run()
    return { project, global, start, child, messages }
  }

  it('leaves the assignment open if cancellation cannot drain the target', async () => {
    const { project, start } = seedAssignment()
    mocks.abortAndDrain.mockRejectedValueOnce(new Error('still executing'))
    await expect(lifecycle.deleteWorkspace('user')).rejects.toThrow('still executing')
    expect(dbh.db.select().from(assistantAssignmentTable).get()).toMatchObject({ deliveryId: start.id, outcome: null })
    expect(personalAssistantService.ensureProjectCoordinator('user')).toEqual(project)
    expect(lifecycle.isAssignmentTargetLocked(project.mainSessionId)).toBe(false)
  })

  it('rolls back assignment cancellation and agent removal together if deleting the workspace fails', async () => {
    const { project, start } = seedAssignment()
    vi.spyOn(agentWorkspaceService, 'deleteByIdTx').mockImplementationOnce(() => {
      throw new Error('delete failed')
    })
    await expect(lifecycle.deleteWorkspace('user')).rejects.toThrow('delete failed')
    expect(dbh.db.select().from(assistantAssignmentTable).get()).toMatchObject({ deliveryId: start.id, outcome: null })
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.deliveryInReplyTo, start.id))
        .get()
    ).toBeUndefined()
    expect(personalAssistantService.ensureProjectCoordinator('user')).toEqual(project)
  })

  it('refuses a project agent shared outside the workspace before interrupting its work', async () => {
    const { project } = seedAssignment()
    dbh.db.update(agentSessionTable).set({ agentId: project.agentId }).where(eq(agentSessionTable.id, 'system')).run()
    mocks.abortAndDrain.mockClear()
    await expect(lifecycle.deleteWorkspace('user')).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
    expect(agentSessionService.getById('system').agentId).toBe(project.agentId)
  })

  it('closes project assignments once before retiring their coordinator and child work', async () => {
    const { project, global, start, messages } = seedAssignment()
    await expect(lifecycle.deleteWorkspace('user')).resolves.toEqual({
      deletedIds: expect.arrayContaining(['user', project.mainSessionId])
    })
    const assignment = dbh.db.select().from(assistantAssignmentTable).get()
    expect(assignment).toMatchObject({ deliveryId: start.id, outcome: 'cancelled' })
    expect(assistantPublicationService.work('project')).toMatchObject({ status: 'cancelled', blocker: 'unavailable' })
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.deliveryInReplyTo, start.id))
        .all()
    ).toMatchObject([{ sessionId: global.mainSessionId, id: assignment?.finalDeliveryId, deliveryStatus: 'consumed' }])
    expect(messages.listRecoverableSessionDeliveries()).toEqual([])
    expect(dbh.db.select().from(assistantWorkTable).all()).toMatchObject([{ deliveryId: start.id }])
    expect(personalAssistantService.ensureGlobal()).toEqual(global)
  })

  it('rejects archive and reassignment for an ordinary session still used by a project assignment before stopping work', async () => {
    const { project, start, child, messages } = seedAssignment()
    messages.transitionSessionDelivery(project.mainSessionId, start.id, 'consumed', { expected: ['accepted'] })
    messages.transitionSessionDelivery('user', child.id, 'consumed', { expected: ['accepted'] })
    expect(messages.listRecoverableSessionDeliveries()).toEqual([])
    dbh.db
      .insert(agentTable)
      .values({
        id: 'replacement',
        name: 'Replacement',
        type: 'claude-code',
        instructions: '',
        orderKey: 'a1'
      })
      .run()
    const cancelOwnedBy = vi.mocked(application.get('AgentDelegationService').cancelOwnedBy)
    cancelOwnedBy.mockClear()
    mocks.abortAndDrain.mockClear()
    mocks.closeSessionForArchive.mockClear()
    const locked = { code: 'RESOURCE_LOCKED' }
    await expect(lifecycle.archiveSessions(['user'])).rejects.toMatchObject(locked)
    await expect(lifecycle.deleteActiveSessionsPermanently(['user'])).rejects.toMatchObject(locked)
    await expect(lifecycle.reassignSession('user', { agentId: 'replacement' })).rejects.toMatchObject(locked)
    expect(() => agentSessionService.update('user', { agentId: 'replacement' })).toThrow(
      expect.objectContaining(locked)
    )
    expect(cancelOwnedBy).not.toHaveBeenCalled()
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
    expect(mocks.closeSessionForArchive).not.toHaveBeenCalled()
    expect(agentSessionService.getById('user').agentId).toBe('agent')
    await expect(readFile(path.join(root, '2026-10-12', 'user', 'output.txt'), 'utf8')).resolves.toBe('user output')
    expect(agentSessionService.update('user', { name: 'Renamed' }).name).toBe('Renamed')
    await expect(lifecycle.archiveSessions(['system'])).resolves.toEqual({ deletedIds: ['system'] })
  })

  it('exposes only the overlapping assignment target while an archive waits for cancellation', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.mocked(application.get('AgentDelegationService').cancelOwnedBy).mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
    })
    const archive = lifecycle.archiveSessions(['user'])
    try {
      await entered.promise
      expect(lifecycle.isAssignmentTargetLocked('user')).toBe(true)
      expect(lifecycle.isAssignmentTargetLocked('system')).toBe(false)
    } finally {
      release.resolve()
    }
    await expect(archive).resolves.toEqual({ deletedIds: ['user'] })
    expect(lifecycle.isAssignmentTargetLocked('user')).toBe(false)
  })

  it.each(['active', 'paused', 'archived'] as const)(
    'deletes a %s project, preserving ordinary agents and workspace files',
    async (state) => {
      const workspace = agentWorkspaceService.getById('user')
      const global = personalAssistantService.ensureGlobal()
      dbh.db.insert(assistantProjectTable).values({ workspaceId: 'user' }).run()
      const bound = state === 'active' ? undefined : personalAssistantService.ensureProjectCoordinator('user')
      dbh.db.update(assistantProjectTable).set({ state }).run()
      expect(() => agentSessionService.deleteWorkspaceCascade('user')).toThrow(
        expect.objectContaining({ code: 'RESOURCE_LOCKED' })
      )
      if (bound)
        await expect(lifecycle.archiveSessions([bound.mainSessionId])).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await lifecycle.deleteWorkspace('user')
      expect(dbh.db.select().from(assistantProjectTable).all()).toEqual([])
      expect(agentSessionService.listIdsByWorkspace('user')).toEqual([])
      expect(agentSessionService.getById('system').agentId).toBe('agent')
      expect(personalAssistantService.ensureGlobal()).toEqual(global)
      if (bound) expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, bound.agentId)).get()).toBeUndefined()
      await expect(readFile(path.join(workspace.path, 'output.txt'), 'utf8')).resolves.toBe('user output')
    }
  )

  function startDirect(purpose: 'worker' | 'ordinary') {
    const global = personalAssistantService.ensureGlobal()
    const messages = agentSessionMessageService
    const target = purpose === 'ordinary' ? 'user' : 'worker'
    if (purpose === 'worker')
      dbh.db.transaction((tx) =>
        agentSessionService.createTx(
          tx,
          target,
          { agentId: 'agent', name: 'Worker', workspace: { type: 'user', workspaceId: 'user' } },
          { type: 'conversation', purpose }
        )
      )
    const source = messages.saveMessage({
      sessionId: global.mainSessionId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Check workspace' }] } }
    })
    const reply = messages.saveMessage({
      sessionId: global.mainSessionId,
      message: { role: 'assistant', data: { parts: [] } }
    })
    messages.linkReply(global.mainSessionId, [source.id], reply.id)
    const request = dbh.db.transaction((tx) =>
      messages.acceptCoordinatorDeliveryTx(tx, {
        senderAgentId: global.agentId,
        senderSessionId: global.mainSessionId,
        senderMessageId: reply.id,
        receiverSessionId: target,
        receiverPurpose: purpose,
        content: 'Check workspace'
      })
    )
    dbh.db
      .insert(assistantWorkTable)
      .values({
        workRef: 'work',
        revision: 1,
        ownerSessionId: global.mainSessionId,
        sourceId: source.id,
        item: 1,
        fingerprint: 'work',
        title: 'Work',
        sessionId: target,
        agentId: 'agent',
        workspaceId: 'user',
        deliveryId: request.id
      })
      .run()
    return { target, global, request, messages }
  }

  function completeDirect(purpose: 'worker' | 'ordinary') {
    const { target, global, request, messages } = startDirect(purpose)
    const answer = messages.saveMessage({
      sessionId: target,
      parentId: request.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Finished' }] } }
    })
    messages.linkReply(target, [request.id], answer.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, target, request.id, answer.id))
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: target,
      requestMessageId: request.id,
      assistantMessageId: answer.id,
      outcome: 'success'
    })!
    return { global, receipt, messages }
  }

  it('refuses deletion while the global coordinator is processing a receipt', async () => {
    const { global, receipt, messages } = completeDirect('worker')
    messages.transitionSessionDelivery(global.mainSessionId, receipt.id, 'delivering', { turnRef: 'receiving' })
    mocks.abortAndDrain.mockClear()
    await expect(lifecycle.deleteWorkspace('user')).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
    expect(agentSessionService.getById('worker').workspaceId).toBe('user')
  })

  it.each(['worker', 'ordinary'] as const)('keeps a completed %s result as read-only history', async (purpose) => {
    const { messages } = completeDirect(purpose)
    await lifecycle.deleteWorkspace('user')
    expect(assistantPublicationService.work('work')).toMatchObject({ status: 'completed', blocker: 'unavailable' })
    expect(messages.listRecoverableSessionDeliveries()).toEqual([])
  })

  it.each(['worker', 'ordinary'] as const)(
    'settles pending direct %s work without leaving a retry',
    async (purpose) => {
      const { target, global, request, messages } = startDirect(purpose)
      mocks.kick.mockClear()
      await expect(lifecycle.deleteWorkspace('user')).resolves.toEqual({ deletedIds: expect.arrayContaining([target]) })
      expect(
        dbh.db
          .select()
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.deliveryInReplyTo, request.id))
          .all()
      ).toMatchObject([
        { sessionId: global.mainSessionId, deliveryStatus: 'consumed', delivery: { outcome: 'failed' } }
      ])
      expect(assistantPublicationService.work('work')).toMatchObject({ status: 'cancelled', blocker: 'unavailable' })
      expect(messages.listRecoverableSessionDeliveries()).toEqual([])
      expect(mocks.kick).not.toHaveBeenCalledWith(global.mainSessionId)
      expect(personalAssistantService.ensureGlobal()).toEqual(global)
    }
  )

  it('rejects cross-workspace descendants before draining any session', async () => {
    dbh.db
      .update(agentSessionTable)
      .set({ ownerSessionId: 'user', type: 'background' })
      .where(eq(agentSessionTable.id, 'system'))
      .run()
    mocks.abortAndDrain.mockClear()
    await expect(lifecycle.deleteWorkspace('user')).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
    expect(agentSessionService.getById('system').workspace.id).toEqual('system')
  })

  it('protects both sides of a project binding even if the session loses its agent', async () => {
    dbh.db.update(agentSessionTable).set({ agentId: null }).where(eq(agentSessionTable.id, 'user')).run()
    dbh.db
      .insert(assistantProjectTable)
      .values({ workspaceId: 'user', state: 'archived', agentId: 'agent', mainSessionId: 'user' })
      .run()
    const cancelOwnedBy = vi.mocked(application.get('AgentDelegationService').cancelOwnedBy)
    cancelOwnedBy.mockClear()
    mocks.abortAndDrain.mockClear()

    await expect(lifecycle.deleteWorkspace('user')).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    await expect(lifecycle.archiveSessions(['user'])).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(lifecycle.deleteActiveAgentPermanently('agent', true)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(cancelOwnedBy).not.toHaveBeenCalled()
    expect(mocks.abortAndDrain).not.toHaveBeenCalled()
    expect(agentSessionService.getById('user').workspace.id).toBe('user')
  })

  it('rejects project enable while an admitted workspace deletion is cancelling work', async () => {
    const cancelStarted = Promise.withResolvers<void>()
    const allowCancellation = Promise.withResolvers<void>()
    vi.mocked(application.get('AgentDelegationService').cancelOwnedBy).mockImplementationOnce(async () => {
      cancelStarted.resolve()
      await allowCancellation.promise
    })

    const deletion = lifecycle.deleteWorkspace('user')
    try {
      await Promise.race([cancelStarted.promise, deletion])
      await expect(lifecycle.deleteWorkspace('user')).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
      expect(() =>
        agentSessionService.create({ agentId: 'agent', name: 'Late', workspace: { type: 'user', workspaceId: 'user' } })
      ).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }))
      expect(() => personalAssistantService.enableProject({ workspaceId: 'user' })).toThrow(
        expect.objectContaining({ code: 'RESOURCE_LOCKED' })
      )
    } finally {
      allowCancellation.resolve()
      await deletion.catch(() => {})
    }
    await expect(deletion).resolves.toEqual({ deletedIds: ['user'] })
    expect(dbh.db.select().from(assistantProjectTable).all()).toEqual([])
  })

  it('rejects a same-workspace request once the conversation has messages', async () => {
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'system'),
      id: 'existing-message',
      sessionId: 'system',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'Existing message' }] },
      status: 'success'
    })
    await expect(lifecycle.setSessionWorkspace('system', { type: 'system' })).rejects.toMatchObject({
      code: 'INVALID_OPERATION'
    })
  })

  it('retains the directory until runtime cleanup succeeds', async () => {
    const storage = agentWorkspaceStorageService
    const id = await storage.acquireUsage({
      sessionId: 'system',
      cwd: path.join(root, '2026-10-12', 'system'),
      owner: { kind: 'runtime', contextId: 'root' }
    })
    storage.markUsageUnconfirmed(id)
    vi.mocked(application.get('AgentSessionRuntimeService').retryWorkspaceCleanup)
      .mockRejectedValueOnce(new Error('still closing'))
      .mockResolvedValueOnce(true)
    await expect(lifecycle.retryWorkspaceCleanup(id)).rejects.toThrow('still closing')
    expect(storage.listUnconfirmedUsage()).toMatchObject([{ id }])
    expect(await lifecycle.retryWorkspaceCleanup(id)).toEqual({ status: 'confirmed' })
    expect(storage.listUnconfirmedUsage()).toEqual([])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    BaseService.resetInstances()
    await rm(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    // Explicit even though afterEach's restoreAllMocks already resets plain
    // vi.fn history: per-test call-count assertions must never depend on the
    // reset mechanism's coverage.
    mocks.closeSessionForArchive.mockClear()
    mocks.closeSession.mockClear()
    mocks.busyForArchive.mockClear()
    mocks.enqueueTx.mockReset()
    mocks.suspendQueue.mockClear().mockReturnValue({ dispose: vi.fn() })
    // Mirror the real JobManager contract: wait until a locally running row
    // settles (or return true immediately when not executing locally).
    mocks.waitForLocalExecution.mockReset().mockImplementation(async (id: string, timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const row = dbh.db.select().from(jobTable).where(eq(jobTable.id, id)).get()
        if (!row || row.status !== 'running') return true
        if (timeoutMs <= 0 || Date.now() >= deadline) return false
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    })
    mocks.cancelJob.mockClear()
    mocks.pauseDispose.mockClear()
  })

  /** Replay every queued archive task through the real job handler (the JobManager stub only captures enqueues). */
  const flushArchiveJobs = async () => {
    const calls = mocks.enqueueTx.mock.calls.filter((call) => call[1] === 'agent.archive-system-workspace')
    for (const call of calls) {
      await agentArchiveWorkspaceJobHandler.execute({
        jobId: 'test-job',
        input: call[2] as { sessionId: string },
        signal: new AbortController().signal,
        logger: loggerService.withContext('test')
      } as never)
    }
    mocks.enqueueTx.mockClear()
  }

  it('reuses a placeholder without closing restored sessions or removing their workspace files', async () => {
    const terminal = vi.mocked(application.get('TerminalService').closeConversation)
    terminal.mockClear()
    dbh.db.update(agentSessionTable).set({ name: '', updatedAt: 100 }).where(eq(agentSessionTable.id, 'system')).run()
    agentSessionService.update('system', { completed: true })
    dbh.db.update(agentWorkspaceTable).set({ type: 'system' }).where(eq(agentWorkspaceTable.id, 'user')).run()
    dbh.db.update(agentSessionTable).set({ name: '', updatedAt: 300 }).where(eq(agentSessionTable.id, 'user')).run()
    agentSessionService.update('system', { completed: false })

    const result = await lifecycle.reuseOrCreateSession({ agentId: 'agent', workspace: { type: 'system' } })

    expect(result).toMatchObject({ session: { id: 'user' }, created: false, deletedDuplicateSessionIds: [] })
    for (const id of ['system', 'user']) {
      expect(agentSessionService.getById(id)).toMatchObject({ id, completedAt: null, workspaceId: id })
      expect(await readFile(path.join(root, '2026-10-12', id, 'output.txt'), 'utf8')).toBe(`${id} output`)
    }
    expect(terminal).not.toHaveBeenCalled()
    expect(mocks.closeSession).not.toHaveBeenCalled()
    expect(mocks.closeSessionForArchive).not.toHaveBeenCalled()
  })

  it('retains workspace files while terminal scope cleanup remains unconfirmed', async () => {
    const terminal = vi.mocked(application.get('TerminalService').closeConversation)
    terminal.mockResolvedValue([{ cleanup: 'unconfirmed' } as Awaited<ReturnType<typeof terminal>>[number]])
    await lifecycle.archiveSessions(['system'])
    expect(await readFile(path.join(root, '2026-10-12', 'system', 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(path.join(root, '2026-10-12', 'system.tar.gz'))).toBe(false)
  })

  const workspacePath = (root: string, id: string) => path.join(root, '2026-10-12', id)
  const registerWorkspace = async (workspacePath: string) => {
    return aiHandlers['ai.agent.workspace.register'](
      aiRequestSchemas['ai.agent.workspace.register'].input.parse({ path: workspacePath }),
      { senderId: 'test-window' }
    )
  }

  // The option reaches the conversations linked to the task, bound or reported into, nothing else.
  it.each([false, true])('archives related conversations only when asked (deleteConversations: %s)', async (asked) => {
    const task = jobScheduleService.create({
      type: 'agent.task',
      name: 'digest',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId: 'agent', prompt: 'run' },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    const conversation = (name: string) =>
      agentSessionService.create({ agentId: 'agent', name, workspace: { type: 'user', workspaceId: 'user' } }).id
    const [bound, reported, unrelated] = ['bound', 'reported', 'unrelated'].map(conversation)
    dbh.db.transaction((tx) => {
      agentTaskConversationService.bindTx(tx, task.id, bound)
      agentTaskConversationService.linkTx(tx, task.id, reported)
    })

    await lifecycle.deleteTaskWithSessions(task.id, { deleteConversations: asked })

    expect(jobScheduleService.getById(task.id)).toBeNull()
    const archived = agentSessionService.listByCursor({ inTrash: true }).items.map((s) => s.id)
    expect(archived.sort()).toEqual(asked ? [bound, reported].sort() : [])
    expect(agentSessionService.getById(unrelated).deletedAt).toBeUndefined()
  })

  describe('deleting a task with its related conversations', () => {
    const createTask = (name: string) =>
      jobScheduleService.create({
        type: 'agent.task',
        name,
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: { agentId: 'agent', prompt: 'run' },
        catchUpPolicy: { kind: 'skip-missed' }
      }).id
    const conversation = (name: string) =>
      agentSessionService.create({ agentId: 'agent', name, workspace: { type: 'user', workspaceId: 'user' } }).id
    const bind = (sessionId: string, taskId: string) =>
      dbh.db.transaction((tx) => agentTaskConversationService.bindTx(tx, taskId, sessionId))

    // Catches a chosen conversation that is still replying being cut off instead of blocking the deletion.
    it('keeps the task and its conversations while one of them is still replying', async () => {
      const taskId = createTask('digest')
      const bound = conversation('bound')
      bind(bound, taskId)
      mocks.busyForArchive.mockImplementation((sessionId: string) => sessionId === bound)

      await expect(lifecycle.deleteTaskWithSessions(taskId, { deleteConversations: true })).rejects.toBeInstanceOf(
        AgentSessionArchiveBusyError
      )
      expect(jobScheduleService.getById(taskId)).not.toBeNull()
      expect(agentSessionService.getById(bound).deletedAt).toBeUndefined()
    })

    // Catches another task still showing a bound conversation that this deletion archived.
    it('refreshes another task whose bound conversation the deletion archives', async () => {
      const [taskId, otherTaskId] = [createTask('digest'), createTask('inbox')]
      const shared = conversation('shared')
      bind(shared, otherTaskId)
      dbh.db.transaction((tx) => {
        agentTaskConversationService.linkTx(tx, otherTaskId, shared)
        agentTaskConversationService.linkTx(tx, taskId, shared)
      })
      const notify = vi.spyOn(agentTaskService, 'notifyReadModelChange')

      await lifecycle.deleteTaskWithSessions(taskId, { deleteConversations: true })

      const archived = dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, shared)).get()
      expect(archived).toMatchObject({ deletedAt: expect.any(Number) })
      expect(
        dbh.db
          .select({
            taskId: agentTaskConversationTable.taskId,
            isBound: agentTaskConversationTable.isBound,
            hasDelivered: agentTaskConversationTable.hasDelivered
          })
          .from(agentTaskConversationTable)
          .all()
      ).toEqual([{ taskId: otherTaskId, isBound: false, hasDelivered: true }])
      expect(notify.mock.calls.flatMap(([taskIds]) => taskIds)).toContain(otherTaskId)
    })

    // Catches rebinding a task away from an existing conversation before any report was delivered leaving it marked related.
    it('does not archive an existing conversation that was unbound before receiving any report', async () => {
      const taskId = createTask('digest')
      const original = conversation('original')
      const next = conversation('next')
      bind(original, taskId)
      dbh.db.transaction((tx) => {
        agentTaskConversationService.unbindTaskTx(tx, taskId)
        agentTaskConversationService.bindTx(tx, taskId, next)
      })

      expect(agentTaskService.listRelatedConversationIds(taskId)).toEqual([next])
      await lifecycle.deleteTaskWithSessions(taskId, { deleteConversations: true })

      expect(agentSessionService.getById(original).deletedAt).toBeUndefined()
      expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, next)).get()?.deletedAt).toEqual(
        expect.any(Number)
      )
    })

    // Catches rejected deletion destroying retained background run sessions or cancelling active runs prematurely.
    it('preserves retained background run sessions and skips admission callback when a chosen conversation is busy', async () => {
      const taskId = createTask('digest')
      const bound = conversation('bound')
      bind(bound, taskId)
      const backgroundRun = agentSessionService.create(
        { agentId: 'agent', name: 'failed-run', workspace: { type: 'system' } },
        'background',
        taskId
      )
      const onAdmitted = vi.fn(async () => {})
      mocks.busyForArchive.mockImplementation((sessionId: string) => sessionId === bound)

      await expect(
        lifecycle.deleteTaskWithSessions(taskId, { deleteConversations: true, onAdmitted })
      ).rejects.toBeInstanceOf(AgentSessionArchiveBusyError)
      expect(onAdmitted).not.toHaveBeenCalled()
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, backgroundRun.id)).get()
      ).toBeDefined()
    })

    // Catches a concurrent rebind while closing admitted sessions archiving a conversation that was never locked or checked.
    it('archives only the admitted conversation snapshot if the task is rebound mid-close', async () => {
      const taskId = createTask('digest')
      const original = conversation('original')
      const rebound = conversation('rebound')
      bind(original, taskId)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      mocks.closeSessionForArchive.mockImplementationOnce(async () => {
        // Simulate rebinding the task to a fresh conversation while closing the original one.
        dbh.db.transaction((tx) => agentTaskConversationService.unbindTaskTx(tx, taskId))
        bind(rebound, taskId)
        await gate
      })

      const deletion = lifecycle.deleteTaskWithSessions(taskId, { deleteConversations: true })
      release()
      await deletion

      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, original)).get()?.deletedAt
      ).toEqual(expect.any(Number))
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, rebound)).get()?.deletedAt
      ).toBeNull()
    })
  })

  const createChild = (ownerSessionId: string) => {
    const id = dbh.db.transaction((tx) => agentSessionService.createChildArchiveTx(tx, ownerSessionId, 'Child'))
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, id),
      id: `${id}-result`,
      sessionId: id,
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'Child result' }] },
      status: 'success'
    })
    return id
  }

  it.each(['system', 'user'] as const)(
    'preserves a reassigned %s root and its child history when deleting the former agent',
    async (type) => {
      dbh.db
        .insert(agentTable)
        .values({ id: 'replacement', name: 'Replacement', type: 'claude-code', instructions: '', orderKey: 'a1' })
        .run()
      const childId = createChild(type)
      agentSessionService.update(type, { agentId: 'replacement' })

      await lifecycle.deleteActiveAgentPermanently('agent', true)

      expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()).toBeUndefined()
      for (const id of [type, childId]) {
        expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, id)).get()).toMatchObject({
          agentId: 'replacement',
          deletedAt: null
        })
      }
      expect(
        attachAgentSessionMessagePartsTx(
          dbh.db,
          dbh.db
            .select()
            .from(agentSessionMessageTable)
            .where(eq(agentSessionMessageTable.id, `${childId}-result`))
            .all()
        )[0]
      ).toMatchObject({ data: { parts: [{ type: 'text', text: 'Child result' }] } })
      expect(await readFile(path.join(workspacePath(root, type), 'output.txt'), 'utf8')).toBe(`${type} output`)

      await lifecycle.deleteActiveAgentPermanently('replacement', true)

      expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
      expect(dbh.db.select().from(agentSessionMessageTable).all()).toHaveLength(0)
      expect(existsSync(workspacePath(root, type))).toBe(type === 'user')
    }
  )

  it.each(['purge', 'retention'] as const)(
    'keeps private child archives tied to their ordinary owner through restore and %s',
    async (mode) => {
      const messages = agentSessionMessageService
      const parent = 'user'
      const global = personalAssistantService.ensureGlobal()
      const source = messages.saveMessage({
        sessionId: global.mainSessionId,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'Prepare a report' }] } }
      })
      const request = dbh.db.transaction((tx) =>
        messages.acceptCoordinatorDeliveryTx(tx, {
          senderAgentId: global.agentId,
          senderSessionId: global.mainSessionId,
          senderMessageId: source.id,
          receiverSessionId: parent,
          receiverPurpose: 'ordinary',
          content: 'Prepare a report'
        })
      )
      const answer = messages.saveMessage({
        sessionId: parent,
        parentId: request.id,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, parent, request.id, answer.id))
      const child = createChild(parent)
      messages.saveMessage({
        sessionId: parent,
        message: { id: answer.id, role: 'assistant', status: 'success', data: { parts: [] } }
      })
      expect(
        messages.finalizeSessionDelivery({
          requestSessionId: parent,
          requestMessageId: request.id,
          assistantMessageId: answer.id,
          outcome: 'success'
        })?.delivery?.coordinated
      ).toBe(true)

      const row = (id: string) => dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, id)).get()
      const hidden = { code: 'NOT_FOUND' }
      await expect(lifecycle.archiveSessions([parent, child])).rejects.toMatchObject(hidden)
      expect(row(parent)?.deletedAt).toBeNull()
      await lifecycle.archiveSessions([parent])
      expect(row(parent)?.deletedAt).toEqual(expect.any(Number))
      expect(row(child)?.deletedAt).toBe(row(parent)?.deletedAt)
      await expect(lifecycle.restoreSession(child)).rejects.toMatchObject(hidden)
      await expect(lifecycle.purgeSessions([child])).rejects.toMatchObject(hidden)
      await lifecycle.restoreSession(parent)
      expect(row(child)?.deletedAt).toBeNull()
      expect(messages.getSessionMessage(child, `${child}-result`).data.parts).toMatchObject([{ text: 'Child result' }])
      await expect(lifecycle.archiveSessions([child])).rejects.toMatchObject(hidden)

      await lifecycle.archiveSessions([parent])
      if (mode === 'purge') await lifecycle.purgeSessions([parent])
      else await lifecycle.purgeExpiredSessions(Number.MAX_SAFE_INTEGER, 10)
      expect(row(parent)).toBeUndefined()
      expect(row(child)).toBeUndefined()
      expect(row(global.mainSessionId)?.deletedAt).toBeNull()
    }
  )

  it('restores the shared workspace once and restores child history with the agent', async () => {
    const childIds = ['system', 'user'].map(createChild)
    await lifecycle.archiveAgent('agent', { archiveSessions: true })
    await flushArchiveJobs()
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)

    await lifecycle.restoreAgent('agent')

    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()?.deletedAt).toBeNull()
    for (const id of ['system', 'user', ...childIds]) {
      expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, id)).get()?.deletedAt).toBeNull()
    }
    for (const id of childIds) {
      expect(
        attachAgentSessionMessagePartsTx(
          dbh.db,
          dbh.db
            .select()
            .from(agentSessionMessageTable)
            .where(eq(agentSessionMessageTable.id, `${id}-result`))
            .all()
        )[0]
      ).toMatchObject({ data: { parts: [{ type: 'text', text: 'Child result' }] } })
    }
    const workspace = workspacePath(root, 'system')
    expect(await readFile(path.join(workspace, 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(`${workspace}.tar.gz`)).toBe(false)
    expect(existsSync(`${workspace}.storage.json`)).toBe(false)
  })

  it.each(['purge', 'retention'] as const)('never lets child %s remove its root workspace', async (mode) => {
    const childId = createChild('system')
    dbh.db.transaction((tx) => agentSessionService.trashByIdsTx(tx, [childId]))

    if (mode === 'purge') await lifecycle.purgeSessions([childId])
    else await lifecycle.purgeExpiredSessions(Number.MAX_SAFE_INTEGER, 10)

    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, childId)).get()).toBeUndefined()
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()).toMatchObject({
      deletedAt: null,
      workspaceId: 'system'
    })
    expect(dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, 'system')).get()).toBeDefined()
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
  })

  it('registers through IPC idempotently without renaming an existing workspace', async () => {
    const registeredPath = path.join(root, 'registered-project')
    const register = (name: string) =>
      aiHandlers['ai.agent.workspace.register'](
        aiRequestSchemas['ai.agent.workspace.register'].input.parse({ path: registeredPath, name }),
        { senderId: 'test-window' }
      )
    const first = await register('Project')
    const second = await register('Ignored rename')
    expect(second.id).toBe(first.id)
    expect(second.name).toBe('Project')
    expect(
      dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.path, registeredPath)).all()
    ).toHaveLength(1)
  })

  it.each(['archive', 'purge', 'retention'] as const)(
    'preserves a registered descendant user workspace through %s and sweeps',
    async (mode) => {
      const parent = workspacePath(root, 'system')
      const nested = path.join(parent, 'project')
      await mkdir(nested)
      await writeFile(path.join(nested, 'keep.txt'), 'user work')
      const workspace = await registerWorkspace(nested)
      const session = agentSessionService.create({
        agentId: 'agent',
        name: 'Nested',
        workspace: { type: 'user', workspaceId: workspace.id }
      })
      await lifecycle.archiveSessions(['system'])
      if (mode === 'purge') await lifecycle.purgeSessions(['system'])
      if (mode === 'retention') await lifecycle.purgeExpiredSessions(Number.MAX_SAFE_INTEGER, 10)
      const stale = new Date(Date.now() - 3_600_000)
      for (const target of [path.join(nested, 'keep.txt'), nested, path.join(parent, 'output.txt'), parent])
        await utimes(target, stale, stale)
      await lifecycle.sweepOrphans()
      await lifecycle.sweepOrphans()
      expect(await readFile(path.join(nested, 'keep.txt'), 'utf8')).toBe('user work')
      expect(existsSync(`${parent}.tar.gz`)).toBe(false)
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()?.deletedAt
      ).toBeNull()
      expect(
        dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, workspace.id)).get()?.path
      ).toBe(nested)
    }
  )

  it('protects descendant workspaces registered through a directory alias', async () => {
    const parent = workspacePath(root, 'system')
    const alias = path.join(root, 'alias')
    await mkdir(path.join(parent, 'project'))
    await symlink(parent, alias, 'junction')
    await registerWorkspace(path.join(alias, 'project'))
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    expect(await readFile(path.join(parent, 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(`${parent}.tar.gz`)).toBe(false)
  })

  it('releases the storage reservation when strict runtime shutdown fails', async () => {
    // The archive acknowledgement runs the strict close first (issue #21645);
    // the background pack closes again at the worker barrier. A failure of the
    // WORKER's close fails the task (retained for retry) and must release the
    // storage reservation.
    mocks.closeSessionForArchive.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('shutdown failed'))
    await lifecycle.archiveSessions(['system'])
    expect(mocks.closeSessionForArchive).toHaveBeenCalledTimes(1)
    await expect(flushArchiveJobs()).rejects.toThrow('shutdown failed')
    const nested = path.join(workspacePath(root, 'system'), 'project')
    expect((await registerWorkspace(nested)).path).toBe(nested)
  })
  it('blocks overlapping registration throughout archive shutdown and releases the reservation afterward', async () => {
    const parent = workspacePath(root, 'system')
    const nested = path.join(parent, 'project')
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    // The acknowledgement-time strict close succeeds; the reservation the
    // assertions exercise is the WORKER's, so gate its close (the second call).
    mocks.closeSessionForArchive.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      entered.resolve()
      await resume.promise
    })
    await lifecycle.archiveSessions(['system'])
    const archiving = flushArchiveJobs()
    await entered.promise
    try {
      await expect(registerWorkspace(nested)).rejects.toThrow()
      await expect(registerWorkspace(`${parent}.restoring`)).rejects.toThrow()
      await expect(registerWorkspace(` ${nested} `)).rejects.toThrow()
      expect((await registerWorkspace(path.join(root, 'unrelated'))).path).toBe(path.join(root, 'unrelated'))
    } finally {
      resume.resolve()
      await archiving
    }
    expect((await registerWorkspace(nested)).path).toBe(nested)
  })
  it.each([
    ['session', '.restoring'],
    ['agent', '.restoring'],
    ['session', '.archiving'],
    ['agent', '.archiving'],
    ['session', ''],
    ['agent', '']
  ] as const)('blocks %s restore when user files occupy the %s storage path', async (mode, suffix) => {
    const parent = workspacePath(root, 'system')
    if (mode === 'agent') {
      await lifecycle.archiveAgent('agent', { archiveSessions: true })
    } else {
      await lifecycle.archiveSessions(['system'])
    }
    await flushArchiveJobs()
    const originalArchive = await readFile(`${parent}.tar.gz`)
    const nested = path.join(`${parent}${suffix}`, 'project')
    await mkdir(nested, { recursive: true })
    await writeFile(path.join(nested, 'keep.txt'), 'created after archival')
    dbh.db
      .insert(agentTable)
      .values({ id: 'other-agent', name: 'Other', type: 'claude-code', instructions: '', orderKey: 'a1' })
      .run()
    const workspace = await registerWorkspace(nested)
    const otherSession = agentSessionService.create({
      agentId: 'other-agent',
      name: 'Other',
      workspace: { type: 'user', workspaceId: workspace.id }
    })

    const restore = () => (mode === 'agent' ? lifecycle.restoreAgent('agent') : lifecycle.restoreSession('system'))
    await expect(restore()).rejects.toThrow('occupies this session storage path')
    expect(await readFile(path.join(nested, 'keep.txt'), 'utf8')).toBe('created after archival')
    expect(await readFile(`${parent}.tar.gz`)).toEqual(originalArchive)
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).not.toBeNull()
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, otherSession.id)).get()?.deletedAt
    ).toBeNull()
    if (mode === 'agent')
      expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()?.deletedAt).not.toBeNull()
  })

  it.each(['session', 'agent'] as const)('holds the storage reservation throughout %s restoration', async (mode) => {
    const parent = workspacePath(root, 'system')
    const caseAlias = existsSync(workspacePath(root, 'SYSTEM'))
    if (mode === 'agent') {
      await lifecycle.archiveAgent('agent', { archiveSessions: true })
    } else {
      await lifecycle.archiveSessions(['system'])
    }
    await flushArchiveJobs()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const restoreFiles = workspaceArchive.unpackWorkspaceArchive
    vi.spyOn(workspaceArchive, 'unpackWorkspaceArchive').mockImplementationOnce(async (archive, workspace) => {
      entered.resolve()
      await resume.promise
      return restoreFiles(archive, workspace)
    })
    const restoring = mode === 'agent' ? lifecycle.restoreAgent('agent') : lifecycle.restoreSession('system')
    await entered.promise
    try {
      await expect(registerWorkspace(path.join(`${parent}.restoring`, 'project'))).rejects.toThrow()
      await expect(registerWorkspace(path.join(parent, 'project'))).rejects.toThrow()
      const variant = path.join(`${parent}.RESTORING`, 'project')
      const registration = registerWorkspace(variant)
      if (caseAlias) await expect(registration).rejects.toThrow()
      else expect((await registration).path).toBe(variant)
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).not.toBeNull()
    } finally {
      resume.resolve()
      await restoring
    }
    expect(await readFile(path.join(parent, 'output.txt'), 'utf8')).toBe('system output')
    expect((await registerWorkspace(path.join(parent, 'project'))).path).toBe(path.join(parent, 'project'))
  })
  it.each(['session', 'agent'] as const)('restores %s despite an unrelated claim beneath a file', async (mode) => {
    const old = path.join(root, 'old')
    const claimed = path.join(old, 'task')
    await mkdir(claimed, { recursive: true })
    const workspace = await registerWorkspace(claimed)
    await rm(old, { recursive: true })
    await writeFile(old, 'replaced directory')

    if (mode === 'agent') {
      await lifecycle.archiveAgent('agent', { archiveSessions: true })
      await flushArchiveJobs()
      expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)
      await lifecycle.restoreAgent('agent')
      expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()?.deletedAt).toBeNull()
    } else {
      await lifecycle.archiveSessions(['system'])
      await flushArchiveJobs()
      expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)
      await lifecycle.restoreSession('system')
    }
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
    expect(dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, workspace.id)).get()?.path).toBe(
      claimed
    )
    expect(agentWorkspaceStorageService.reserveWorkspaceStorage([old])).toBe('claimed')
    expect(await readFile(old, 'utf8')).toBe('replaced directory')
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    await lifecycle.purgeSessions(['system'])
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
  })

  it('uses the filesystem alias behavior for missing storage paths', async () => {
    const target = path.join(root, 'caf\u00e9.restoring')
    await mkdir(target)
    const caseAlias = existsSync(path.join(root, 'caf\u00e9.RESTORING'))
    const unicodeAlias = existsSync(path.join(root, 'cafe\u0301.restoring'))
    await rm(target, { recursive: true })
    const release = agentWorkspaceStorageService.reserveWorkspaceStorage([target])
    if (typeof release !== 'function') throw new Error('expected a storage reservation')
    try {
      const registration = registerWorkspace(path.join(root, 'caf\u00e9.RESTORING', 'project'))
      if (caseAlias) await expect(registration).rejects.toThrow()
      else expect((await registration).path).toBe(path.join(root, 'caf\u00e9.RESTORING', 'project'))
      const unicode = registerWorkspace(path.join(root, 'cafe\u0301.restoring', 'project'))
      if (unicodeAlias) await expect(unicode).rejects.toThrow()
      else expect((await unicode).path).toBe(path.join(root, 'cafe\u0301.restoring', 'project'))
      expect((await registerWorkspace(path.join(root, 'unrelated'))).path).toBe(path.join(root, 'unrelated'))
    } finally {
      release()
    }
  })

  it('rejects restore while storage is reserved and permits it after release', async () => {
    const parent = workspacePath(root, 'system')
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    const release = agentWorkspaceStorageService.reserveWorkspaceStorage([parent], parent)
    if (typeof release !== 'function') throw new Error('expected a storage reservation')
    try {
      await expect(lifecycle.restoreSession('system')).rejects.toThrow('Workspace storage is in use')
      expect(existsSync(parent)).toBe(false)
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).not.toBeNull()
    } finally {
      release()
    }
    await lifecycle.restoreSession('system')
    expect(await readFile(path.join(parent, 'output.txt'), 'utf8')).toBe('system output')
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
  })

  it.each(['session', 'agent'] as const)(
    'allows %s archive and restore when an ancestor user workspace like home is registered',
    async (mode) => {
      const ancestor = path.dirname(root)
      await registerWorkspace(ancestor)
      const systemDir = workspacePath(root, 'system')
      const release = agentWorkspaceStorageService.reserveWorkspaceStorage([systemDir], systemDir)
      if (typeof release !== 'function') throw new Error('expected a storage reservation')
      try {
        await expect(registerWorkspace(ancestor)).resolves.toMatchObject({ path: ancestor })
      } finally {
        release()
      }

      if (mode === 'agent') {
        await lifecycle.archiveAgent('agent', { archiveSessions: true })
        await flushArchiveJobs()
        expect(existsSync(`${systemDir}.tar.gz`)).toBe(true)
        await lifecycle.restoreAgent('agent')
        expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()?.deletedAt).toBeNull()
      } else {
        await lifecycle.archiveSessions(['system'])
        await flushArchiveJobs()
        expect(existsSync(`${systemDir}.tar.gz`)).toBe(true)
        await lifecycle.restoreSession('system')
      }
      expect(await readFile(path.join(systemDir, 'output.txt'), 'utf8')).toBe('system output')
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).toBeNull()
    }
  )
  it.each([false, true])(
    'archives agent conversations while preserving a background session (busy=%s)',
    async (busy) => {
      dbh.db.update(agentSessionTable).set({ type: 'background' }).where(eq(agentSessionTable.id, 'user')).run()
      mocks.busyForArchive.mockImplementation((sessionId: string) => busy && sessionId === 'user')

      const result = await lifecycle.archiveAgentSessions('agent')

      expect(result.deletedIds).toEqual(['system'])
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).toEqual(expect.any(Number))
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'user')).get()?.deletedAt
      ).toBeNull()
      expect(await readFile(path.join(workspacePath(root, 'user'), 'output.txt'), 'utf8')).toBe('user output')
    }
  )

  it('archives background sessions in the agent-delete cascade', async () => {
    dbh.db.update(agentSessionTable).set({ type: 'background' }).where(eq(agentSessionTable.id, 'user')).run()

    await lifecycle.archiveAgent('agent', { archiveSessions: true })
    await flushArchiveJobs()

    for (const id of ['system', 'user']) {
      expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, id)).get()?.deletedAt).toEqual(
        expect.any(Number)
      )
    }
  })

  it('archives only system files and restores them before making the session active', async () => {
    await lifecycle.archiveSessions(['system', 'user'])
    // AC1: the request resolves before compression runs. The directory is still
    // intact, one archive task was queued for the system workspace only, and
    // the business archive state is already committed.
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(mocks.enqueueTx).toHaveBeenCalledTimes(1)
    expect(mocks.enqueueTx).toHaveBeenCalledWith(
      expect.anything(),
      'agent.archive-system-workspace',
      { sessionId: 'system' },
      expect.objectContaining({ idempotencyKey: 'archive-system-workspace:system' })
    )
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt).toEqual(
      expect.any(Number)
    )
    await flushArchiveJobs()
    expect(existsSync(workspacePath(root, 'system'))).toBe(false)
    expect(await readFile(path.join(workspacePath(root, 'user'), 'output.txt'), 'utf8')).toBe('user output')
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(2)
    await lifecycle.restoreSession('system')
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
  })

  it.each(['purge', 'retention'] as const)(
    'removes archived system files on %s without removing user files',
    async (mode) => {
      await lifecycle.archiveSessions(['system', 'user'])
      await flushArchiveJobs()
      if (mode === 'purge') await lifecycle.purgeSessions(['system', 'user'])
      else await lifecycle.purgeExpiredSessions(Number.MAX_SAFE_INTEGER, 10)
      expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
      expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
      expect(await readFile(path.join(workspacePath(root, 'user'), 'output.txt'), 'utf8')).toBe('user output')
    }
  )

  it('restores system files for sessions archived together with an agent', async () => {
    await lifecycle.archiveAgent('agent', { archiveSessions: true })
    await flushArchiveJobs()
    expect(existsSync(workspacePath(root, 'system'))).toBe(false)
    await lifecycle.restoreAgent('agent')
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .every((session) => session.deletedAt === null)
    ).toBe(true)
  })

  it('rejects archive while background work still owns the workspace', async () => {
    mocks.busyForArchive.mockReturnValue(true)
    await expect(lifecycle.archiveSessions(['system'])).rejects.toThrow('unsettled work')
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
  })

  it('keeps the directory if runtime shutdown fails', async () => {
    mocks.closeSessionForArchive.mockRejectedValueOnce(new Error('runtime still holds files'))
    await lifecycle.archiveSessions(['system'])
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
    // AC4: the close failure is logged and the archive task stays queued, so a
    // later retry finishes the archive.
    expect(mocks.enqueueTx).toHaveBeenCalledWith(
      expect.anything(),
      'agent.archive-system-workspace',
      { sessionId: 'system' },
      expect.objectContaining({ idempotencyKey: 'archive-system-workspace:system' })
    )
  })

  it('waits for strict runtime teardown before acknowledging an archive', async () => {
    // Held disposal (warm-query close, closing barrier): the archive
    // acknowledgement must wait for strict teardown, not just the permissive
    // close — independently of any compression (issue #21645).
    let release!: () => void
    mocks.closeSessionForArchive.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    let acknowledged = false
    const ack = lifecycle.archiveSessions(['system']).then(() => {
      acknowledged = true
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(acknowledged).toBe(false)
    expect(mocks.closeSessionForArchive).toHaveBeenCalledWith('system')
    release()
    await ack
    expect(acknowledged).toBe(true)
  })

  it('does not pack a workspace purged while the worker waits for strict close', async () => {
    await lifecycle.archiveSessions(['system'])
    let release!: () => void
    mocks.closeSessionForArchive.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const flush = flushArchiveJobs()
    await new Promise((resolve) => setTimeout(resolve, 100))
    // The purge commits while the worker holds the reservation and waits for
    // the strict close; packing must never start for the deleted workspace.
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, 'system')).run()
    release()
    await flush
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
  })

  it('retains files across sweep retries when permissive close resolves but strict shutdown fails', async () => {
    mocks.closeSessionForArchive.mockRejectedValue(new Error('native shutdown unconfirmed'))
    await lifecycle.archiveSessions(['system'])
    await lifecycle.sweepOrphans()
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
    mocks.closeSessionForArchive.mockResolvedValue(undefined)
    await lifecycle.sweepOrphans()
    await flushArchiveJobs()
    expect(existsSync(workspacePath(root, 'system'))).toBe(false)
    await lifecycle.restoreSession('system')
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
  })
  it('routes sweep packs through the archive queue instead of packing inline (AC6)', async () => {
    // A sweep firing while both queue slots are busy must not start a third
    // pack: it enqueues into the concurrency-capped queue instead.
    const pack = vi.spyOn(workspaceArchive, 'packWorkspaceDirectory')
    await lifecycle.archiveSessions(['system'])
    mocks.enqueueTx.mockClear()
    await lifecycle.sweepOrphans()
    expect(pack).not.toHaveBeenCalled()
    expect(existsSync(workspacePath(root, 'system'))).toBe(true)
    expect(mocks.enqueueTx).toHaveBeenCalledWith(
      undefined,
      'agent.archive-system-workspace',
      { sessionId: 'system' },
      expect.objectContaining({ idempotencyKey: 'archive-system-workspace:system' })
    )
    await flushArchiveJobs()
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)
  })

  it('keeps a session archived when its workspace cannot be restored', async () => {
    await lifecycle.archiveSessions(['system'])
    await writeFile(`${workspacePath(root, 'system')}.tar.gz`, 'corrupt')
    await expect(lifecycle.restoreSession('system')).rejects.toThrow()
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).not.toBeNull()
  })

  it.each(['file', 'directory'] as const)(
    'keeps the session archived and its backup intact on a conflicting %s',
    async (type) => {
      const parent = workspacePath(root, 'system')
      await lifecycle.archiveSessions(['system'])
      await flushArchiveJobs()
      const archive = await readFile(`${parent}.tar.gz`)
      if (type === 'file') await writeFile(parent, 'unrelated')
      else {
        await mkdir(parent)
        await writeFile(path.join(parent, 'keep.txt'), 'unrelated')
      }
      await expect(lifecycle.restoreSession('system')).rejects.toThrow()
      await lifecycle.sweepOrphans()
      expect(await readFile(`${parent}.tar.gz`)).toEqual(archive)
      expect(await readFile(type === 'file' ? parent : path.join(parent, 'keep.txt'), 'utf8')).toBe('unrelated')
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).not.toBeNull()
      await rename(parent, `${parent}.kept`)
      await lifecycle.restoreSession('system')
      expect(await readFile(path.join(parent, 'output.txt'), 'utf8')).toBe('system output')
    }
  )

  it('retains the archive after DB activation fails and resumes on retry', async () => {
    const parent = workspacePath(root, 'system')
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    const archive = await readFile(`${parent}.tar.gz`)
    const fail = vi.spyOn(agentSessionService, 'restore').mockImplementationOnce(() => {
      throw new Error('DB commit failed')
    })
    await expect(lifecycle.restoreSession('system')).rejects.toThrow('DB commit failed')
    expect(await readFile(`${parent}.tar.gz`)).toEqual(archive)
    expect(await readFile(path.join(parent, 'output.txt'), 'utf8')).toBe('system output')
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).not.toBeNull()
    fail.mockRestore()
    await lifecycle.restoreSession('system')
    expect(existsSync(`${parent}.tar.gz`)).toBe(false)
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
  })

  it.each(['archive', 'pending'] as const)(
    'sweep preserves %s restore intent after interruption without activating the session',
    async (source) => {
      const parent = workspacePath(root, 'system')
      if (source === 'pending')
        vi.spyOn(workspaceArchive, 'packWorkspaceDirectory').mockRejectedValueOnce(new Error('disk full'))
      await lifecycle.archiveSessions(['system'])
      // The pack failure now surfaces through the background task, which retains
      // the pending archive record for retry exactly as the synchronous path did.
      if (source === 'pending') await expect(flushArchiveJobs()).rejects.toThrow('disk full')
      else await flushArchiveJobs()
      const write = workspaceArchive.writeWorkspaceStorageRecord
      const interruption = vi
        .spyOn(workspaceArchive, 'writeWorkspaceStorageRecord')
        .mockImplementation(async (target, record) => {
          await write(target, record)
          if (record.operation === 'restore' && record.phase === 'prepared') throw new Error('process interrupted')
        })
      await expect(lifecycle.restoreSession('system')).rejects.toThrow('process interrupted')
      interruption.mockRestore()
      await lifecycle.sweepOrphans()
      await lifecycle.sweepOrphans()
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).not.toBeNull()
      expect(JSON.parse(await readFile(`${parent}.storage.json`, 'utf8')).operation).toBe('restore')
      expect(await readFile(path.join(parent, 'output.txt'), 'utf8')).toBe('system output')
      await lifecycle.restoreSession('system')
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).toBeNull()
      expect(existsSync(`${parent}.storage.json`)).toBe(false)
    }
  )

  it('retries failed cleanup after activation through the orphan sweep', async () => {
    const parent = workspacePath(root, 'system')
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    vi.spyOn(workspaceArchive, 'removeWorkspaceArtifact').mockRejectedValueOnce(new Error('cleanup interrupted'))
    await lifecycle.restoreSession('system')
    expect(existsSync(`${parent}.tar.gz`)).toBe(true)
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
    await lifecycle.sweepOrphans()
    expect(existsSync(`${parent}.tar.gz`)).toBe(false)
    expect(existsSync(`${parent}.storage.json`)).toBe(false)
    expect(await readFile(path.join(parent, 'output.txt'), 'utf8')).toBe('system output')
  })

  describe('a system workspace shared with a task run session (AC9)', () => {
    const addRunSession = () =>
      dbh.db
        .insert(agentSessionTable)
        .values({ id: 'run', agentId: 'agent', workspaceId: 'system', name: 'run', orderKey: 'a2' })
        .run()
    const sessionRow = (id: string) => dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, id)).get()
    const queuedArchives = () =>
      mocks.enqueueTx.mock.calls.filter((call) => call[1] === 'agent.archive-system-workspace')
    const expectUnpacked = async () => {
      expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
      expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
    }

    // Catches the archive or the daily sweep packing a directory a live run is still working in.
    it('stays unpacked through archive and sweep while either session is live', async () => {
      addRunSession()
      await lifecycle.archiveSessions(['system'])
      await lifecycle.sweepOrphans()
      expect(queuedArchives()).toEqual([])
      await expectUnpacked()

      await lifecycle.archiveSessions(['run'])
      await flushArchiveJobs()
      expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)

      await lifecycle.restoreSession('system')
      await lifecycle.sweepOrphans()
      await flushArchiveJobs()
      await expectUnpacked()
      expect(sessionRow('run')?.deletedAt).not.toBeNull()
    })

    // Catches the workspace row cascade deleting the bound conversation with a purged run.
    it('keeps the other session and the directory when a run session is permanently deleted or expires', async () => {
      addRunSession()
      await lifecycle.deleteActiveSessionsPermanently(['run'])
      expect(sessionRow('run')).toBeUndefined()
      expect(sessionRow('system')?.deletedAt).toBeNull()
      await expectUnpacked()

      addRunSession()
      await lifecycle.archiveSessions(['run'])
      await expect(lifecycle.purgeExpiredSessions(Number.MAX_SAFE_INTEGER, 10)).resolves.toMatchObject({
        purgedIds: ['run'],
        deferredWorkspacePaths: []
      })
      expect(sessionRow('run')).toBeUndefined()
      expect(sessionRow('system')?.deletedAt).toBeNull()
      await expectUnpacked()

      await lifecycle.deleteActiveSessionsPermanently(['system'])
      expect(existsSync(workspacePath(root, 'system'))).toBe(false)
    })

    // Catches a restore that unpacks the same shared directory once per session.
    it('restores a shared workspace once when its sessions come back together', async () => {
      addRunSession()
      await lifecycle.archiveAgent('agent', { archiveSessions: true })
      await flushArchiveJobs()
      expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)

      await lifecycle.restoreAgent('agent')

      await expectUnpacked()
      expect(sessionRow('system')?.deletedAt).toBeNull()
      expect(sessionRow('run')?.deletedAt).toBeNull()
    })

    it('purges root background sessions when permanently deleting an agent while retaining conversations', async () => {
      dbh.db
        .insert(agentSessionTable)
        .values({ id: 'run', type: 'background', agentId: 'agent', workspaceId: 'system', name: 'run', orderKey: 'a2' })
        .run()

      const result = await lifecycle.deleteActiveAgentPermanently('agent', false)

      expect(result).toEqual({ deleted: true })
      expect(sessionRow('run')).toBeUndefined()
      expect(sessionRow('system')?.agentId).toBeNull()
      await expectUnpacked()

      await lifecycle.deleteActiveSessionsPermanently(['system'])
      expect(existsSync(workspacePath(root, 'system'))).toBe(false)
    })
  })

  it('keeps registration blocked through DB activation and final cleanup', async () => {
    const parent = workspacePath(root, 'system')
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const finalize = workspaceArchive.removeWorkspaceArtifact
    vi.spyOn(workspaceArchive, 'removeWorkspaceArtifact').mockImplementationOnce(async (root, workspace, identity) => {
      entered.resolve()
      await resume.promise
      await finalize(root, workspace, identity)
    })
    const restoring = lifecycle.restoreSession('system')
    await entered.promise
    try {
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
      ).toBeNull()
      expect(existsSync(`${parent}.tar.gz`)).toBe(true)
      await expect(registerWorkspace(`${parent}.restoring`)).rejects.toThrow()
      await expect(registerWorkspace(`${parent}.storage.json`)).rejects.toThrow()
    } finally {
      resume.resolve()
      await restoring
    }
    expect(existsSync(`${parent}.tar.gz`)).toBe(false)
    expect((await registerWorkspace(path.join(parent, 'project'))).path).toBe(path.join(parent, 'project'))
  })

  it('prepares all Agent workspaces before activation and retries a partial preparation', async () => {
    const second = workspacePath(root, 'system2')
    await mkdir(second)
    await writeFile(path.join(second, 'output.txt'), 'second output')
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'system2', name: 'system2', type: 'system', path: second, orderKey: 'a2' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'system2', agentId: 'agent', workspaceId: 'system2', name: 'system2', orderKey: 'a2' })
      .run()
    await lifecycle.archiveAgent('agent', { archiveSessions: true })
    await flushArchiveJobs()
    const archive = await readFile(`${second}.tar.gz`)
    await writeFile(`${second}.tar.gz`, 'corrupt')
    await expect(lifecycle.restoreAgent('agent')).rejects.toThrow()
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()?.deletedAt).not.toBeNull()
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .every((session) => session.deletedAt !== null)
    ).toBe(true)
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)
    await writeFile(`${second}.tar.gz`, archive)
    await lifecycle.restoreAgent('agent')
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .every((session) => session.deletedAt === null)
    ).toBe(true)
    expect(await readFile(path.join(second, 'output.txt'), 'utf8')).toBe('second output')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Linux CI covers this Linux-only case.
  it.runIf(process.platform === 'linux')(
    'permits distinct case-sensitive workspaces throughout archive and restore',
    async () => {
      const distinct = path.join(root, '2026-10-12', 'System', 'project')
      await mkdir(distinct, { recursive: true })
      await writeFile(path.join(distinct, 'keep.txt'), 'distinct user directory')
      await registerWorkspace(distinct)
      await lifecycle.archiveSessions(['system'])
      await flushArchiveJobs()
      expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)
      await lifecycle.restoreSession('system')
      expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
      expect(await readFile(path.join(distinct, 'keep.txt'), 'utf8')).toBe('distinct user directory')
    }
  )

  it('preserves claimed archives in the orphan sweep and reclaims them after their rows disappear', async () => {
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    const archive = `${workspacePath(root, 'system')}.tar.gz`
    const pending = `${workspacePath(root, 'system')}.restoring`
    await mkdir(pending)
    const stale = new Date(Date.now() - 3_600_000)
    await utimes(archive, stale, stale)
    await utimes(pending, stale, stale)
    await sweepAgentOrphans()
    expect(existsSync(archive)).toBe(true)
    expect(existsSync(pending)).toBe(true)
    dbh.db.delete(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, 'system')).run()
    await sweepAgentOrphans()
    expect(existsSync(archive)).toBe(false)
    expect(existsSync(pending)).toBe(false)
  })

  /** Make the JobManager stub write a real job row through the caller's transaction. */
  const insertJobThroughTx = (observed: { visibleInTx?: boolean } = {}) =>
    mocks.enqueueTx.mockImplementation((tx: typeof dbh.db, type: string, input: { sessionId: string }) => {
      tx.insert(jobTable)
        .values({
          type,
          status: 'pending',
          queue: 'agent.workspace-archive',
          idempotencyKey: 'archive-system-workspace:' + input.sessionId,
          scheduledAt: 0,
          input,
          metadata: {}
        })
        .run()
      observed.visibleInTx = tx.select().from(jobTable).all().length === 1
    })

  const sessionDeletedAt = () =>
    dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt

  it('rolls the business archive and the job row back together', async () => {
    // AC2: the lifecycle layer enqueues through the trash transaction, so a
    // failure after the job row is written reverts both.
    const observed: { visibleInTx?: boolean } = {}
    insertJobThroughTx(observed)
    const original = mocks.enqueueTx.getMockImplementation()!
    mocks.enqueueTx.mockImplementation((...args: Parameters<typeof original>) => {
      original(...args)
      throw new Error('roll back the archive')
    })
    await expect(lifecycle.archiveSessions(['system'])).rejects.toThrow('roll back the archive')
    expect(observed.visibleInTx).toBe(true)
    expect(sessionDeletedAt()).toBeNull()
    expect(dbh.db.select().from(jobTable).all()).toHaveLength(0)
  })

  it('persists the business archive and the job row together on commit', async () => {
    const observed: { visibleInTx?: boolean } = {}
    insertJobThroughTx(observed)
    await lifecycle.archiveSessions(['system'])
    expect(observed.visibleInTx).toBe(true)
    expect(sessionDeletedAt()).not.toBeNull()
    expect(dbh.db.select().from(jobTable).all()).toHaveLength(1)
  })

  const seedArchiveJob = (status: 'pending' | 'running') => {
    dbh.db
      .insert(jobTable)
      .values({
        type: 'agent.archive-system-workspace',
        status,
        queue: 'agent.workspace-archive',
        idempotencyKey: 'archive-system-workspace:system',
        scheduledAt: 0,
        input: { sessionId: 'system' },
        metadata: {}
      })
      .run()
  }

  it('cancels a queued archive task when the archive is undone', async () => {
    // AC3, queued state: undo cancels the task before the workspace activates.
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('pending')
    await lifecycle.restoreSession('system')
    expect(mocks.cancelJob).toHaveBeenCalledTimes(1)
    expect(mocks.cancelJob.mock.calls[0][1]).toContain('restored')
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
    // A stale replay of the cancelled task re-reads the state and skips.
    await flushArchiveJobs()
    expect(await readFile(path.join(workspacePath(root, 'system'), 'output.txt'), 'utf8')).toBe('system output')
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(false)
  })

  it('waits for an in-flight archive task when the archive is undone', async () => {
    // AC3, in-progress state: undo waits for the task instead of aborting the pack.
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('running')
    const started = Date.now()
    const timer = setTimeout(() => {
      dbh.db
        .update(jobTable)
        .set({ status: 'completed' })
        .where(eq(jobTable.idempotencyKey, 'archive-system-workspace:system'))
        .run()
    }, 200)
    try {
      await lifecycle.restoreSession('system')
    } finally {
      clearTimeout(timer)
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
    expect(mocks.cancelJob).not.toHaveBeenCalled()
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).toBeNull()
  })

  it('cancels an archive task that falls back to a retry wait while undo is waiting', async () => {
    // A failed pack re-queues the same task as delayed; it no longer holds the
    // workspace, so undo cancels it instead of waiting out the full timeout.
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('running')
    const timer = setTimeout(() => {
      dbh.db
        .update(jobTable)
        .set({ status: 'delayed' })
        .where(eq(jobTable.idempotencyKey, 'archive-system-workspace:system'))
        .run()
    }, 200)
    const started = Date.now()
    try {
      await lifecycle.restoreSession('system')
    } finally {
      clearTimeout(timer)
    }
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(mocks.cancelJob).toHaveBeenCalledTimes(1)
    expect(sessionDeletedAt()).toBeNull()
  })

  it('keeps a queued archive task replayable when the restore activation rolls back', async () => {
    // The queued pack is cancelled only after activation commits: a rollback
    // leaves the session archived, and the task must survive to pack it later.
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('pending')
    await writeFile(`${workspacePath(root, 'system')}.tar.gz`, 'corrupt')
    await expect(lifecycle.restoreSession('system')).rejects.toThrow()
    expect(mocks.cancelJob).not.toHaveBeenCalled()
    const row = dbh.db
      .select()
      .from(jobTable)
      .where(eq(jobTable.idempotencyKey, 'archive-system-workspace:system'))
      .get()
    expect(row?.status).toBe('pending')
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt
    ).not.toBeNull()
  })

  it('cancels a stale running archive row via JobManager.cancel on undo so a re-archive enqueues fresh', async () => {
    // A prior process died mid-pack: waitForLocalExecution returns true
    // immediately (no local executor), and JobManager.cancel terminalizes the
    // zombie row so the idempotency key is free for a fresh re-archive.
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('running')
    mocks.waitForLocalExecution.mockResolvedValue(true)
    mocks.cancelJob.mockImplementationOnce(async (id: string) => {
      dbh.db.update(jobTable).set({ status: 'cancelled' }).where(eq(jobTable.id, id)).run()
      return { outcome: 'cancelled' }
    })
    await lifecycle.restoreSession('system')
    const zombie = dbh.db
      .select()
      .from(jobTable)
      .where(eq(jobTable.idempotencyKey, 'archive-system-workspace:system'))
      .get()
    expect(zombie?.status).toBe('cancelled')
    expect(mocks.cancelJob).toHaveBeenCalledTimes(1)

    mocks.enqueueTx.mockClear()
    await lifecycle.archiveSessions(['system'])
    expect(mocks.enqueueTx).toHaveBeenCalledTimes(1)
    expect(mocks.enqueueTx.mock.calls[0][1]).toBe('agent.archive-system-workspace')
  })

  it('does not wait behind a stale running archive row left by a prior process', async () => {
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('running')
    mocks.waitForLocalExecution.mockResolvedValue(true)
    const started = Date.now()
    await lifecycle.restoreSession('system')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(sessionDeletedAt()).toBeNull()
  })

  it('rejects restore with conflict when an in-flight archive wait times out', async () => {
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('running')
    mocks.waitForLocalExecution.mockResolvedValueOnce(false)
    await expect(lifecycle.restoreSession('system')).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    expect(sessionDeletedAt()).not.toBeNull()
    expect(mocks.cancelJob).not.toHaveBeenCalled()
  })

  it('suspends the archive queue across foreground teardown when archiving a system workspace', async () => {
    const order: string[] = []
    const holdDispose = vi.fn(() => order.push('hold-dispose'))
    mocks.suspendQueue.mockImplementationOnce(() => {
      order.push('hold-acquire')
      return { dispose: holdDispose }
    })
    mocks.enqueueTx.mockImplementationOnce(() => {
      order.push('enqueue')
      return { id: 'job-1', snapshot: {}, finished: Promise.resolve({}) }
    })
    mocks.closeSessionForArchive.mockImplementationOnce(async () => {
      order.push('close')
    })

    await lifecycle.archiveSessions(['system'])
    expect(order).toEqual(['hold-acquire', 'enqueue', 'close', 'hold-dispose'])
  })

  it('cancels queued archive tasks and waits for in-flight tasks when restoring an Agent', async () => {
    await lifecycle.archiveAgent('agent', { archiveSessions: true })
    seedArchiveJob('pending')
    await lifecycle.restoreAgent('agent')
    expect(mocks.cancelJob).toHaveBeenCalledTimes(1)
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()?.deletedAt).toBeNull()
    expect(sessionDeletedAt()).toBeNull()
  })

  it('cancels a queued archive task before purging a permanently deleted session', async () => {
    // The purge needs the workspace's storage reservation; a queued pack would
    // take it first and leave the deleted session's directory behind.
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('pending')
    await lifecycle.purgeSessions(['system'])
    expect(mocks.cancelJob).toHaveBeenCalledTimes(1)
    expect(mocks.cancelJob.mock.calls[0][1]).toContain('permanently deleted')
    expect(existsSync(workspacePath(root, 'system'))).toBe(false)
  })

  it('waits for an in-flight archive task before purging a permanently deleted session', async () => {
    await lifecycle.archiveSessions(['system'])
    seedArchiveJob('running')
    const started = Date.now()
    const timer = setTimeout(() => {
      dbh.db
        .update(jobTable)
        .set({ status: 'completed' })
        .where(eq(jobTable.idempotencyKey, 'archive-system-workspace:system'))
        .run()
    }, 200)
    try {
      await lifecycle.purgeSessions(['system'])
    } finally {
      clearTimeout(timer)
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
    expect(mocks.cancelJob).not.toHaveBeenCalled()
    expect(existsSync(workspacePath(root, 'system'))).toBe(false)
  })

  it('reports cleanup complete, not deferred, when the managed storage root is already absent', async () => {
    // An absent root means no workspace files exist: Empty Archive must not
    // report deferred reclamation for directories that are not there.
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    dbh.db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, 'system')).run()
    await rm(root, { recursive: true, force: true })
    const result = await lifecycle.purgeExpiredSessions(Date.now(), 500)
    expect(result.deferredWorkspacePaths).toEqual([])
  })

  it('releases the delivery pause before waiting on an in-flight pack during trash purge', async () => {
    await lifecycle.archiveSessions(['system'])
    dbh.db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, 'system')).run()
    seedArchiveJob('running')
    const order: string[] = []
    mocks.pauseDispose.mockImplementation(() => {
      order.push('disposed')
    })
    const timer = setTimeout(() => {
      order.push('settled')
      dbh.db
        .update(jobTable)
        .set({ status: 'completed' })
        .where(eq(jobTable.idempotencyKey, 'archive-system-workspace:system'))
        .run()
    }, 300)
    try {
      await lifecycle.purgeExpiredSessions(Date.now(), 500)
    } finally {
      clearTimeout(timer)
    }
    // The global delivery pause must end once the protected deletion commits,
    // not after the in-flight pack settles, so unrelated Sessions keep
    // delivering (issue #21645).
    expect(order).toEqual(['disposed', 'settled'])
  })

  it('reports workspace cleanup deferred when the reservation is held through the purge', async () => {
    await lifecycle.archiveSessions(['system'])
    dbh.db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, 'system')).run()
    // A pack still owning the workspace reservation when the purge runs: the
    // cleanup defers to the orphan sweep and the batch must say so (issue
    // #21645).
    const reservation = agentWorkspaceStorageService.reserveWorkspaceStorage(
      agentWorkspaceStorageService.workspaceStoragePaths(workspacePath(root, 'system')),
      workspacePath(root, 'system')
    )
    expect(typeof reservation).toBe('function')
    try {
      const batch = await lifecycle.purgeExpiredSessions(Date.now(), 500)
      expect(batch.deferredWorkspacePaths).toContain(workspacePath(root, 'system'))
      expect(existsSync(workspacePath(root, 'system'))).toBe(true)
    } finally {
      if (typeof reservation === 'function') reservation()
    }
  })

  it('does not restore a workspace belonging to an independently archived session with its agent', async () => {
    await lifecycle.archiveSessions(['system'])
    await flushArchiveJobs()
    dbh.db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, 'system')).run()
    await lifecycle.archiveAgent('agent', { archiveSessions: true })
    await flushArchiveJobs()
    const prepare = vi.mocked(application.get('TerminalService').prepareReopenConversation)
    prepare.mockClear()
    await lifecycle.restoreAgent('agent')
    expect(prepare).not.toHaveBeenCalledWith('system')
    expect(existsSync(workspacePath(root, 'system'))).toBe(false)
    expect(existsSync(`${workspacePath(root, 'system')}.tar.gz`)).toBe(true)
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'system')).get()?.deletedAt).toBe(1)
  })

  it('launches user terminals in the bound workspace environment working directory and falls back to the workspace path otherwise', async () => {
    const parentDir = path.join(root, 'parent-workspace')
    const envDir = path.join(root, 'env-worktree')
    await mkdir(parentDir, { recursive: true })
    await mkdir(envDir, { recursive: true })

    const userWorkspace = agentWorkspaceService.findOrCreateByPath(parentDir)
    const environment = dbh.db.transaction((tx) =>
      agentWorkspaceEnvironmentService.createTx(tx, {
        workspaceId: userWorkspace.id,
        path: envDir,
        name: 'feat-env',
        pluginId: 'plugin.vcs',
        provisionerId: 'worktree',
        provisionerStateJson: '{}'
      })
    )

    const envSession = agentSessionService.create({
      agentId: 'agent',
      name: 'Env Session',
      workspace: { type: 'user', workspaceId: userWorkspace.id }
    })
    agentSessionService.setEnvironment(envSession.id, environment.id)

    const plainSession = agentSessionService.create({
      agentId: 'agent',
      name: 'Plain Session',
      workspace: { type: 'user', workspaceId: userWorkspace.id }
    })

    const originalTerminal = application.get('TerminalService')
    const createUserTerminal = vi.fn(
      async (
        _conversationId: string,
        _cwd: string,
        _shell: 'default' | 'bash' | 'powershell',
        _replayKey: string,
        _workspaceRevision: number,
        prepare: () => Promise<void>
      ) => {
        await prepare()
        return { kind: 'rejected' as const, reason: 'closing' as const }
      }
    )
    MockApplicationUtils.setService('TerminalService', {
      ...originalTerminal,
      workspaceRevision: vi.fn(() => 7),
      createUserTerminal
    })

    try {
      await lifecycle.createUserTerminal({ sessionId: envSession.id, shell: 'bash', operationId: 'op-env' })
      expect(createUserTerminal).toHaveBeenNthCalledWith(
        1,
        envSession.id,
        envDir,
        'bash',
        'op-env',
        7,
        expect.any(Function)
      )

      await lifecycle.createUserTerminal({ sessionId: plainSession.id, shell: 'bash', operationId: 'op-plain' })
      expect(createUserTerminal).toHaveBeenNthCalledWith(
        2,
        plainSession.id,
        parentDir,
        'bash',
        'op-plain',
        7,
        expect.any(Function)
      )

      await rm(envDir, { recursive: true, force: true })
      await expect(
        lifecycle.createUserTerminal({ sessionId: envSession.id, shell: 'bash', operationId: 'op-missing-env' })
      ).rejects.toThrow(envDir)
    } finally {
      MockApplicationUtils.setService('TerminalService', originalTerminal)
    }
  })
})
