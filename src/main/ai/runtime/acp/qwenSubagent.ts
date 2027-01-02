import fs from 'node:fs/promises'
import path from 'node:path'

import {
  isSafeQwenSessionId,
  sanitizeQwenCwd,
  type QwenSubagentMeta,
  type QwenSubagentWatcher
} from '@cherrystudio/agent-runtime-qwen-acp'

import { createJsonlTail, type JsonlTail, startPolling } from './jsonlTail'

const DEFAULT_POLL_INTERVAL_MS = 300
const META_PREFIX = 'agent-'
const META_SUFFIX = '.meta.json'
const JSONL_SUFFIX = '.jsonl'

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
    const jsonlTails = new Map<string, JsonlTail>()

    return startPolling(async (isStopped) => {
      const entries = (await fs.readdir(subagentsDir)).sort()
      const metaFiles: string[] = []
      const jsonlFiles: string[] = []
      for (const name of entries) {
        if (!name.startsWith(META_PREFIX)) continue
        if (name.endsWith(META_SUFFIX)) metaFiles.push(name)
        else if (name.endsWith(JSONL_SUFFIX)) jsonlFiles.push(name)
      }

      for (const fileName of metaFiles) {
        if (isStopped()) return
        const agentId = fileName.slice(META_PREFIX.length, -META_SUFFIX.length)
        if (!agentId) continue
        try {
          const raw = await fs.readFile(path.join(subagentsDir, fileName), 'utf8')
          if (metaSignatures.get(agentId) === raw) continue
          const meta = parseMeta(raw)
          if (!meta || isStopped()) continue
          metaSignatures.set(agentId, raw)
          onEvent({ kind: 'meta', agentId, meta })
        } catch {
          // Ignore transient read errors while meta JSON is being updated.
        }
      }

      for (const fileName of jsonlFiles) {
        if (isStopped()) return
        const agentId = fileName.slice(META_PREFIX.length, -JSONL_SUFFIX.length)
        if (!agentId) continue
        let tail = jsonlTails.get(agentId)
        if (!tail) {
          tail = createJsonlTail()
          jsonlTails.set(agentId, tail)
        }
        await tail.readNewLines(
          path.join(subagentsDir, fileName),
          (lines) => onEvent({ kind: 'lines', agentId, lines }),
          isStopped
        )
      }
    }, pollIntervalMs)
  }
}
