import fs from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { isSafeKimiAgentId, isSafeKimiSessionId, type KimiSubagentWatcher } from '@cherrystudio/agent-runtime-kimi-acp'

const DEFAULT_POLL_INTERVAL_MS = 300
const MAX_CHUNK_BYTES = 4 * 1024 * 1024

interface JsonlTailState {
  offset: number
  remainder: string
  decoder: StringDecoder
}

export function resolveKimiHome(env: Readonly<Record<string, string>>, fallbackHome: string): string {
  return env.KIMI_CODE_HOME?.trim() || fallbackHome
}

function isStrictlyInside(parentDir: string, childPath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath))
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function hasAgentsDir(sessionDir: string): Promise<boolean> {
  try {
    const stats = await fs.stat(path.join(sessionDir, 'agents'))
    return stats.isDirectory()
  } catch {
    return false
  }
}

async function resolveSessionDir(homeDir: string, sessionId: string): Promise<string | undefined> {
  const sessionsRoot = path.join(homeDir, 'sessions')
  try {
    const raw = await fs.readFile(path.join(homeDir, 'session_index.jsonl'), 'utf8')
    const lines = raw.trim().split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim()
      if (!line) continue
      try {
        const entry = JSON.parse(line) as { sessionId?: unknown; sessionDir?: unknown }
        if (entry.sessionId !== sessionId || typeof entry.sessionDir !== 'string' || !entry.sessionDir.trim()) {
          continue
        }
        const candidate = path.resolve(entry.sessionDir)
        if (
          path.basename(candidate) === sessionId &&
          isStrictlyInside(sessionsRoot, candidate) &&
          (await hasAgentsDir(candidate))
        ) {
          return candidate
        }
      } catch {
        continue
      }
    }
  } catch {
    // Fall back to direct session directory scanning when session_index.jsonl does not exist yet.
  }

  try {
    const workdirs = await fs.readdir(sessionsRoot, { withFileTypes: true })
    for (const entry of workdirs) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const candidate = path.join(sessionsRoot, entry.name, sessionId)
      if (await hasAgentsDir(candidate)) return candidate
    }
  } catch {
    // Sessions directory may not exist until Kimi initializes storage.
  }
  return undefined
}

export function createKimiSubagentWatcher(
  kimiHome: string | (() => string),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
): KimiSubagentWatcher {
  return (sessionId, onEvent) => {
    if (!isSafeKimiSessionId(sessionId)) return () => {}
    const tails = new Map<string, JsonlTailState>()
    let sessionDir: string | undefined
    let polling = false
    let pendingPoll = false
    let disposed = false

    const readJsonlIncremental = async (agentId: string, filePath: string): Promise<void> => {
      let state = tails.get(agentId)
      if (!state) {
        state = { offset: 0, remainder: '', decoder: new StringDecoder('utf8') }
        tails.set(agentId, state)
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
        // Agent wire files appear once Kimi creates that agent's directory.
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
        const homeDir = typeof kimiHome === 'function' ? kimiHome() : kimiHome
        sessionDir ??= await resolveSessionDir(homeDir, sessionId)
        if (!sessionDir || disposed) return

        const agentsDir = path.join(sessionDir, 'agents')
        // Read main wire first so `subagent.spawned` arrives before child events.
        await readJsonlIncremental('main', path.join(agentsDir, 'main', 'wire.jsonl'))
        if (disposed) return

        const entries = (await fs.readdir(agentsDir, { withFileTypes: true })).sort((a, b) =>
          a.name.localeCompare(b.name)
        )
        for (const entry of entries) {
          if (disposed) return
          if (!entry.isDirectory() || entry.name === 'main' || !isSafeKimiAgentId(entry.name)) continue
          await readJsonlIncremental(entry.name, path.join(agentsDir, entry.name, 'wire.jsonl'))
        }
      } catch {
        // Ignore transient directory errors before Kimi flushes session agents.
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
      tails.clear()
    }
  }
}
