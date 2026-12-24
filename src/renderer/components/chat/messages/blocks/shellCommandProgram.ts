import { useEffect, useState } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { ShellCommandProgram } from '@shared/ipc/schemas/toolResult'

export type { ShellCommandProgram }
export type ShellCommandDialect = 'bash' | 'powershell'

export interface ShellCommandClassificationInput {
  readonly command: string
  readonly dialect?: ShellCommandDialect
}

const MAX_CACHE_ENTRIES = 2000
const MAX_BATCH_SIZE = 128

const cache = new Map<string, ShellCommandProgram | null>()
const pending = new Map<string, { command: string; dialect: ShellCommandDialect }>()
const inflight = new Map<string, Promise<void>>()
const missWaiters = new Set<() => void>()
let pendingFlushPromise: Promise<void> | undefined

function makeCacheKey(command: string, dialect: ShellCommandDialect): string {
  return `${dialect}\0${command}`
}

function cacheGet(key: string): ShellCommandProgram | null | undefined {
  if (!cache.has(key)) return undefined
  const value = cache.get(key)!
  cache.delete(key)
  cache.set(key, value)
  return value
}

function cacheSet(key: string, value: ShellCommandProgram | null): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function scheduleFlush(): Promise<void> {
  if (pendingFlushPromise) return pendingFlushPromise

  pendingFlushPromise = new Promise<void>((resolve) => {
    queueMicrotask(() => {
      const batchPromise = pendingFlushPromise
      pendingFlushPromise = undefined
      const entries = [...pending.entries()]
      pending.clear()

      if (batchPromise) {
        for (const [key] of entries) inflight.set(key, batchPromise)
      }

      const run = async () => {
        let resolvedNonNull = false
        for (let offset = 0; offset < entries.length; offset += MAX_BATCH_SIZE) {
          const chunk = entries.slice(offset, offset + MAX_BATCH_SIZE)
          try {
            const results = await ipcApi.request('tool_result.classify_shell_commands', {
              commands: chunk.map(([, item]) => item)
            })
            for (let i = 0; i < chunk.length; i++) {
              const [key] = chunk[i]
              const value = results[i] ?? null
              if (value) resolvedNonNull = true
              cacheSet(key, value)
            }
          } catch {
            // Leave entries uncached if IPC is unavailable (e.g. non-Electron test hosts).
          } finally {
            for (const [key] of chunk) inflight.delete(key)
          }
        }
        if (resolvedNonNull && missWaiters.size > 0) {
          const waiters = [...missWaiters]
          missWaiters.clear()
          for (const notify of waiters) notify()
        }
        resolve()
      }

      void run()
    })
  })

  return pendingFlushPromise
}

export function hasCachedShellCommandProgram(
  command: string | undefined,
  dialect: ShellCommandDialect = 'bash'
): boolean {
  const trimmed = command?.trim()
  if (!trimmed) return true
  return cache.has(makeCacheKey(trimmed, dialect))
}

/**
 * Synchronously reads a cached main-process tree-sitter shell classification.
 * On a cache miss, schedules a microtask-batched IPC lookup and returns `undefined`.
 */
export function getCachedShellCommandProgram(
  command: string | undefined,
  dialect: ShellCommandDialect = 'bash',
  enqueueOnMiss = true
): ShellCommandProgram | undefined {
  const trimmed = command?.trim()
  if (!trimmed) return undefined
  const key = makeCacheKey(trimmed, dialect)
  const value = cacheGet(key)
  if (value !== undefined) return value ?? undefined
  if (enqueueOnMiss && !inflight.has(key) && !pending.has(key)) {
    pending.set(key, { command: trimmed, dialect })
    void scheduleFlush()
  }
  return undefined
}

/** Registers a one-shot callback invoked when the next non-null shell classification batch lands. */
export function subscribeNextShellClassification(notify: () => void): () => void {
  missWaiters.add(notify)
  return () => {
    missWaiters.delete(notify)
  }
}

export function hasPendingShellClassifications(): boolean {
  return pending.size > 0 || inflight.size > 0
}

/**
 * Batch-preheats shell command classifications via main-process tree-sitter IPC.
 * Resolves to `true` if any previously uncached command produced a non-null program.
 */
export async function preheatShellCommandPrograms(
  inputs: readonly ShellCommandClassificationInput[]
): Promise<boolean> {
  const keysToWait: string[] = []
  let needsPendingFlush = false

  for (const input of inputs) {
    const trimmed = input.command.trim()
    if (!trimmed) continue
    const dialect = input.dialect ?? 'bash'
    const key = makeCacheKey(trimmed, dialect)
    if (cache.has(key)) continue
    keysToWait.push(key)
    if (pending.has(key)) {
      needsPendingFlush = true
    } else if (!inflight.has(key)) {
      pending.set(key, { command: trimmed, dialect })
      needsPendingFlush = true
    }
  }

  if (!keysToWait.length) return false

  const waits = new Set<Promise<void>>()
  if (needsPendingFlush) waits.add(scheduleFlush())
  for (const key of keysToWait) {
    const existing = inflight.get(key)
    if (existing) waits.add(existing)
  }
  await Promise.all(waits)

  return keysToWait.some((key) => Boolean(cache.get(key)))
}

/**
 * Preheats shell classifications scoped strictly to the provided commands and
 * bumps a local revision only when one of those commands resolves to a foldable program.
 */
export function usePreheatedShellPrograms(inputs: readonly ShellCommandClassificationInput[]): number {
  const [revision, setRevision] = useState(0)

  const missingKey = inputs
    .map((item) => {
      const trimmed = item.command.trim()
      if (!trimmed) return ''
      const dialect = item.dialect ?? 'bash'
      const key = makeCacheKey(trimmed, dialect)
      return cache.has(key) ? '' : key
    })
    .filter(Boolean)
    .join('\n')

  useEffect(() => {
    if (!missingKey) return
    let cancelled = false
    void preheatShellCommandPrograms(inputs).then((changed) => {
      if (!cancelled && changed) setRevision((value) => value + 1)
    })
    return () => {
      cancelled = true
    }
    // `missingKey` captures the exact uncached command/dialect set for this render.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [missingKey])

  return revision
}

/** Test helper: pre-populate the synchronous shell classification cache. */
export function seedShellCommandProgramCache(
  entries: ReadonlyArray<{ command: string; dialect?: ShellCommandDialect; result: ShellCommandProgram | null }>
): void {
  for (const { command, dialect = 'bash', result } of entries) {
    const trimmed = command.trim()
    if (!trimmed) continue
    cacheSet(makeCacheKey(trimmed, dialect), result)
  }
}

/** Test helper: clear cached and pending shell classifications. */
export function clearShellCommandProgramCache(): void {
  cache.clear()
  pending.clear()
  inflight.clear()
  missWaiters.clear()
  pendingFlushPromise = undefined
}
