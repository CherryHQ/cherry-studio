import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginError } from '@cherrystudio/plugin-sdk'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { classifyWorkspaceCreationError, WORKSPACE_CREATION_ERROR_KEYS } from '../workspaceCreationErrors'
import {
  MAX_WORKSPACE_CREATION_LOG_LINES,
  WorkspaceCreationTaskService,
  type WorkspaceCreationTaskServiceDeps
} from '../WorkspaceCreationTaskService'

async function flushMicrotasks(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

function makeWorkspace(overrides: Partial<AgentWorkspaceEntity> = {}): AgentWorkspaceEntity {
  return {
    id: 'ws-new',
    name: 'demo-repo',
    path: '/tmp/repos/acme/demo-repo',
    type: 'user',
    orderKey: 'a0',
    icon: null,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    ...overrides
  }
}

describe('classifyWorkspaceCreationError', () => {
  it('classifies auth, branch, conflict, unavailable, timeout, disk, network, and fallback errors', () => {
    expect(classifyWorkspaceCreationError(new PluginError('GH_UNAUTHENTICATED', 'not logged in')).category).toBe('auth')
    expect(classifyWorkspaceCreationError(new Error('remote: Repository not found.')).messageKey).toBe(
      WORKSPACE_CREATION_ERROR_KEYS.auth
    )
    expect(
      classifyWorkspaceCreationError(new Error('fatal: Remote branch feat/missing not found in upstream origin'))
        .category
    ).toBe('branch_not_found')
    expect(classifyWorkspaceCreationError(new PluginError('CONFLICT', 'already exists')).category).toBe('conflict')
    expect(classifyWorkspaceCreationError(new PluginError('GH_NOT_INSTALLED', 'missing gh')).category).toBe(
      'unavailable'
    )
    expect(classifyWorkspaceCreationError(new PluginError('TIMEOUT', 'timed out after 90s')).category).toBe('timeout')
    expect(classifyWorkspaceCreationError(new Error('fatal: write error: No space left on device')).category).toBe(
      'disk'
    )
    expect(classifyWorkspaceCreationError(new Error('fatal: Could not resolve host: github.com')).category).toBe(
      'network'
    )
    expect(classifyWorkspaceCreationError(new Error('unexpected failure')).category).toBe('unknown')
    expect(
      classifyWorkspaceCreationError(new Error('fatal: https://x-access-token:ghp_123456@github.com/a/b')).rawMessage
    ).toBe('fatal: https://***@github.com/a/b')
  })
})

describe('WorkspaceCreationTaskService', () => {
  type RegisterFn = NonNullable<WorkspaceCreationTaskServiceDeps['registerWorkspace']>
  type PatchFn = NonNullable<WorkspaceCreationTaskServiceDeps['patchWorkspace']>
  type InvalidateFn = NonNullable<WorkspaceCreationTaskServiceDeps['invalidateCache']>

  let registerWorkspace: ReturnType<typeof vi.fn<RegisterFn>>
  let patchWorkspace: ReturnType<typeof vi.fn<PatchFn>>
  let invalidateCache: ReturnType<typeof vi.fn<InvalidateFn>>
  let service: WorkspaceCreationTaskService
  let opSeq = 0

  beforeEach(() => {
    vi.useFakeTimers()
    opSeq = 0
    registerWorkspace = vi.fn<RegisterFn>(async ({ name, path, icon }) => makeWorkspace({ name, path, icon }))
    patchWorkspace = vi.fn<PatchFn>(async (_id, body) =>
      makeWorkspace({ name: body.name ?? 'demo-repo', icon: body.icon ?? null })
    )
    invalidateCache = vi.fn<InvalidateFn>(async () => undefined)
    service = new WorkspaceCreationTaskService({
      registerWorkspace,
      patchWorkspace,
      invalidateCache,
      createOperationId: () => `op-${++opSeq}`,
      now: () => 1_700_000_000_000,
      autoDismissMs: 5_000
    })
  })

  afterEach(() => {
    service.reset()
    vi.useRealTimers()
  })

  it('caps logs at MAX_WORKSPACE_CREATION_LOG_LINES, registers + patches, auto-selects, and auto-dismisses when collapsed', async () => {
    registerWorkspace.mockResolvedValueOnce(makeWorkspace({ name: 'existing-name', icon: null }))
    patchWorkspace.mockResolvedValueOnce(makeWorkspace({ name: 'custom-name', icon: 'lucide:rocket' }))
    const onCreated = vi.fn()

    let resolvePrepare!: (value: { path: string; suggestedName?: string }) => void
    const { taskId, deduplicated } = service.startTask({
      sourceKey: 'builtin.vcs:git-clone',
      name: 'custom-name',
      trimmedName: 'custom-name',
      isNameManuallyEdited: true,
      icon: 'lucide:rocket',
      isIconManuallyEdited: true,
      targetPathPreview: '/tmp/repos/acme/demo-repo',
      sourceFormState: { url: 'https://github.com/acme/demo-repo', branch: '' },
      onCreated,
      prepare: (_signal, ctx) => {
        const lines = Array.from({ length: MAX_WORKSPACE_CREATION_LOG_LINES + 20 }, (_, i) => `line-${i}`)
        ctx?.reportProgress({ statusLine: 'Receiving objects: 150%', percent: 150, logLines: lines })
        return new Promise((resolve) => {
          resolvePrepare = resolve
        })
      }
    })

    expect(deduplicated).toBe(false)
    const runningTask = service.getSnapshot().tasks[0]
    expect(runningTask.percent).toBe(100)
    expect(runningTask.logLines).toHaveLength(MAX_WORKSPACE_CREATION_LOG_LINES)
    expect(runningTask.logLines[0]).toBe('line-20')

    resolvePrepare({ path: '/tmp/repos/acme/demo-repo', suggestedName: 'demo-repo' })
    await flushMicrotasks()

    expect(registerWorkspace).toHaveBeenCalledWith({
      path: '/tmp/repos/acme/demo-repo',
      name: 'custom-name',
      icon: 'lucide:rocket'
    })
    expect(patchWorkspace).toHaveBeenCalledWith('ws-new', { name: 'custom-name', icon: 'lucide:rocket' })
    expect(invalidateCache).toHaveBeenCalledTimes(1)
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'ws-new', name: 'custom-name' }))
    expect(service.getSnapshot().tasks[0]).toMatchObject({ id: taskId, status: 'succeeded', autoSelected: true })

    vi.advanceTimersByTime(5_000)
    expect(service.getSnapshot().tasks).toHaveLength(0)
  })

  const avatar = 'url:https://example.com/team.png'
  it.each([
    { draft: 'lucide:rocket', prepared: avatar, expected: avatar },
    { draft: 'lucide:rocket', prepared: 'project:private.png', expected: 'lucide:rocket' },
    { draft: 'project:private.png', prepared: 'lucide:unknown', expected: null }
  ])(
    'registers the best valid suggestion ($expected) but keeps the existing automatic choice on completion',
    async ({ draft, prepared, expected }) => {
      const existing = makeWorkspace({ id: 'ws-existing', icon: null })
      registerWorkspace.mockResolvedValueOnce(existing)
      service.startTask({
        sourceKey: 'builtin.github:repos',
        name: 'demo-repo',
        trimmedName: '',
        isNameManuallyEdited: false,
        icon: draft,
        isIconManuallyEdited: false,
        prepare: async () => ({ path: existing.path, suggestedIcon: prepared })
      })

      await flushMicrotasks()
      expect(registerWorkspace).toHaveBeenCalledWith(expect.objectContaining({ icon: expected }))
      expect(patchWorkspace).not.toHaveBeenCalled()
      expect(service.getSnapshot().tasks[0]).toMatchObject({ status: 'succeeded', icon: null, workspace: existing })
    }
  )

  it('defers selection to Switch button and pauses auto-dismiss while logs are expanded', async () => {
    const onCreated = vi.fn()
    const { taskId } = service.startTask({
      sourceKey: 'builtin.github:repos',
      name: 'demo-repo',
      trimmedName: '',
      isNameManuallyEdited: false,
      icon: null,
      isIconManuallyEdited: false,
      shouldAutoSelect: () => false,
      onCreated,
      prepare: async () => ({ path: '/tmp/repos/acme/demo-repo', suggestedName: 'demo-repo' })
    })

    await flushMicrotasks()

    expect(onCreated).not.toHaveBeenCalled()
    expect(service.getSnapshot().tasks[0]).toMatchObject({
      status: 'succeeded',
      autoSelected: false,
      canSwitch: true
    })

    service.toggleTaskLogs(taskId)
    vi.advanceTimersByTime(10_000)
    expect(service.getSnapshot().tasks).toHaveLength(1)

    await service.switchToTaskWorkspace(taskId)
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot().tasks).toHaveLength(0)
  })

  it('removes a task cancelled in main even when its renderer signal is still live', async () => {
    service.startTask({
      sourceKey: 'cherry.demo:repo',
      name: 'demo',
      trimmedName: '',
      isNameManuallyEdited: false,
      icon: null,
      isIconManuallyEdited: false,
      targetPathPreview: '/tmp/repos/acme/demo',
      prepare: async () => {
        throw IpcError.fromJSON({ code: 'CANCELLED', message: 'CANCELLED' })
      }
    })
    expect(service.getSnapshot().tasks).toHaveLength(1)
    await flushMicrotasks()
    expect(service.getSnapshot().tasks).toHaveLength(0)
    expect(registerWorkspace).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent tasks targeting the same path and cancels cleanly', async () => {
    const prepare = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ path: string }>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
    )

    const first = service.startTask({
      sourceKey: 'builtin.vcs:git-clone',
      name: 'demo',
      trimmedName: '',
      isNameManuallyEdited: false,
      icon: null,
      isIconManuallyEdited: false,
      targetPathPreview: '/tmp/repos/acme/demo',
      prepare
    })
    const second = service.startTask({
      sourceKey: 'builtin.vcs:git-clone',
      name: 'demo',
      trimmedName: '',
      isNameManuallyEdited: false,
      icon: null,
      isIconManuallyEdited: false,
      targetPathPreview: '/TMP/repos/acme/demo/',
      prepare
    })

    expect(second).toEqual({ taskId: first.taskId, deduplicated: true })
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot().tasks[0].logsExpanded).toBe(true)

    expect(service.cancelTask(first.taskId)).toBe(true)
    await flushMicrotasks()
    expect(service.getSnapshot().tasks).toHaveLength(0)
    expect(registerWorkspace).not.toHaveBeenCalled()
  })

  it('classifies failures, retries with a new operationId, and emits pendingEdit draft replacing the failed task', async () => {
    let attempt = 0
    const prepare = vi.fn(async (_signal: AbortSignal, ctx?: { readonly operationId: string }) => {
      attempt += 1
      if (attempt === 1) {
        throw new Error(`fatal: Remote branch missing not found in upstream origin (${ctx?.operationId})`)
      }
      return { path: '/tmp/repos/acme/demo', suggestedName: 'demo', suggestedIcon: 'lucide:rocket' }
    })

    const { taskId } = service.startTask({
      sourceKey: 'builtin.vcs:git-clone',
      name: 'demo',
      trimmedName: 'demo',
      isNameManuallyEdited: true,
      icon: null,
      isIconManuallyEdited: true,
      targetPathPreview: '/tmp/repos/acme/demo',
      sourceFormState: { url: 'https://github.com/acme/demo', branch: 'missing' },
      prepare
    })

    await flushMicrotasks()

    const failed = service.getSnapshot().tasks[0]
    expect(failed).toMatchObject({
      id: taskId,
      operationId: 'op-1',
      status: 'failed',
      errorCategory: 'branch_not_found'
    })

    expect(service.requestEditTask(taskId)).toBe(true)
    expect(service.getSnapshot().pendingEdit).toMatchObject({
      taskId,
      draft: {
        sourceKey: 'builtin.vcs:git-clone',
        name: 'demo',
        icon: null,
        isIconManuallyEdited: true,
        sourceFormState: { url: 'https://github.com/acme/demo', branch: 'missing' },
        replaceTaskId: taskId
      }
    })

    expect(service.retryTask(taskId)).toBe(true)
    await flushMicrotasks()

    expect(prepare).toHaveBeenCalledTimes(2)
    expect(registerWorkspace).toHaveBeenCalledWith(expect.objectContaining({ icon: null }))
    expect(patchWorkspace).not.toHaveBeenCalled()
    expect(service.getSnapshot().tasks[0]).toMatchObject({
      id: taskId,
      operationId: 'op-2',
      status: 'succeeded'
    })
  })

  it('preserves existing saved icons on auto-suggestion, PATCHes explicit null resets, guards registering cancel, and keeps POSIX backslashes in names', async () => {
    registerWorkspace.mockResolvedValueOnce(makeWorkspace({ id: 'ws-existing', name: 'saved', icon: 'lucide:rocket' }))
    service.startTask({
      sourceKey: 'builtin.github:repos',
      name: 'saved',
      trimmedName: '',
      isNameManuallyEdited: false,
      icon: 'url:https://github.com/octocat.png?size=64',
      isIconManuallyEdited: false,
      prepare: async () => ({
        path: '/tmp/repos/acme/saved',
        suggestedName: 'saved',
        suggestedIcon: 'url:https://github.com/octocat.png?size=64'
      })
    })
    await flushMicrotasks()
    expect(patchWorkspace).not.toHaveBeenCalled()

    // An explicit reset to automatic mode must override the saved icon.
    registerWorkspace.mockResolvedValueOnce(
      makeWorkspace({ id: 'ws-reset', name: 'team\\repo', icon: 'lucide:rocket' })
    )
    patchWorkspace.mockResolvedValueOnce(makeWorkspace({ id: 'ws-reset', name: 'team\\repo', icon: null }))
    service.startTask({
      sourceKey: 'builtin.vcs:git-clone',
      name: 'team\\repo',
      trimmedName: '',
      isNameManuallyEdited: false,
      icon: null,
      isIconManuallyEdited: true,
      prepare: async () => ({ path: '/tmp/repos/acme/team\\repo' })
    })
    await flushMicrotasks()
    expect(registerWorkspace).toHaveBeenLastCalledWith({
      path: '/tmp/repos/acme/team\\repo',
      name: 'team\\repo',
      icon: null
    })
    expect(patchWorkspace).toHaveBeenCalledWith('ws-reset', { icon: null })

    // Cancellation is blocked once irreversible registration starts.
    let resolveRegister!: (value: AgentWorkspaceEntity) => void
    registerWorkspace.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRegister = resolve
        })
    )
    const { taskId: regTaskId } = service.startTask({
      sourceKey: 'builtin.vcs:git-clone',
      name: 'reg',
      trimmedName: '',
      isNameManuallyEdited: false,
      icon: null,
      isIconManuallyEdited: false,
      prepare: async () => ({ path: '/tmp/repos/acme/reg', suggestedName: 'reg' })
    })
    await flushMicrotasks(4)
    expect(service.getSnapshot().tasks.find((t) => t.id === regTaskId)).toMatchObject({
      id: regTaskId,
      phase: 'registering'
    })
    expect(service.cancelTask(regTaskId)).toBe(false)

    resolveRegister(makeWorkspace({ id: 'ws-reg', name: 'reg', icon: null }))
    await flushMicrotasks()
    expect(service.getSnapshot().tasks.find((t) => t.id === regTaskId)).toMatchObject({
      id: regTaskId,
      status: 'succeeded'
    })
  })
})
