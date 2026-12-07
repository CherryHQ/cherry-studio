import fs from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  isSafeQwenSessionId,
  sanitizeQwenCwd,
  type QwenSubagentMeta,
  type QwenSubagentWatcher
} from '@cherrystudio/agent-runtime-qwen-acp'

const DEFAULT_POLL_INTERVAL_MS = 300
const MAX_CHUNK_BYTES = 4 * 1024 * 1024
const META_PREFIX = 'agent-'
const META_SUFFIX = '.meta.json'
const JSONL_SUFFIX = '.jsonl'

interface JsonlTailState {
  offset: number
  remainder: string
  decoder: StringDecoder
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseMeta(raw: string): QwenSubagentMeta | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function resolveQwenProjectsDir(env: Readonly<Record<string, string>>, fallbackProjectsDir: string): string {
  const runtimeDir = env.QWEN_RUNTIME_DIR?.trim()
  if (runtimeDir && path.isAbsolute(runtimeDir)) return path.join(runtimeDir, 'projects')
  const qwenHome = env.QWEN_HOME?.trim()
  return qwenHome ? path.join(qwenHome, 'projects') : fallbackProjectsDir
}

export function createQwenSubagentWatcher(
  projectsDir: string | (() => string),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
): QwenSubagentWatcher {
  return ({ sessionId, cwd }, onEvent) => {
    if (!isSafeQwenSessionId(sessionId) || !cwd.trim()) return () => {}
    const resolvedProjectsDir = typeof projectsDir === 'function' ? projectsDir() : projectsDir
    const subagentsDir = path.join(resolvedProjectsDir, sanitizeQwenCwd(cwd), 'subagents', sessionId)
    const metaSignatures = new Map<string, string>()
    const jsonlTails = new Map<string, JsonlTailState>()
    let polling = false
    let pendingPoll = false
    let disposed = false

    const readJsonlIncremental = async (agentId: string, filePath: string): Promise<void> => {
      let state = jsonlTails.get(agentId)
      if (!state) {
        state = { offset: 0, remainder: '', decoder: new StringDecoder('utf8') }
        jsonlTails.set(agentId, state)
      }
      let handle: fs.FileHandle | undefined
      try {
        handle = await fs.open(filePath, 'r')
        const { size } = await handle.stat()
        if (size < state.offset) {
          state.offset = 0
          state.remainder = ''
          state.decoder = new StringDecoder('utf8')
        }
        while (!disposed && size > state.offset) {
          const toRead = Math.min(size - state.offset, MAX_CHUNK_BYTES)
          const buffer = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buffer, 0, toRead, state.offset)
          if (bytesRead <= 0) break
          state.offset += bytesRead
          state.remainder += state.decoder.write(buffer.subarray(0, bytesRead))
          const parts = state.remainder.split(/\r?\n/)
          state.remainder = parts.pop() ?? ''
          const lines = parts.filter((line) => line.length > 0)
          if (lines.length > 0 && !disposed) {
            onEvent({ kind: 'lines', agentId, lines })
          }
        }
      } catch {
        // Subagent transcript files appear lazily once a child starts writing.
      } finally {
        await handle?.close().catch(() => {})
      }
    }

    const poll = async (): Promise<void> => {
      if (disposed) return
      if (polling) {
        pendingPoll = true
        return
      }
      polling = true
      try {
        const entries = (await fs.readdir(subagentsDir)).sort()
        const metaFiles: string[] = []
        const jsonlFiles: string[] = []
        for (const name of entries) {
          if (!name.startsWith(META_PREFIX)) continue
          if (name.endsWith(META_SUFFIX)) metaFiles.push(name)
          else if (name.endsWith(JSONL_SUFFIX)) jsonlFiles.push(name)
        }

        for (const fileName of metaFiles) {
          if (disposed) return
          const agentId = fileName.slice(META_PREFIX.length, -META_SUFFIX.length)
          if (!agentId) continue
          try {
            const raw = await fs.readFile(path.join(subagentsDir, fileName), 'utf8')
            if (metaSignatures.get(agentId) === raw) continue
            const meta = parseMeta(raw)
            if (!meta || disposed) continue
            metaSignatures.set(agentId, raw)
            onEvent({ kind: 'meta', agentId, meta })
          } catch {
            // Ignore transient read errors while meta JSON is being updated.
          }
        }

        for (const fileName of jsonlFiles) {
          if (disposed) return
          const agentId = fileName.slice(META_PREFIX.length, -JSONL_SUFFIX.length)
          if (!agentId) continue
          await readJsonlIncremental(agentId, path.join(subagentsDir, fileName))
        }
      } catch {
        // Subagent directory appears only after the first delegated agent starts.
      } finally {
        polling = false
        if (pendingPoll && !disposed) {
          pendingPoll = false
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
      metaSignatures.clear()
      jsonlTails.clear()
    }
  }
}
