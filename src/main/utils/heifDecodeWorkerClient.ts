import type { Worker, WorkerOptions } from 'node:worker_threads'

import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError, type SerializedIpcError } from '@shared/ipc/errors/IpcError'

import { type DecodedHeifRgba, HEIF_MAX_BYTES } from './heifDecode'
import type { HeifDecodeWorkerMessage } from './heifDecodeWorker'
// oxlint-disable-next-line import/default -- Electron Vite exposes ?nodeWorker imports as default worker factories.
import createHeifDecodeWorker from './heifDecodeWorker?nodeWorker'

const ALLOWED_HEIF_ERROR_CODES = new Set<string>([
  fileErrorCodes.HEIF_INVALID,
  fileErrorCodes.HEIF_TOO_LARGE,
  fileErrorCodes.HEIF_UNAVAILABLE,
  fileErrorCodes.HEIF_TIMEOUT
])

export interface DecodeHeifWorkerOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly transferInput?: boolean
}

function reconstructHeifError(serialized: SerializedIpcError): IpcError {
  if (!serialized || !ALLOWED_HEIF_ERROR_CODES.has(serialized.code)) {
    return new IpcError(fileErrorCodes.HEIF_INVALID)
  }
  return IpcError.fromJSON(serialized)
}

async function terminateWorker(worker: Worker): Promise<void> {
  try {
    await worker.terminate()
  } catch {
    // Worker may have already exited; swallow so callers always settle after teardown.
  }
}

export async function decodeHeifInWorker(
  content: Uint8Array,
  options?: DecodeHeifWorkerOptions
): Promise<DecodedHeifRgba> {
  const signal = options?.signal
  signal?.throwIfAborted()
  if (content.byteLength > HEIF_MAX_BYTES) {
    throw new IpcError(fileErrorCodes.HEIF_TOO_LARGE, 'HEIF input exceeds the limit', { limit: 'input_bytes' })
  }
  if (options?.timeoutMs !== undefined && options.timeoutMs <= 0) {
    throw new IpcError(fileErrorCodes.HEIF_TIMEOUT)
  }

  const workerOptions: WorkerOptions = {
    workerData: { content }
  }
  if (
    options?.transferInput === true &&
    content.byteLength > 0 &&
    content.byteOffset === 0 &&
    content.byteLength === content.buffer.byteLength &&
    content.buffer instanceof ArrayBuffer
  ) {
    workerOptions.transferList = [content.buffer]
  }

  let worker: Worker
  try {
    worker = createHeifDecodeWorker(workerOptions)
  } catch {
    throw new IpcError(fileErrorCodes.HEIF_UNAVAILABLE)
  }

  return new Promise<DecodedHeifRgba>((resolve, reject) => {
    let settled = false
    let timeout: ReturnType<typeof setTimeout> | undefined

    const cleanup = (): void => {
      if (timeout !== undefined) clearTimeout(timeout)
      signal?.removeEventListener('abort', handleAbort)
      worker.removeListener('message', handleMessage)
      worker.removeListener('error', handleError)
      worker.removeListener('exit', handleExit)
    }

    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      // Settle only after termination finishes so WASM memory is reclaimed and active slots stay bounded.
      void terminateWorker(worker).then(callback)
    }

    const handleAbort = (): void => {
      finish(() => reject(signal!.reason))
    }

    const handleMessage = (message: HeifDecodeWorkerMessage): void => {
      if (message.type === 'result') {
        finish(() => resolve({ width: message.width, height: message.height, rgba: message.rgba }))
      } else {
        finish(() => reject(reconstructHeifError(message.error)))
      }
    }

    const handleError = (): void => {
      finish(() => reject(new IpcError(fileErrorCodes.HEIF_UNAVAILABLE)))
    }

    const handleExit = (): void => {
      finish(() => reject(new IpcError(fileErrorCodes.HEIF_UNAVAILABLE)))
    }

    if (options?.timeoutMs !== undefined) {
      timeout = setTimeout(() => {
        finish(() => reject(new IpcError(fileErrorCodes.HEIF_TIMEOUT)))
      }, options.timeoutMs)
      timeout.unref()
    }

    worker.unref?.()
    worker.once('message', handleMessage)
    worker.once('error', handleError)
    worker.once('exit', handleExit)
    signal?.addEventListener('abort', handleAbort, { once: true })

    if (signal?.aborted) {
      handleAbort()
    }
  })
}
