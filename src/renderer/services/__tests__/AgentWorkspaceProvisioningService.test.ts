import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import {
  AgentWorkspaceProvisioningService,
  EMPTY_SESSION_PROVISIONING_SNAPSHOT,
  WORKSPACE_ENVIRONMENT_CANCELLED_CODE
} from '@renderer/services/AgentWorkspaceProvisioningService'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { WorkspaceEnvironmentProgress } from '@shared/ipc/schemas/agent'

const timestamp = '2026-11-11T00:00:00.000Z'
const workspace = {
  id: 'workspace-1',
  type: 'user' as const,
  name: 'My workspace',
  path: '/projects/my-workspace',
  orderKey: 'a0',
  createdAt: timestamp,
  updatedAt: timestamp
}

const session1: AgentSessionEntity = {
  id: 'session-1',
  agentId: 'agent-1',
  name: 'Session 1',
  isNameManuallyEdited: false,
  workspaceId: workspace.id,
  workspace,
  orderKey: 'a0',
  lastActivityAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp
}

const session2: AgentSessionEntity = {
  ...session1,
  id: 'session-2',
  name: 'Session 2'
}

const worktreeDraft = {
  pluginId: 'vcs',
  provisionerId: 'worktree',
  labelKey: 'New worktree',
  options: { baseRef: 'origin/main' }
}

describe('AgentWorkspaceProvisioningService', () => {
  let service: AgentWorkspaceProvisioningService

  beforeEach(() => {
    vi.restoreAllMocks()
    service = new AgentWorkspaceProvisioningService()
  })

  it('persists draft selections per session and prunes back to EMPTY_SESSION_PROVISIONING_SNAPSHOT when cleared', () => {
    const listener = vi.fn()
    const unsubscribe = service.subscribeSession(session1.id, listener)

    expect(service.getSnapshot(null)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot(session1.id)).toEqual({
      workspaceId: workspace.id,
      pendingProvision: worktreeDraft,
      operationId: null,
      progress: null,
      environmentSwitching: false
    })
    expect(service.getSnapshot(session2.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)

    service.setPendingProvision(session1.id, workspace.id, null)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)

    unsubscribe()
  })

  it('applies a project default provision once and never restores it after the user clears it', () => {
    expect(service.initializeDefaultProvision(session1.id, workspace.id, worktreeDraft)).toBe(true)
    expect(service.getSnapshot(session1.id).pendingProvision).toEqual(worktreeDraft)

    service.setPendingProvision(session1.id, workspace.id, null)
    expect(service.initializeDefaultProvision(session1.id, workspace.id, worktreeDraft)).toBe(false)
    expect(service.getSnapshot(session1.id).pendingProvision).toBeNull()
  })

  it('serializes concurrent sendWithProvision per session while allowing other sessions independently', async () => {
    const createRequests: Array<{ sessionId?: string; operationId: string }> = []
    const resolvers = new Map<string, (value: AgentSessionEntity) => void>()

    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.create_session') {
        const payload = input as { sessionId?: string; operationId: string }
        createRequests.push(payload)
        return new Promise<AgentSessionEntity>((resolve) => {
          resolvers.set(payload.operationId, resolve)
        })
      }
      return Promise.resolve(undefined) as never
    })

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    service.setPendingProvision(session2.id, workspace.id, worktreeDraft)

    const dispatch1 = vi.fn(async () => true)
    const dispatch2 = vi.fn(async () => true)

    const first1 = service.sendWithProvision({
      session: session1,
      isEmptyConversation: true,
      dispatch: dispatch1
    })
    const duplicate1 = await service.sendWithProvision({
      session: session1,
      isEmptyConversation: true,
      dispatch: dispatch1
    })

    expect(duplicate1).toBe(false)
    expect(createRequests).toHaveLength(1)

    const first2 = service.sendWithProvision({
      session: session2,
      isEmptyConversation: true,
      dispatch: dispatch2
    })

    expect(createRequests).toHaveLength(2)
    expect(dispatch1).not.toHaveBeenCalled()
    expect(dispatch2).not.toHaveBeenCalled()

    const [op1, op2] = createRequests
    resolvers.get(op1.operationId)?.({ ...session1, environmentId: 'env-1' })
    resolvers.get(op2.operationId)?.({ ...session2, environmentId: 'env-2' })

    expect(await first1).toBe(true)
    expect(await first2).toBe(true)
    expect(dispatch1).toHaveBeenCalledTimes(1)
    expect(dispatch2).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)
    expect(service.getSnapshot(session2.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)
  })

  it('lazily attaches one progress subscription, routes by operationId, and detaches when idle', async () => {
    let progressHandler:
      | ((payload: { operationId: string; progress: WorkspaceEnvironmentProgress }) => void)
      | undefined
    const unsubscribeIpc = vi.fn()
    const onSpy = vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
      if (event === 'agent.workspace.environment.progress') {
        progressHandler = callback as typeof progressHandler
      }
      return unsubscribeIpc
    })

    let resolveCreate!: (value: AgentSessionEntity) => void
    vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.create_session') {
        return new Promise<AgentSessionEntity>((resolve) => {
          resolveCreate = resolve
        })
      }
      return Promise.resolve(undefined) as never
    })

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    expect(onSpy).not.toHaveBeenCalled()

    const s1Listener = vi.fn()
    const s2Listener = vi.fn()
    const unsub1 = service.subscribeSession(session1.id, s1Listener)
    const unsub2 = service.subscribeSession(session2.id, s2Listener)

    const pending = service.sendWithProvision({
      session: session1,
      isEmptyConversation: true,
      dispatch: async () => true
    })

    const opId = service.getSnapshot(session1.id).operationId!
    expect(onSpy).toHaveBeenCalledTimes(1)
    expect(unsubscribeIpc).not.toHaveBeenCalled()

    progressHandler?.({ operationId: 'unrelated-op', progress: { stageKey: 'ignored' } })
    expect(service.getSnapshot(session1.id).progress).toBeNull()
    expect(s2Listener).not.toHaveBeenCalled()

    progressHandler?.({ operationId: opId, progress: { stageKey: 'stages.copy_branch' } })
    expect(service.getSnapshot(session1.id).progress).toEqual({
      pluginId: 'vcs',
      value: { stageKey: 'stages.copy_branch' }
    })
    expect(s2Listener).not.toHaveBeenCalled()

    resolveCreate({ ...session1, environmentId: 'env-1' })
    await pending

    expect(unsubscribeIpc).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)
    unsub1()
    unsub2()
  })

  it('cancels the active operation cleanly without error toast or message dispatch', async () => {
    const cancelCalls: Array<{ operationId: string }> = []
    let rejectCreate!: (error: unknown) => void
    const onProvisionError = vi.fn()
    const dispatch = vi.fn(async () => true)

    vi.spyOn(ipcApi, 'on').mockImplementation(() => () => {})
    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.create_session') {
        return new Promise((_resolve, reject) => {
          rejectCreate = reject
        })
      }
      if (route === 'agent.workspace.environment.cancel') {
        cancelCalls.push(input as { operationId: string })
        rejectCreate(Object.assign(new Error('Cancelled'), { code: WORKSPACE_ENVIRONMENT_CANCELLED_CODE }))
        return Promise.resolve({ cancelled: true }) as never
      }
      return Promise.resolve(undefined) as never
    })

    expect(service.cancel(session1.id)).toBe(false)

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    const pending = service.sendWithProvision({
      session: session1,
      isEmptyConversation: true,
      onProvisionError,
      dispatch
    })

    const opId = service.getSnapshot(session1.id).operationId!
    expect(service.cancel(session1.id)).toBe(true)
    expect(cancelCalls).toEqual([{ operationId: opId }])
    expect(await pending).toBe(false)
    expect(onProvisionError).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(service.getSnapshot(session1.id).operationId).toBeNull()
    expect(service.getSnapshot(session1.id).pendingProvision).toEqual(worktreeDraft)
  })

  it('reports non-cancelled create_session errors via onProvisionError while clearing operationId and keeping draft', async () => {
    let rejectCreate!: (error: unknown) => void
    const onSessionUpdated = vi.fn()
    const onProvisionError = vi.fn()
    const dispatch = vi.fn(async () => true)
    const failure = new Error('git worktree add failed')

    vi.spyOn(ipcApi, 'on').mockImplementation(() => () => {})
    vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.create_session') {
        return new Promise((_resolve, reject) => {
          rejectCreate = reject
        })
      }
      return Promise.resolve(undefined) as never
    })

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    const pending = service.sendWithProvision({
      session: session1,
      isEmptyConversation: true,
      onSessionUpdated,
      onProvisionError,
      dispatch
    })

    expect(service.getSnapshot(session1.id).operationId).not.toBeNull()
    rejectCreate(failure)

    expect(await pending).toBe(false)
    expect(onProvisionError).toHaveBeenCalledWith(failure)
    expect(onSessionUpdated).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(service.getSnapshot(session1.id).operationId).toBeNull()
    expect(service.getSnapshot(session1.id).pendingProvision).toEqual(worktreeDraft)
  })

  it('reconcileSession invalidates active op and draft when workspace changes, preserving state when unchanged', async () => {
    let resolveCreate!: (value: AgentSessionEntity) => void
    const unsubscribeIpc = vi.fn()
    vi.spyOn(ipcApi, 'on').mockImplementation(() => unsubscribeIpc)
    vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.create_session') {
        return new Promise<AgentSessionEntity>((resolve) => {
          resolveCreate = resolve
        })
      }
      return Promise.resolve(undefined) as never
    })

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    const onSessionUpdated = vi.fn()
    const dispatch = vi.fn(async () => true)

    const pending = service.sendWithProvision({
      session: session1,
      isEmptyConversation: true,
      onSessionUpdated,
      dispatch
    })

    service.reconcileSession(session1.id, workspace.id, true)
    expect(service.getSnapshot(session1.id).operationId).not.toBeNull()
    expect(unsubscribeIpc).not.toHaveBeenCalled()

    service.reconcileSession(session1.id, 'workspace-2', true)
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)
    expect(unsubscribeIpc).toHaveBeenCalledTimes(1)

    resolveCreate({ ...session1, environmentId: 'env-1' })
    expect(await pending).toBe(false)
    expect(onSessionUpdated).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()

    service.setPendingProvision(session1.id, 'workspace-2', worktreeDraft)
    service.reconcileSession(session1.id, 'workspace-2', false)
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)
  })

  it('reconcileAvailableProvisioners clears missing drafts only when idle', async () => {
    let resolveCreate!: (value: AgentSessionEntity) => void
    vi.spyOn(ipcApi, 'on').mockImplementation(() => () => {})
    vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.create_session') {
        return new Promise<AgentSessionEntity>((resolve) => {
          resolveCreate = resolve
        })
      }
      return Promise.resolve(undefined) as never
    })

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    service.reconcileAvailableProvisioners(session1.id, workspace.id, [])
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    const pending = service.sendWithProvision({
      session: session1,
      isEmptyConversation: true,
      dispatch: async () => true
    })

    service.reconcileAvailableProvisioners(session1.id, workspace.id, [])
    expect(service.getSnapshot(session1.id).pendingProvision).toEqual(worktreeDraft)
    expect(service.getSnapshot(session1.id).operationId).not.toBeNull()

    resolveCreate({ ...session1, environmentId: 'env-1' })
    await pending
  })

  it('selectEnvironment tracks switching state, serializes updates, and handles failures cleanly', async () => {
    let resolveSwitch!: (value: AgentSessionEntity) => void
    let rejectSwitch!: (error: unknown) => void
    const onSessionUpdated = vi.fn()
    const onError = vi.fn()

    const reqSpy = vi.spyOn(ipcApi, 'request').mockImplementationOnce(() => {
      return new Promise<AgentSessionEntity>((resolve) => {
        resolveSwitch = resolve
      })
    })

    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    const switching = service.selectEnvironment({
      sessionId: session1.id,
      environmentId: 'env-1',
      onSessionUpdated,
      onError
    })

    expect(service.getSnapshot(session1.id).environmentSwitching).toBe(true)
    expect(
      await service.sendWithProvision({
        session: session1,
        isEmptyConversation: true,
        dispatch: async () => true
      })
    ).toBe(false)

    resolveSwitch({ ...session1, environmentId: 'env-1' })
    expect(await switching).toBe(true)
    expect(onSessionUpdated).toHaveBeenCalledWith({ ...session1, environmentId: 'env-1' })
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)

    reqSpy.mockImplementationOnce(() => {
      return new Promise<AgentSessionEntity>((_resolve, reject) => {
        rejectSwitch = reject
      })
    })
    const failing = service.selectEnvironment({
      sessionId: session1.id,
      environmentId: 'env-2',
      onSessionUpdated,
      onError
    })
    expect(service.getSnapshot(session1.id).environmentSwitching).toBe(true)
    rejectSwitch(new Error('IPC error'))
    expect(await failing).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot(session1.id)).toBe(EMPTY_SESSION_PROVISIONING_SNAPSHOT)
  })
})

describe('first-turn provisioning recovery', () => {
  function setup() {
    const service = new AgentWorkspaceProvisioningService()
    service.setPendingProvision(session1.id, workspace.id, worktreeDraft)
    const dispatch = vi.fn(async () => true)
    const submit = () =>
      service.sendWithProvision({
        session: session1,
        isEmptyConversation: true,
        preview: { text: 'Review', files: ['a.pdf'] },
        dispatch
      })
    return { service, submit, dispatch }
  }

  it('discards checkout details on success while keeping the submodule warning', async () => {
    const { service, submit } = setup()
    let progress: ((event: { operationId: string; progress: WorkspaceEnvironmentProgress }) => void) | undefined
    vi.spyOn(ipcApi, 'on').mockImplementation((event, listener) => {
      if (event === 'agent.workspace.environment.progress') progress = listener as typeof progress
      return () => {}
    })
    vi.spyOn(ipcApi, 'request').mockResolvedValueOnce({ ...session1, environmentId: 'env' })
    try {
      const pending = submit()
      const operationId = service.getSnapshot(session1.id).operationId!
      progress?.({ operationId, progress: { stageKey: 'checkout', logLine: 'Preparing worktree' } })
      progress?.({
        operationId,
        progress: { stageKey: 'submodules', warningKey: 'missing', logLine: 'uninitialized: 1' }
      })
      expect(service.getSnapshot(session1.id).activity?.logs).toHaveLength(2)
      expect(await pending).toBe(true)
      expect(service.getSnapshot(session1.id).activity).toMatchObject({
        status: 'completed',
        warningKey: 'missing',
        logs: [],
        stages: []
      })
    } finally {
      service.reset()
      vi.restoreAllMocks()
    }
  })

  it('keeps the submission across a failed attempt and dispatches once on retry', async () => {
    const { service, submit, dispatch } = setup()
    const request = vi
      .spyOn(ipcApi, 'request')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...session1, environmentId: 'env' })
    const pending = submit()
    await vi.waitFor(() =>
      expect(service.getSnapshot(session1.id).activity).toMatchObject({ status: 'failed', files: ['a.pdf'] })
    )
    expect(await submit()).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
    service.decide(session1.id, 'retry')
    expect(await pending).toBe(true)
    expect(request).toHaveBeenCalledTimes(2)
    expect(dispatch).toHaveBeenCalledOnce()
    service.reset()
    vi.restoreAllMocks()
  })

  it.each(['cancel', 'skip'] as const)('honors %s even if creation wins the abort race', async (choice) => {
    const { service, submit, dispatch } = setup()
    const creation = Promise.withResolvers<AgentSessionEntity>()
    const request = vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.create_session') return creation.promise
      if (route === 'agent.workspace.environment.set_session_environment') return Promise.resolve(session1) as never
      return Promise.resolve({ cancelled: false }) as never
    })
    const pending = submit()
    service.decide(session1.id, choice)
    expect(dispatch).not.toHaveBeenCalled()
    creation.resolve({ ...session1, environmentId: 'env' })
    expect(await pending).toBe(choice === 'skip')
    expect(dispatch).toHaveBeenCalledTimes(choice === 'skip' ? 1 : 0)
    if (choice === 'skip')
      expect(request).toHaveBeenCalledWith('agent.workspace.environment.set_session_environment', {
        sessionId: session1.id,
        environmentId: null
      })
    service.reset()
    vi.restoreAllMocks()
  })
})
