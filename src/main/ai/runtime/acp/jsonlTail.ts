import fs from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

const MAX_CHUNK_BYTES = 4 * 1024 * 1024

export interface JsonlTail {
  readNewLines(filePath: string, onLines: (lines: string[]) => void, isStopped: () => boolean): Promise<void>
}

export function createJsonlTail(): JsonlTail {
  let offset = 0
  let remainder = ''
  let decoder = new StringDecoder('utf8')

  return {
    async readNewLines(filePath, onLines, isStopped) {
      let handle: fs.FileHandle | undefined
      try {
        handle = await fs.open(filePath, 'r')
        const { size } = await handle.stat()
        if (size < offset) {
          offset = 0
          remainder = ''
          decoder = new StringDecoder('utf8')
        }
        while (!isStopped() && size > offset) {
          const toRead = Math.min(size - offset, MAX_CHUNK_BYTES)
          const buffer = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buffer, 0, toRead, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
          remainder += decoder.write(buffer.subarray(0, bytesRead))
          const parts = remainder.split(/\r?\n/)
          remainder = parts.pop() ?? ''
          const lines = parts.filter((line) => line.length > 0)
          if (lines.length > 0 && !isStopped()) onLines(lines)
        }
      } catch {
        // CLIs create transcript files lazily, so a missing file just means nothing to read yet.
      } finally {
        await handle?.close().catch(() => {})
      }
    }
  }
}

export function startPolling(tick: (isStopped: () => boolean) => Promise<void>, intervalMs: number): () => void {
  let running = false
  let pending = false
  let stopped = false
  const isStopped = () => stopped

  const run = async (): Promise<void> => {
    if (stopped) return
    if (running) {
      pending = true
      return
    }
    running = true
    try {
      await tick(isStopped)
    } catch {
      // Watched directories come and go while the CLI initializes; the next tick retries.
    } finally {
      running = false
      if (pending && !stopped) {
        pending = false
        void run()
      }
    }
  }

  const timer = setInterval(() => {
    void run()
  }, intervalMs)
  timer.unref?.()
  void run()

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
