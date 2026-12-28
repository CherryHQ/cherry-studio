import fs from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  ANTIGRAVITY_UUID_PATTERN,
  type AntigravityTranscriptWatcher
} from '@cherrystudio/agent-runtime-antigravity-acp'

const DEFAULT_POLL_INTERVAL_MS = 300
const MAX_CHUNK_BYTES = 4 * 1024 * 1024

export function createAntigravityTranscriptWatcher(
  brainDir: string | (() => string),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
): AntigravityTranscriptWatcher {
  return (sessionId, onLines) => {
    if (!ANTIGRAVITY_UUID_PATTERN.test(sessionId)) return () => {}
    const resolvedDir = typeof brainDir === 'function' ? brainDir() : brainDir
    const transcriptPath = path.join(resolvedDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    const decoder = new StringDecoder('utf8')
    let offset = 0
    let remainder = ''
    let reading = false
    let pendingRead = false
    let disposed = false

    const poll = async (): Promise<void> => {
      if (disposed) return
      if (reading) {
        pendingRead = true
        return
      }
      reading = true
      let handle: fs.FileHandle | undefined
      try {
        handle = await fs.open(transcriptPath, 'r')
        const { size } = await handle.stat()
        if (size < offset) {
          offset = 0
          remainder = ''
        }
        while (!disposed && size > offset) {
          const toRead = Math.min(size - offset, MAX_CHUNK_BYTES)
          const buffer = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buffer, 0, toRead, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
          remainder += decoder.write(buffer.subarray(0, bytesRead))
          const parts = remainder.split(/\r?\n/)
          remainder = parts.pop() ?? ''
          const lines = parts.filter((line) => line.length > 0)
          if (lines.length > 0 && !disposed) onLines(lines)
        }
      } catch {
        // Transcript files appear lazily while Antigravity initializes a session or child.
      } finally {
        await handle?.close().catch(() => {})
        reading = false
        if (pendingRead && !disposed) {
          pendingRead = false
          void poll()
        }
      }
    }

    const timer = setInterval(() => {
      void poll()
    }, pollIntervalMs)
    timer.unref?.()
    void poll()

    return () => {
      disposed = true
      clearInterval(timer)
    }
  }
}
