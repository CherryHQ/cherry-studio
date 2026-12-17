import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type { CallOptions } from '@cherrystudio/plugin-sdk'
import type { PluginStorageHandle, ServerPluginLogger } from '@cherrystudio/plugin-sdk/server'
import type { AgentTurnAfterInput, AgentTurnBeforeInput } from '@cherrystudio/plugin-sdk/server/agent'

import type { VcsProvider } from '../contract'
import type { VcsTurnSnapshotDto } from './rpcContract'

const SNAPSHOT_MAX_FILES = 10_000
const SNAPSHOT_TIMEOUT_MS = 5_000
const MAX_STORED_TURNS_PER_WORKSPACE = 50
const STORAGE_KEY_PREFIX = 'turn-snapshots.workspace.'

interface PendingTurnCapture {
  readonly workspacePath: string
  readonly storageKey: string
  readonly beforeTreeOid: string
  readonly promptExcerpt?: string
  readonly startedAt: number
}

function normalizeWorkspaceKeyPath(workspacePath: string): string {
  const resolved = path.resolve(workspacePath)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function storageKeyForPath(normalizedPath: string): string {
  const digest = createHash('sha256').update(normalizedPath).digest('hex').slice(0, 16)
  return `${STORAGE_KEY_PREFIX}${digest}`
}

function pendingKey(sessionId: string, assistantMessageId: string): string {
  return `${sessionId}:${assistantMessageId}`
}

function sortTurnsNewestFirst(turns: readonly VcsTurnSnapshotDto[]): VcsTurnSnapshotDto[] {
  return [...turns].sort((a, b) => b.completedAt - a.completedAt || b.turnNumber - a.turnNumber)
}

function parseStoredTurns(raw: unknown): VcsTurnSnapshotDto[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is VcsTurnSnapshotDto =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof item.assistantMessageId === 'string' &&
      typeof item.sessionId === 'string' &&
      typeof item.beforeTreeOid === 'string' &&
      typeof item.afterTreeOid === 'string' &&
      typeof item.turnNumber === 'number'
  )
}

export interface TurnSnapshotManager {
  onTurnBefore(input: AgentTurnBeforeInput, opts?: CallOptions): Promise<void>
  onTurnAfter(input: AgentTurnAfterInput, opts?: CallOptions): Promise<void>
  listTurns(
    workspacePath: string,
    opts?: { readonly sessionId?: string; readonly limit?: number }
  ): Promise<VcsTurnSnapshotDto[]>
}

/**
 * Captures shadow-index tree snapshots before and after each Agent turn in git
 * workspaces so users can inspect per-turn diffs (`最近一轮` / `轮次 >`).
 */
export function createTurnSnapshotManager(deps: {
  readonly provider: Pick<VcsProvider, 'detectRepository' | 'captureTreeSnapshot' | 'getDiffSummary'>
  readonly storage?: Pick<PluginStorageHandle, 'kv'>
  readonly logger?: Pick<ServerPluginLogger, 'debug' | 'warn'>
}): TurnSnapshotManager {
  const pending = new Map<string, PendingTurnCapture>()
  const inFlightBefore = new Map<string, Promise<void>>()
  const writeChains = new Map<string, Promise<void>>()
  const memoryFallback = new Map<string, VcsTurnSnapshotDto[]>()

  async function readTurnsByKey(storageKey: string): Promise<VcsTurnSnapshotDto[]> {
    if (!deps.storage) return memoryFallback.get(storageKey) ?? []
    const record = await deps.storage.kv.get<VcsTurnSnapshotDto[]>(storageKey)
    return parseStoredTurns(record?.value)
  }

  async function writeTurnsByKey(storageKey: string, turns: readonly VcsTurnSnapshotDto[]): Promise<void> {
    if (!deps.storage) {
      memoryFallback.set(storageKey, [...turns])
      return
    }
    await deps.storage.kv.set(storageKey, [...turns])
  }

  function enqueueWrite(storageKey: string, task: () => Promise<void>): Promise<void> {
    const prev = writeChains.get(storageKey) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(task)
    writeChains.set(storageKey, next)
    return next.finally(() => {
      if (writeChains.get(storageKey) === next) writeChains.delete(storageKey)
    })
  }

  async function runTurnBefore(input: AgentTurnBeforeInput, opts?: CallOptions): Promise<void> {
    const workspacePath = input.workspacePath?.trim()
    if (!workspacePath) return

    const repo = await deps.provider.detectRepository(workspacePath, opts).catch(() => null)
    if (!repo) return

    const snapshot = await deps.provider.captureTreeSnapshot(
      workspacePath,
      { maxFiles: SNAPSHOT_MAX_FILES, timeoutMs: SNAPSHOT_TIMEOUT_MS },
      opts
    )
    const storageKey = storageKeyForPath(normalizeWorkspaceKeyPath(workspacePath))
    pending.set(pendingKey(input.sessionId, input.assistantMessageId), {
      workspacePath,
      storageKey,
      beforeTreeOid: snapshot.treeOid,
      promptExcerpt: input.promptExcerpt,
      startedAt: Date.now()
    })
  }

  return {
    async onTurnBefore(input, opts) {
      const key = pendingKey(input.sessionId, input.assistantMessageId)
      const work = runTurnBefore(input, opts)
        .catch((error) => {
          deps.logger?.debug('Failed to capture before-turn tree snapshot', {
            sessionId: input.sessionId,
            assistantMessageId: input.assistantMessageId,
            error: error instanceof Error ? error.message : String(error)
          })
        })
        .finally(() => {
          if (inFlightBefore.get(key) === work) inFlightBefore.delete(key)
        })
      inFlightBefore.set(key, work)
      await work
    },

    async onTurnAfter(input, opts) {
      const key = pendingKey(input.sessionId, input.assistantMessageId)
      const pendingWork = inFlightBefore.get(key)
      if (pendingWork) await pendingWork

      const captured = pending.get(key)
      pending.delete(key)
      if (!captured) return

      try {
        const after = await deps.provider.captureTreeSnapshot(
          captured.workspacePath,
          { maxFiles: SNAPSHOT_MAX_FILES, timeoutMs: SNAPSHOT_TIMEOUT_MS },
          opts
        )
        const summary =
          captured.beforeTreeOid === after.treeOid
            ? []
            : await deps.provider.getDiffSummary(
                captured.workspacePath,
                {
                  kind: 'turn',
                  assistantMessageId: input.assistantMessageId,
                  beforeTreeOid: captured.beforeTreeOid,
                  afterTreeOid: after.treeOid
                },
                opts
              )

        const additions = summary.reduce((total, file) => total + file.additions, 0)
        const deletions = summary.reduce((total, file) => total + file.deletions, 0)
        const completedAt = Date.now()

        await enqueueWrite(captured.storageKey, async () => {
          const existing = await readTurnsByKey(captured.storageKey)
          const prevRecord = existing.find((item) => item.assistantMessageId === input.assistantMessageId)
          const maxTurnForSession = existing
            .filter((item) => item.sessionId === input.sessionId)
            .reduce((max, item) => Math.max(max, item.turnNumber), 0)

          const entry: VcsTurnSnapshotDto = {
            turnNumber: prevRecord?.turnNumber ?? maxTurnForSession + 1,
            assistantMessageId: input.assistantMessageId,
            sessionId: input.sessionId,
            ...(captured.promptExcerpt ? { promptExcerpt: captured.promptExcerpt } : {}),
            beforeTreeOid: captured.beforeTreeOid,
            afterTreeOid: after.treeOid,
            status: input.status,
            startedAt: captured.startedAt,
            completedAt,
            fileCount: summary.length,
            additions,
            deletions
          }

          const withoutCurrent = existing.filter((item) => item.assistantMessageId !== input.assistantMessageId)
          const updated = sortTurnsNewestFirst([entry, ...withoutCurrent]).slice(0, MAX_STORED_TURNS_PER_WORKSPACE)
          await writeTurnsByKey(captured.storageKey, updated)
        })
      } catch (error) {
        deps.logger?.warn('Failed to capture after-turn tree snapshot', {
          sessionId: input.sessionId,
          assistantMessageId: input.assistantMessageId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    },

    async listTurns(workspacePath, opts) {
      const normalized = normalizeWorkspaceKeyPath(workspacePath)
      const resolved = path.resolve(workspacePath)
      const primaryKey = storageKeyForPath(normalized)
      let stored = await readTurnsByKey(primaryKey)
      if (stored.length === 0 && normalized !== resolved) {
        stored = await readTurnsByKey(storageKeyForPath(resolved))
      }

      const sessionFilter = opts?.sessionId?.trim()
      const filtered = sessionFilter ? stored.filter((item) => item.sessionId === sessionFilter) : stored
      const limit = opts?.limit ?? MAX_STORED_TURNS_PER_WORKSPACE
      return sortTurnsNewestFirst(filtered).slice(0, limit)
    }
  }
}
