import { readFileSync } from 'node:fs'
import type { Worker as NodeWorker, WorkerOptions } from 'node:worker_threads'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const workerHarness = vi.hoisted(() => ({
  instances: [] as NodeWorker[],
  blockingMode: false,
  onTerminate: undefined as
    | ((worker: NodeWorker, originalTerminate: () => Promise<number>) => Promise<number>)
    | undefined
}))

vi.mock('../heifDecodeWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  const { resolve } = await import('node:path')
  return {
    default: (options: WorkerOptions) => {
      const worker = workerHarness.blockingMode
        ? new Worker('while (true) {}', { eval: true })
        : new Worker(resolve('src/main/utils/heifDecodeWorker.ts'), {
            ...options,
            execArgv: ['--require', 'tsx/cjs'],
            env: { ...process.env, TSX_TSCONFIG_PATH: resolve('tsconfig.node.json') }
          })
      const originalTerminate = worker.terminate.bind(worker)
      worker.terminate = () =>
        workerHarness.onTerminate ? workerHarness.onTerminate(worker, originalTerminate) : originalTerminate()
      workerHarness.instances.push(worker)
      return worker
    }
  }
})

import { BaseService } from '@main/core/lifecycle'
import { HeifRenditionService } from '@main/services/HeifRenditionService'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { decodeHeifInWorker } from '../heifDecodeWorkerClient'
import { transcodeHeifToPng } from '../image'
import { assertQuadrants } from './heifFixture'

const quadrantsBytes = readFileSync('tests/fixtures/heif/quadrants.heic')

describe('heifDecodeWorker integration', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    workerHarness.instances.length = 0
    workerHarness.blockingMode = false
    workerHarness.onTerminate = undefined
  })

  afterEach(async () => {
    workerHarness.blockingMode = false
    workerHarness.onTerminate = undefined
    await Promise.all(workerHarness.instances.map((worker) => worker.terminate().catch(() => 0)))
  })

  it('keeps the main event loop responsive during real HEIF decoding and terminates the worker', async () => {
    let settled = false
    const work = transcodeHeifToPng(quadrantsBytes).finally(() => {
      settled = true
    })

    let timerTicked = false
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        timerTicked = true
        resolve()
      }, 0)
    )
    expect(timerTicked).toBe(true)
    expect(settled).toBe(false)

    const png = await work
    await assertQuadrants(png.content)
    expect(workerHarness.instances).toHaveLength(1)
    expect(workerHarness.instances[0].threadId).toBe(-1)
  })

  it('keeps the main event loop responsive via HeifRenditionService and terminates the worker', async () => {
    const service = new HeifRenditionService()
    try {
      let settled = false
      const rendition = service.getRendition({ kind: 'bytes', content: quadrantsBytes }).finally(() => {
        settled = true
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)

      const result = await rendition
      await assertQuadrants(result.content)
      expect(workerHarness.instances).toHaveLength(1)
      expect(workerHarness.instances[0].threadId).toBe(-1)
    } finally {
      await service._doStop()
    }
  })

  it('hard-terminates a CPU-blocking worker when timeoutMs expires', async () => {
    workerHarness.blockingMode = true
    let timerTicks = 0
    const interval = setInterval(() => {
      timerTicks++
    }, 5)
    try {
      const error = await decodeHeifInWorker(quadrantsBytes, { timeoutMs: 30 }).catch((e) => e)
      expect(error).toBeInstanceOf(IpcError)
      expect(error.code).toBe(fileErrorCodes.HEIF_TIMEOUT)
      expect(timerTicks).toBeGreaterThan(0)
      expect(workerHarness.instances).toHaveLength(1)
      expect(workerHarness.instances[0].threadId).toBe(-1)
    } finally {
      clearInterval(interval)
    }
  })

  it('terminates a CPU-blocking worker on HeifRenditionService stop', async () => {
    workerHarness.blockingMode = true
    const service = new HeifRenditionService()
    const request = service.getRendition({ kind: 'bytes', content: quadrantsBytes })
    await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(1))

    const rejection = expect(request).rejects.toMatchObject({ code: fileErrorCodes.HEIF_UNAVAILABLE })
    await service._doStop()
    await rejection
    await vi.waitFor(() => expect(workerHarness.instances[0].threadId).toBe(-1))
  })

  it('holds the active slot until the previous real worker has exited', async () => {
    let releaseTerminate!: () => void
    const firstTerminateHeld = new Promise<void>((resolve) => {
      releaseTerminate = resolve
    })
    let terminateCalls = 0
    workerHarness.onTerminate = async (_worker, originalTerminate) => {
      terminateCalls++
      if (terminateCalls === 1) {
        await firstTerminateHeld
      }
      return originalTerminate()
    }

    const service = new HeifRenditionService()
    try {
      const first = service.getRendition({ kind: 'bytes', content: quadrantsBytes })
      const second = service.getRendition({
        kind: 'bytes',
        content: Buffer.concat([quadrantsBytes, Buffer.from([1])])
      })
      await vi.waitFor(() => expect(terminateCalls).toBe(1))
      expect(workerHarness.instances).toHaveLength(1)

      releaseTerminate()
      const firstResult = await first
      const secondResult = await second
      await assertQuadrants(firstResult.content)
      await assertQuadrants(secondResult.content)
      expect(secondResult.revision).not.toBe(firstResult.revision)
      expect(workerHarness.instances).toHaveLength(2)
      expect(workerHarness.instances.every((worker) => worker.threadId === -1)).toBe(true)
    } finally {
      await service._doStop()
    }
  })

  it.each(['quadrants-truncated.heic', 'not-heif.heic'])(
    'round-trips FILE_HEIF_INVALID for %s across the real worker boundary',
    async (name) => {
      const error = await decodeHeifInWorker(readFileSync(`tests/fixtures/heif/${name}`)).catch((e) => e)
      expect(error).toBeInstanceOf(IpcError)
      expect(error.code).toBe(fileErrorCodes.HEIF_INVALID)
      expect(error.message).toBe(fileErrorCodes.HEIF_INVALID)
      expect(workerHarness.instances).toHaveLength(1)
      expect(workerHarness.instances[0].threadId).toBe(-1)
    }
  )
})
