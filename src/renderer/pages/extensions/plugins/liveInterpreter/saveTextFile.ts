import { ipcApi } from '@renderer/ipc'

/** One request of `file.save_stream.write` may carry up to 4 MB. */
const CHUNK_BYTES = 1024 * 1024

/**
 * Asks where to, then saves the text there. False when the dialog is closed without a place. `file.save_text` takes
 * only 1 MB, and a session has no time limit.
 */
export async function saveTextFile(name: string, text: string): Promise<boolean> {
  const stream = await ipcApi.request('file.save_stream.open', { name })
  if (!stream) return false
  try {
    const bytes = new TextEncoder().encode(text)
    for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
      // A copy, because a view would send the whole text each time.
      await ipcApi.request('file.save_stream.write', { ...stream, chunk: bytes.slice(start, start + CHUNK_BYTES) })
    }
    await ipcApi.request('file.save_stream.finish', stream)
    return true
  } catch (error) {
    await ipcApi.request('file.save_stream.abort', stream).catch(() => undefined)
    throw error
  }
}
