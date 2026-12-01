import { ipcApi } from '@renderer/ipc'
import type { FileMetadata } from '@renderer/types/file'
import type { ImageGenerationMode } from '@shared/data/types/model'

import { fileEntryToMetadata } from '../utils/fileEntryAdapter'
import { runPainting } from './runPainting'
import type { PaintingProviderRuntime } from './types/paintingProviderRuntime'

/**
 * Shared painting generate skeleton. Image generation and atomic output delivery
 * run in the MAIN process via `paintings.generate` (`ipcApi.request`): Main returns
 * persisted files only after attaching them to the frozen painting receipt.
 */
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
  /** Resolved image-generation mode — lets main derive per-model transport
   *  routing from the registry instead of the renderer injecting it. */
  readonly mode?: ImageGenerationMode
  /**
   * Canonical param bag (registry param keys → coerced values; blanks dropped,
   * customSize composed into `size`). main partitions it (`splitParamValues`)
   * and maps it onto each vendor's wire shape — no per-vendor logic here.
   */
  readonly paramValues: Record<string, unknown>
  /** Per-attempt request timeout in ms; omitted uses the transport default. */
  readonly requestTimeoutMs?: number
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
          ...(opts.mode && { mode: opts.mode }),
          paramValues: opts.paramValues,
          ...(opts.requestTimeoutMs && { requestTimeoutMs: opts.requestTimeoutMs }),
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
