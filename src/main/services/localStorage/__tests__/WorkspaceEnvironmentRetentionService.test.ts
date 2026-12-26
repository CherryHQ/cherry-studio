import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { JobContext, JobHandler } from '@main/core/job/types'

const {
  getMock,
  subscribeChangeMock,
  registerHandlerMock,
  getJobScheduleMock,
  registerJobScheduleMock,
  enqueueMock,
  listUnreferencedMock,
  inspectReleaseMock,
  releaseMock
} = vi.hoisted(() => ({
  getMock: vi.fn(),
  subscribeChangeMock: vi.fn(),
  registerHandlerMock: vi.fn(),
  getJobScheduleMock: vi.fn(),
  registerJobScheduleMock: vi.fn(),
  enqueueMock: vi.fn(),
  listUnreferencedMock: vi.fn(),
  inspectReleaseMock: vi.fn(),
  releaseMock: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'PreferenceService') {
        return {
          get: getMock,
          subscribeChange: subscribeChangeMock
        }
      }
      if (name === 'JobManager') {
        return {
          registerHandler: registerHandlerMock,
          getJobSchedule: getJobScheduleMock,
          registerJobSchedule: registerJobScheduleMock,
          enqueue: enqueueMock
        }
      }
      throw new Error(`Unexpected service ${name}`)
    }
  }
}))

vi.mock('@data/services/AgentWorkspaceEnvironmentService', () => ({
  agentWorkspaceEnvironmentService: {
    listUnreferenced: listUnreferencedMock
  }
}))

vi.mock('@main/ai/agents/WorkspaceEnvironmentService', () => ({
  workspaceEnvironmentService: {
    inspectRelease: inspectReleaseMock,
    release: releaseMock
  }
}))

import { BaseService } from '@main/core/lifecycle'

import { localStorageService } from '../LocalStorageService'
import { WORKTREE_RETENTION_JOB, WorkspaceEnvironmentRetentionService } from '../WorkspaceEnvironmentRetentionService'

describe('WorkspaceEnvironmentRetentionService', () => {
  let rootDir: string

  beforeEach(async () => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-retention-'))
    getMock.mockReturnValue(0)
    subscribeChangeMock.mockReturnValue(() => {})
    getJobScheduleMock.mockReturnValue(null)
    registerJobScheduleMock.mockReturnValue({ id: 'sched-1' })
    enqueueMock.mockReturnValue({ id: 'job-1' })
    listUnreferencedMock.mockReturnValue([])
    inspectReleaseMock.mockResolvedValue({
      available: true,
      inUse: false,
      pluginId: 'builtin.vcs',
      risks: [],
      options: []
    })
    releaseMock.mockResolvedValue(undefined)
  })

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true })
  })

  it('registers JobManager handler in onInit, registers idempotent schedule in onReady without cold-start sweep, and enqueues on positive preference change', async () => {
    let registeredHandler: JobHandler | undefined
    registerHandlerMock.mockImplementation((_type: string, handler: JobHandler) => {
      registeredHandler = handler
    })
    let onPreferenceChange: (() => void) | undefined
    subscribeChangeMock.mockImplementation((_key: string, cb: () => void) => {
      onPreferenceChange = cb
      return () => {}
    })

    const service = new WorkspaceEnvironmentRetentionService()
    await service._doInit()

    expect(registerHandlerMock).toHaveBeenCalledWith(WORKTREE_RETENTION_JOB, expect.any(Object))
    expect(registerJobScheduleMock).toHaveBeenCalledWith({
      type: WORKTREE_RETENTION_JOB,
      trigger: { kind: 'interval', ms: 12 * 60 * 60 * 1000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'after-startup', minutes: 3 }
    })
    // No cold-start filesystem sweep runs synchronously on boot.
    expect(listUnreferencedMock).not.toHaveBeenCalled()

    // Turning retention to 0 does not enqueue a job.
    getMock.mockReturnValue(0)
    onPreferenceChange?.()
    expect(enqueueMock).not.toHaveBeenCalled()

    // Turning retention on enqueues a JobManager job, and executing the handler runs the sweep.
    getMock.mockReturnValue(30)
    onPreferenceChange?.()
    expect(enqueueMock).toHaveBeenCalledWith(WORKTREE_RETENTION_JOB, {})

    await registeredHandler?.execute({ signal: new AbortController().signal } as JobContext)
    expect(listUnreferencedMock).toHaveBeenCalledTimes(1)

    await service._doStop()
    await service._doDestroy()
  })

  it('cancels and awaits an in-flight sweep during onStop before resolving', async () => {
    const envDir = path.join(rootDir, 'in-flight-wt')
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    await fs.mkdir(envDir, { recursive: true })
    await fs.writeFile(path.join(envDir, 'file.txt'), 'old')
    await fs.utimes(path.join(envDir, 'file.txt'), oldDate, oldDate)
    await fs.utimes(envDir, oldDate, oldDate)

    listUnreferencedMock.mockReturnValue([
      { id: 'env-stop', path: envDir, createdAt: oldDate.toISOString(), updatedAt: oldDate.toISOString() }
    ])

    let releaseInspect!: () => void
    const inspectGate = new Promise<void>((resolve) => {
      releaseInspect = resolve
    })
    inspectReleaseMock.mockImplementationOnce(async () => {
      await inspectGate
      return { available: true, inUse: false, pluginId: 'builtin.vcs', risks: [], options: [] }
    })

    const service = new WorkspaceEnvironmentRetentionService()
    await service._doInit()
    getMock.mockReturnValue(30)

    const runningSweep = service.sweep()
    await vi.waitFor(() => expect(inspectReleaseMock).toHaveBeenCalledTimes(1))

    let stopSettled = false
    const stopPromise = service._doStop().then(() => {
      stopSettled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopSettled).toBe(false)

    releaseInspect()
    await Promise.all([stopPromise, runningSweep])
    expect(stopSettled).toBe(true)
    // Generation invalidation in onStop prevented release from running after inspect settled.
    expect(releaseMock).not.toHaveBeenCalled()

    await service._doDestroy()
  })

  it('invalidates a queued sweep when auto-release is turned off while waiting for cleanupMutex', async () => {
    const envDir = path.join(rootDir, 'expired-wt')
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    await fs.mkdir(envDir, { recursive: true })
    await fs.writeFile(path.join(envDir, 'file.txt'), 'old')
    await fs.utimes(path.join(envDir, 'file.txt'), oldDate, oldDate)
    await fs.utimes(envDir, oldDate, oldDate)

    listUnreferencedMock.mockReturnValue([
      { id: 'env-1', path: envDir, createdAt: oldDate.toISOString(), updatedAt: oldDate.toISOString() }
    ])

    let onPreferenceChange: (() => void) | undefined
    subscribeChangeMock.mockImplementation((_key: string, cb: () => void) => {
      onPreferenceChange = cb
      return () => {}
    })

    const service = new WorkspaceEnvironmentRetentionService()
    await service._doInit()

    let releaseBlocker!: () => void
    const blocker = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })
    inspectReleaseMock.mockImplementationOnce(async () => {
      await blocker
      return { available: false, inUse: false, pluginId: 'builtin.vcs', risks: [], options: [] }
    })

    const manualCleanup = localStorageService.cleanSafeEnvironments()
    await vi.waitFor(() => expect(inspectReleaseMock).toHaveBeenCalledTimes(1))

    getMock.mockReturnValue(30)
    const queuedSweep = service.sweep()

    getMock.mockReturnValue(0)
    onPreferenceChange?.()

    releaseBlocker()
    await Promise.all([manualCleanup, queuedSweep])

    expect(listUnreferencedMock).toHaveBeenCalledTimes(1)
    await service._doStop()
    await service._doDestroy()
  })
})
