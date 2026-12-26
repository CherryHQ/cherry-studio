import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Worker, WorkerOptions } from 'node:worker_threads'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as lifecycleModule from '@main/core/lifecycle'
import { IpcChannel } from '@shared/IpcChannel'
import type { AbsoluteFilePath } from '@shared/types/file'
import { shouldReportFailure } from '@shared/utils/errorReporting'
import type { TreeMutationPushPayload } from '@shared/utils/file'

const { workerState } = vi.hoisted(() => {
  const workerState: {
    platform: NodeJS.Platform
    injectCode?: string
    workers: Worker[]
  } = {
    platform: 'win32',
    workers: []
  }
  return { workerState }
})

vi.mock('@main/core/lifecycle', async (importOriginal) => {
  const actual = await (importOriginal as () => Promise<typeof lifecycleModule>)()
  return {
    ...actual,
    Injectable: () => () => {},
    ServicePhase: () => () => {}
  }
})

vi.mock('../tree/search', () => ({
  listDirectory: async (rootPath: string) => {
    const results: string[] = []
    async function walk(dir: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        results.push(fullPath)
        if (entry.isDirectory()) await walk(fullPath)
      }
    }
    await walk(rootPath)
    return results
  }
}))

vi.mock('../watcherWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  return {
    default: (options: WorkerOptions) => {
      const worker = new Worker(
        `
        const fs = require('node:fs')
        const moduleApi = require('node:module')
        const { workerData } = require('node:worker_threads')
        require('tsx/cjs')
        Object.defineProperty(process, 'platform', { value: workerData.platform })
        const originalWatch = fs.watch
        fs.watch = function (target, watchOptions, listener) {
          if (workerData.injectCode) {
            throw Object.assign(
              new Error(workerData.injectCode + ": illegal operation on a directory, watch '" + target + "'"),
              { code: workerData.injectCode }
            )
          }
          return originalWatch.call(this, target, watchOptions, listener)
        }
        moduleApi.syncBuiltinESMExports()
        require('./src/main/services/file/watcherWorker.ts')
      `,
        {
          ...options,
          eval: true,
          workerData: {
            ...options.workerData,
            platform: workerState.platform,
            injectCode: workerState.injectCode
          }
        }
      )
      workerState.workers.push(worker)
      return worker
    }
  }
})

import { BaseService } from '@main/core/lifecycle'
import { fileHandlers } from '@main/ipc/handlers/file'

import { FileObservationService } from '../observation/FileObservationService'
import { DirectoryTreeManager } from '../tree/DirectoryTreeManager'

function makeSender(id: number) {
  const sentMutations: TreeMutationPushPayload[] = []
  const sender = {
    id,
    isDestroyed: () => false,
    send: (channel: string, event: string, payload: TreeMutationPushPayload) => {
      if (channel === IpcChannel.IpcApi_Event && event === 'file.tree.mutation') sentMutations.push(payload)
    },
    sentMutations
  }
  return sender as typeof sender & WebContents
}

const windowCtx = { senderId: 'win-1' }

describe('file.tree.create watcher EISDIR recovery and diagnostics', () => {
  let root: string
  let observations: FileObservationService
  let treeManager: DirectoryTreeManager
  let sender: ReturnType<typeof makeSender>

  beforeEach(async () => {
    mockMainLoggerService.error.mockClear()
    mockMainLoggerService.warn.mockClear()
    workerState.platform = 'win32'
    workerState.injectCode = undefined
    workerState.workers.length = 0

    root = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-eisdir-')))
    await writeFile(path.join(root, 'existing.txt'), 'existing')

    BaseService.resetInstances()
    sender = makeSender(1)
    observations = new FileObservationService()
    treeManager = new DirectoryTreeManager()
    MockApplicationUtils.setService('WindowManager', {
      getWindow: (id: string) => (id === 'win-1' ? { webContents: sender } : undefined),
      onWindowDestroyed: () => ({ dispose: () => {} })
    })
    MockApplicationUtils.setService('FileObservationService', observations)
    MockApplicationUtils.setService('DirectoryTreeManager', treeManager)
    await treeManager._doInit()
  })

  afterEach(async () => {
    await treeManager.disposeAll()
    await observations._doStop()
    await rm(root, { recursive: true, force: true })
    BaseService.resetInstances()
  })

  it('recovers via polling on Windows when recursive fs.watch throws EISDIR', async () => {
    workerState.platform = 'win32'
    workerState.injectCode = 'EISDIR'

    const created = await fileHandlers['file.tree.create'](
      { rootPath: root as AbsoluteFilePath, options: undefined },
      windowCtx
    )
    expect(Object.keys(created.snapshot.children ?? {})).toContain('existing.txt')

    expect(
      await fileHandlers['file.tree.activate']({ treeId: created.treeId, revision: created.revision }, windowCtx)
    ).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 100))
    await writeFile(path.join(root, 'live.txt'), 'live')

    await vi.waitFor(
      () => {
        expect(
          sender.sentMutations.some(
            (mutation) => mutation.event.type === 'added' && mutation.event.basename === 'live.txt'
          )
        ).toBe(true)
      },
      { timeout: 5000, interval: 50 }
    )
    expect(mockMainLoggerService.error).not.toHaveBeenCalled()
  })

  it('preserves EISDIR errno for FileIpc diagnostics when watching cannot recover', async () => {
    workerState.platform = 'linux'
    workerState.injectCode = 'EISDIR'

    const error = await fileHandlers['file.tree.create'](
      { rootPath: root as AbsoluteFilePath, options: undefined },
      windowCtx
    ).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(Error)
    expect((error as NodeJS.ErrnoException).code).toBe('EISDIR')

    const failureLog = mockMainLoggerService.error.mock.calls.find(
      ([, meta]) => meta && typeof meta === 'object' && meta.operation === 'file.tree.create'
    )
    expect(failureLog).toBeDefined()
    expect(failureLog![1].failure).toEqual({
      source: 'environment',
      kind: 'expected',
      reason: 'eisdir',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failureLog![1].failure)).toBe(false)
  })

  it('preserves the existing EMFILE polling fallback with snapshot and live additions', async () => {
    workerState.platform = 'win32'
    workerState.injectCode = 'EMFILE'

    const created = await fileHandlers['file.tree.create'](
      { rootPath: root as AbsoluteFilePath, options: undefined },
      windowCtx
    )
    expect(Object.keys(created.snapshot.children ?? {})).toContain('existing.txt')

    expect(
      await fileHandlers['file.tree.activate']({ treeId: created.treeId, revision: created.revision }, windowCtx)
    ).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 100))
    await writeFile(path.join(root, 'live.txt'), 'live')

    await vi.waitFor(
      () => {
        expect(
          sender.sentMutations.some(
            (mutation) => mutation.event.type === 'added' && mutation.event.basename === 'live.txt'
          )
        ).toBe(true)
      },
      { timeout: 5000, interval: 50 }
    )
    expect(mockMainLoggerService.error).not.toHaveBeenCalled()
  })
})
