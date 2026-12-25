import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { JobContext } from '@main/core/job/types'

vi.mock('@application', async () => {
  const mod = await import('@test-mocks/main/application')
  return mod.mockApplicationFactory()
})

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    listSystemWorkspaceSessions: vi.fn()
  }
}))

import { MockApplicationUtils } from '@test-mocks/main/application'

import { agentSessionService } from '@data/services/AgentSessionService'

import { agentArchiveWorkspaceJobHandler } from '../agentArchiveWorkspaceJobHandler'

const listWorkspaces = vi.mocked(agentSessionService.listSystemWorkspaceSessions)
const archiveWorkspace = vi.fn()
beforeEach(() => {
  MockApplicationUtils.setService('AgentLifecycleService', { quiesceWorkspace: vi.fn() })
  MockApplicationUtils.setService('AgentWorkspaceStorageService', { archiveWorkspace })
})

function makeContext(sessionId: string, signal?: AbortSignal): JobContext<{ sessionId: string }> {
  return {
    jobId: 'job-1',
    input: { sessionId },
    signal: signal ?? new AbortController().signal,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  } as unknown as JobContext<{ sessionId: string }>
}

const archivedWorkspace = {
  id: 'session',
  path: '/workspaces/session',
  deletedAt: 123,
  agentDeletedAt: 123,
  sharedWithLiveSession: false
}

describe('agentArchiveWorkspaceJobHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('declares restart recovery, a shared queue and a batch concurrency cap (AC5/AC6)', () => {
    expect(agentArchiveWorkspaceJobHandler.recovery).toBe('retry')
    expect(agentArchiveWorkspaceJobHandler.defaultQueue?.({ sessionId: 'a' })).toBe('agent.workspace-archive')
    expect(agentArchiveWorkspaceJobHandler.defaultConcurrency).toBe(2)
    expect(agentArchiveWorkspaceJobHandler.defaultRetryPolicy?.maxAttempts).toBeGreaterThan(1)
  })

  it('archives a workspace that is still archived (AC1/AC2)', async () => {
    listWorkspaces.mockReturnValue([archivedWorkspace] as never)
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).resolves.toEqual({
      archived: '/workspaces/session'
    })
    expect(archiveWorkspace).toHaveBeenCalledWith(archivedWorkspace, expect.any(Function), expect.any(Function))
  })

  it('skips a workspace restored after the task was queued (AC3)', async () => {
    listWorkspaces.mockReturnValue([{ ...archivedWorkspace, deletedAt: null }] as never)
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).resolves.toEqual({ skipped: true })
    expect(archiveWorkspace).not.toHaveBeenCalled()
  })

  // Catches a pack of a directory another live session (a task run) is still working in.
  it('skips a workspace another live session references, also when that starts during the close', async () => {
    listWorkspaces.mockReturnValue([{ ...archivedWorkspace, sharedWithLiveSession: true }] as never)
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).resolves.toEqual({ skipped: true })
    expect(archiveWorkspace).not.toHaveBeenCalled()

    listWorkspaces.mockReturnValue([archivedWorkspace] as never)
    archiveWorkspace.mockImplementationOnce(async (_workspace, isStillArchivable) => {
      listWorkspaces.mockReturnValue([{ ...archivedWorkspace, sharedWithLiveSession: true }] as never)
      return (isStillArchivable as () => boolean)() ? 'archived' : 'skipped'
    })
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).resolves.toEqual({ skipped: true })
  })

  it('skips when the workspace row is gone, e.g. permanently deleted (AC5)', async () => {
    listWorkspaces.mockReturnValue([] as never)
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).resolves.toEqual({ skipped: true })
    expect(archiveWorkspace).not.toHaveBeenCalled()
  })

  it('propagates a compression failure so the task retries (AC4)', async () => {
    listWorkspaces.mockReturnValue([archivedWorkspace] as never)
    archiveWorkspace.mockRejectedValueOnce(new Error('disk full'))
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).rejects.toThrow('disk full')
  })

  it('logs a failed attempt with the session id before the task retries', async () => {
    // JobManager records a retry without the cause and a later successful retry
    // clears the stored error, so the handler logs each failed attempt itself.
    listWorkspaces.mockReturnValue([archivedWorkspace] as never)
    const failure = new Error('disk full')
    archiveWorkspace.mockRejectedValueOnce(failure)
    const ctx = makeContext('session')
    await expect(agentArchiveWorkspaceJobHandler.execute(ctx)).rejects.toThrow('disk full')
    expect(ctx.logger.error).toHaveBeenCalledWith('Workspace archive attempt failed', {
      sessionId: 'session',
      error: failure
    })
  })

  it('stops the pack when a purge commits while the strict close is held', async () => {
    listWorkspaces.mockReturnValue([archivedWorkspace] as never)
    archiveWorkspace.mockImplementationOnce(async (_workspace, _quiesce, isStillArchivable) => {
      // The purge lands mid-close, under the storage reservation.
      listWorkspaces.mockReturnValue([] as never)
      return (isStillArchivable as () => boolean)() ? 'archived' : 'skipped'
    })
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).resolves.toEqual({ skipped: true })
  })

  it('rejects on storage contention so the task retries instead of falsely succeeding', async () => {
    listWorkspaces.mockReturnValue([archivedWorkspace] as never)
    archiveWorkspace.mockResolvedValueOnce('busy')
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session'))).rejects.toThrow(/reserved/)
  })

  it('skips when a registered workspace claim blocks the reservation', async () => {
    listWorkspaces.mockReturnValue([archivedWorkspace] as never)
    archiveWorkspace.mockResolvedValueOnce('blocked')
    const ctx = makeContext('session')
    await expect(agentArchiveWorkspaceJobHandler.execute(ctx)).resolves.toEqual({ skipped: true })
    expect(ctx.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('registered workspace claim blocks'),
      expect.objectContaining({ sessionId: 'session' })
    )
  })

  it('rejects when cancelled before the archive starts', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(agentArchiveWorkspaceJobHandler.execute(makeContext('session', controller.signal))).rejects.toThrow(
      'cancelled'
    )
    expect(listWorkspaces).not.toHaveBeenCalled()
  })

  it('logs task failures with the session context for diagnosis (AC4)', async () => {
    mockMainLoggerService.error.mockClear()
    const settled = {
      jobId: 'job-1',
      type: 'agent.archive-system-workspace',
      status: 'failed',
      input: { sessionId: 'session' },
      error: { code: 'X', message: 'disk full', retryable: true },
      attempt: 1,
      metadata: {}
    }
    await agentArchiveWorkspaceJobHandler.onSettled?.(settled as never)
    expect(mockMainLoggerService.error).toHaveBeenCalledWith(
      'System workspace archive failed; directory retained for retry',
      { sessionId: 'session', error: 'disk full' }
    )
  })
})
