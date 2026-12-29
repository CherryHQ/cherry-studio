import { parentPort, workerData } from 'node:worker_threads'

import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError, type SerializedIpcError } from '@shared/ipc/errors/IpcError'

import { decodeHeifToRgba } from './heifDecode'

export interface HeifDecodeWorkerInput {
  readonly content: Uint8Array
}

export type HeifDecodeWorkerMessage =
  | { type: 'result'; width: number; height: number; rgba: Uint8Array<ArrayBuffer> }
  | { type: 'error'; error: SerializedIpcError }

if (!parentPort) {
  throw new Error('HEIF decode worker requires a parent port')
}

const port = parentPort
const input = workerData as HeifDecodeWorkerInput

void (async () => {
  try {
    const { width, height, rgba } = await decodeHeifToRgba(input.content)
    port.postMessage({ type: 'result', width, height, rgba } satisfies HeifDecodeWorkerMessage, [rgba.buffer])
  } catch (error) {
    const ipcError = error instanceof IpcError ? error : new IpcError(fileErrorCodes.HEIF_INVALID)
    port.postMessage({ type: 'error', error: ipcError.toJSON() } satisfies HeifDecodeWorkerMessage)
  }
})()
