import type { ImageOperation, ParamValues } from '@cherrystudio/provider-registry'
import { ipcApi } from '@renderer/ipc'
import type { FileMetadata } from '@renderer/types/file'

import { fileEntryToMetadata } from '../utils/fileEntryAdapter'
import { runPainting } from './runPainting'
import type { PaintingProviderRuntime } from './types/paintingProviderRuntime'

/** Main returns persisted files only after attaching them to the frozen painting receipt. */
export interface GeneratePaintingOptions {
  readonly paintingId: string
  /** Painting provider runtime (id, name, apiHost, isEnabled). */
  readonly provider: PaintingProviderRuntime
  /** Abort signal — usually `input.abortController.signal`. */
  readonly signal: AbortSignal
  /** Model id chosen by the user; assumed non-empty (caller validates). */
  readonly modelId: string
  /** User-entered prompt; pass `''` when the model allows empty prompts. */
  readonly prompt: string
  /** Business operation, independent of input images. */
  readonly operation: ImageOperation
  readonly requestTimeoutMs?: number
  /** Canonical values; only the terminal adapter maps them to vendor fields. */
  readonly paramValues: ParamValues
  /** Attached input images, already encoded as `data:` URL strings. */
  readonly inputImages?: string[]
}

export function generatePainting(opts: GeneratePaintingOptions): Promise<FileMetadata[]> {
  return runPainting(async () => {
    // The caller awaits model-support prefetch, provider checks and input-image reads
    // before reaching here; an abort during those never fires the listener below.
    if (opts.signal.aborted) {
      throw new DOMException('Image generation aborted', 'AbortError')
    }
    const requestId = crypto.randomUUID()
    const onAbort = () => void ipcApi.request('ai.image.abort', { requestId })
    opts.signal.addEventListener('abort', onAbort, { once: true })
    const result = await ipcApi
      .request('paintings.generate', {
        paintingId: opts.paintingId,
        requestId,
        payload: {
          uniqueModelId: `${opts.provider.id}::${opts.modelId}`,
          prompt: opts.prompt,
          operation: opts.operation,
          requestTimeoutMs: opts.requestTimeoutMs,
          paramValues: opts.paramValues,
          ...(opts.inputImages && opts.inputImages.length > 0 && { inputImages: opts.inputImages })
        }
      })
      // A failure now crosses IpcApi as an IpcError (name 'IpcError'), so an abort would
      // no longer satisfy runPainting's `name === 'AbortError'` cancel check. When the
      // user aborted, re-throw a real AbortError to preserve the silent-cancel behaviour.
      .catch((error) => {
        if (opts.signal.aborted) throw new DOMException('Image generation aborted', 'AbortError')
        throw error
      })
      .finally(() => opts.signal.removeEventListener('abort', onAbort))

    // Main already committed file ownership; a late abort cannot undo that delivery.
    return Promise.all(result.files.map(fileEntryToMetadata))
  })
}
