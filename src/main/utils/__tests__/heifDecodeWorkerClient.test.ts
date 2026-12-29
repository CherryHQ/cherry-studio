import { EventEmitter } from 'node:events'
import type { WorkerOptions } from 'node:worker_threads'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'

class FakeWorker extends EventEmitter {
  readonly terminate = vi.fn<() => Promise<number>>(() => Promise.resolve(0))
  readonly unref = vi.fn()

  constructor(readonly options: WorkerOptions) {
    super()
  }
}

const workerMocks = vi.hoisted(() => ({
  createWorker: vi.fn<(options: WorkerOptions) => FakeWorker>(),
  instances: [] as FakeWorker[]
}))

vi.mock('../heifDecodeWorker?nodeWorker', () => ({ default: workerMocks.createWorker }))

import { HEIF_MAX_BYTES } from '../heifDecode'
import { decodeHeifInWorker } from '../heifDecodeWorkerClient'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('decodeHeifInWorker', () => {
  beforeEach(() => {
    workerMocks.createWorker.mockReset()
    workerMocks.instances.length = 0
    workerMocks.createWorker.mockImplementation((options) => {
      const worker = new FakeWorker(options)
      workerMocks.instances.push(worker)
      return worker
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves decoded RGBA only after worker termination settles', async () => {
    const termination = deferred<number>()
    workerMocks.createWorker.mockImplementationOnce((options) => {
      const worker = new FakeWorker(options)
      worker.terminate.mockReturnValue(termination.promise)
      workerMocks.instances.push(worker)
      return worker
    })

    const rgba = new Uint8Array([1, 2, 3, 255])
    let settled = false
    const resultPromise = decodeHeifInWorker(new Uint8Array([1, 2, 3])).finally(() => {
      settled = true
    })
    const worker = workerMocks.instances[0]
    worker.emit('message', { type: 'result', width: 1, height: 1, rgba })

    await Promise.resolve()
    await Promise.resolve()
    expect(worker.terminate).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)

    termination.resolve(0)
    await expect(resultPromise).resolves.toEqual({ width: 1, height: 1, rgba })
  })

  it('transfers owned tightly-sized input only when transferInput is true', async () => {
    const owned = new Uint8Array([10, 20, 30])
    const p1 = decodeHeifInWorker(owned, { transferInput: true })
    expect(workerMocks.instances[0].options.transferList).toEqual([owned.buffer])
    workerMocks.instances[0].emit('message', {
      type: 'result',
      width: 1,
      height: 1,
      rgba: new Uint8Array([0, 0, 0, 255])
    })
    await p1

    const caller = new Uint8Array([10, 20, 30])
    const p2 = decodeHeifInWorker(caller)
    expect(workerMocks.instances[1].options.transferList).toBeUndefined()
    workerMocks.instances[1].emit('message', {
      type: 'result',
      width: 1,
      height: 1,
      rgba: new Uint8Array([0, 0, 0, 255])
    })
    await p2
    expect(caller.byteLength).toBe(3)

    const backing = new Uint8Array([1, 2, 3, 4])
    const view = backing.subarray(1, 3)
    const p3 = decodeHeifInWorker(view, { transferInput: true })
    expect(workerMocks.instances[2].options.transferList).toBeUndefined()
    workerMocks.instances[2].emit('message', {
      type: 'result',
      width: 1,
      height: 1,
      rgba: new Uint8Array([0, 0, 0, 255])
    })
    await p3
  })

  it.each([
    [fileErrorCodes.HEIF_INVALID, 'HEIF invalid', undefined],
    [fileErrorCodes.HEIF_TOO_LARGE, 'HEIF pixel count exceeds the limit', { limit: 'pixels' }],
    [fileErrorCodes.HEIF_UNAVAILABLE, fileErrorCodes.HEIF_UNAVAILABLE, undefined],
    [fileErrorCodes.HEIF_TIMEOUT, fileErrorCodes.HEIF_TIMEOUT, undefined]
  ])('reconstructs allowed error code %s from worker message', async (code, message, data) => {
    const promise = decodeHeifInWorker(new Uint8Array([1]))
    workerMocks.instances[0].emit('message', {
      type: 'error',
      error: data ? { code, message, data } : { code, message }
    })
    const error = await promise.catch((e) => e)
    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(code)
    expect(error.message).toBe(message)
    expect(error.data).toEqual(data)
    expect(workerMocks.instances[0].terminate).toHaveBeenCalledTimes(1)
  })

  it('sanitizes unknown error codes, raw worker errors, exits, and spawn failures', async () => {
    const unknownPromise = decodeHeifInWorker(new Uint8Array([1]))
    workerMocks.instances[0].emit('message', {
      type: 'error',
      error: { code: 'SOME_OTHER_CODE', message: '/private/secret: leak' }
    })
    await expect(unknownPromise).rejects.toMatchObject({
      code: fileErrorCodes.HEIF_INVALID,
      message: fileErrorCodes.HEIF_INVALID
    })

    const errorEventPromise = decodeHeifInWorker(new Uint8Array([1]))
    workerMocks.instances[1].emit('error', new Error('/private/secret: native crash'))
    await expect(errorEventPromise).rejects.toMatchObject({
      code: fileErrorCodes.HEIF_UNAVAILABLE,
      message: fileErrorCodes.HEIF_UNAVAILABLE
    })

    const exitPromise = decodeHeifInWorker(new Uint8Array([1]))
    workerMocks.instances[2].emit('exit', 1)
    await expect(exitPromise).rejects.toMatchObject({
      code: fileErrorCodes.HEIF_UNAVAILABLE,
      message: fileErrorCodes.HEIF_UNAVAILABLE
    })

    workerMocks.createWorker.mockImplementationOnce(() => {
      throw new Error('/private/secret: spawn failed')
    })
    await expect(decodeHeifInWorker(new Uint8Array([1]))).rejects.toMatchObject({
      code: fileErrorCodes.HEIF_UNAVAILABLE,
      message: fileErrorCodes.HEIF_UNAVAILABLE
    })
  })

  it('terminates the worker and waits for teardown on abort and timeout', async () => {
    const abortTermination = deferred<number>()
    workerMocks.createWorker.mockImplementationOnce((options) => {
      const worker = new FakeWorker(options)
      worker.terminate.mockReturnValue(abortTermination.promise)
      workerMocks.instances.push(worker)
      return worker
    })
    const controller = new AbortController()
    const reason = new Error('stopped by caller')
    let abortSettled = false
    const aborted = decodeHeifInWorker(new Uint8Array([1]), { signal: controller.signal }).finally(() => {
      abortSettled = true
    })
    controller.abort(reason)
    await Promise.resolve()
    expect(workerMocks.instances[0].terminate).toHaveBeenCalledTimes(1)
    expect(abortSettled).toBe(false)
    abortTermination.resolve(0)
    await expect(aborted).rejects.toBe(reason)

    vi.useFakeTimers()
    const timeoutTermination = deferred<number>()
    workerMocks.createWorker.mockImplementationOnce((options) => {
      const worker = new FakeWorker(options)
      worker.terminate.mockReturnValue(timeoutTermination.promise)
      workerMocks.instances.push(worker)
      return worker
    })
    let timeoutSettled = false
    const timedOut = decodeHeifInWorker(new Uint8Array([1]), { timeoutMs: 250 }).finally(() => {
      timeoutSettled = true
    })
    await vi.advanceTimersByTimeAsync(250)
    expect(workerMocks.instances[1].terminate).toHaveBeenCalledTimes(1)
    expect(timeoutSettled).toBe(false)
    timeoutTermination.resolve(0)
    await expect(timedOut).rejects.toMatchObject({ code: fileErrorCodes.HEIF_TIMEOUT })
  })

  it('rejects pre-check failures without spawning a worker', async () => {
    await expect(
      decodeHeifInWorker(new Uint8Array([1]), { signal: AbortSignal.abort(new Error('pre-aborted')) })
    ).rejects.toThrow('pre-aborted')
    await expect(decodeHeifInWorker(new Uint8Array(HEIF_MAX_BYTES + 1))).rejects.toMatchObject({
      code: fileErrorCodes.HEIF_TOO_LARGE,
      data: { limit: 'input_bytes' }
    })
    await expect(decodeHeifInWorker(new Uint8Array([1]), { timeoutMs: 0 })).rejects.toMatchObject({
      code: fileErrorCodes.HEIF_TIMEOUT
    })
    expect(workerMocks.createWorker).not.toHaveBeenCalled()
  })
})
