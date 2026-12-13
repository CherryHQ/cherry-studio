import fs from 'node:fs/promises'
import path from 'node:path'

import { isSafeKimiAgentId, isSafeKimiSessionId, type KimiSubagentWatcher } from '@cherrystudio/agent-runtime-kimi-acp'

import { createJsonlTail, type JsonlTail, startPolling } from './jsonlTail'

const DEFAULT_POLL_INTERVAL_MS = 300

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
    const tails = new Map<string, JsonlTail>()
    let sessionDir: string | undefined

    const readAgentWire = (agentId: string, filePath: string, isStopped: () => boolean): Promise<void> => {
      let tail = tails.get(agentId)
      if (!tail) {
        tail = createJsonlTail()
        tails.set(agentId, tail)
      }
      return tail.readNewLines(filePath, (lines) => onEvent({ kind: 'lines', agentId, lines }), isStopped)
    }

    return startPolling(async (isStopped) => {
      const homeDir = typeof kimiHome === 'function' ? kimiHome() : kimiHome
      sessionDir ??= await resolveSessionDir(homeDir, sessionId)
      if (!sessionDir || isStopped()) return

      const agentsDir = path.join(sessionDir, 'agents')
      // Read main wire first so `subagent.spawned` arrives before child events.
      await readAgentWire('main', path.join(agentsDir, 'main', 'wire.jsonl'), isStopped)
      if (isStopped()) return

      const entries = (await fs.readdir(agentsDir, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name)
      )
      for (const entry of entries) {
        if (isStopped()) return
        if (!entry.isDirectory() || entry.name === 'main' || !isSafeKimiAgentId(entry.name)) continue
        await readAgentWire(entry.name, path.join(agentsDir, entry.name, 'wire.jsonl'), isStopped)
      }
    }, pollIntervalMs)
  }
}
