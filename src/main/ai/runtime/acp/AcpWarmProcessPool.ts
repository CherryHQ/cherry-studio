import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import type { connectAcpStdio, AcpSessionEvents } from '@cherrystudio/agent-runtime-acp/v1'
import { loggerService } from '@logger'

import type { RequestDecision } from './acpPresets'
import type { AcpProcess } from './AcpProcess'
import type { sharedCallbacks } from './sharedCallbacks'

const logger = loggerService.withContext('AcpWarmProcessPool')

const DEFAULT_IDLE_TTL_MS = 120_000
const DEFAULT_MAX_GLOBAL_ENTRIES = 2

function releaseWarmUsage(usageId: string | undefined): void {
  if (!usageId) return
  application.getExisting?.('AgentWorkspaceStorageService')?.releaseUsage?.(usageId)
}

function markWarmUsageUnconfirmed(usageId: string | undefined): void {
  if (!usageId) return
  application.getExisting?.('AgentWorkspaceStorageService')?.markUsageUnconfirmed?.(usageId)
}

export type HarnessDecisionRouter = {
  decide: RequestDecision
  register: (decide: RequestDecision, owns: (sessionId: string) => boolean) => () => void
}

export function createHarnessDecisionRouter(): HarnessDecisionRouter {
  const registrations = new Set<{ decide: RequestDecision; owns: (sessionId: string) => boolean }>()
  const decide: RequestDecision = (target, tool, input, signal, settle) => {
    for (const entry of registrations) {
      if (entry.owns(target.sessionId)) return entry.decide(target, tool, input, signal, settle)
    }
    return Promise.reject(new Error(`Unexpected interactive request for session ${target.sessionId}`))
  }
  const register = (decideFn: RequestDecision, owns: (sessionId: string) => boolean) => {
    const entry = { decide: decideFn, owns }
    registrations.add(entry)
    return () => {
      registrations.delete(entry)
    }
  }
  return { decide, register }
}

export type WarmAcpProcessResource = {
  process: AcpProcess
  client: ReturnType<typeof connectAcpStdio>
  router: ReturnType<typeof sharedCallbacks>
  decisionRouter: HarnessDecisionRouter
  sessionId?: string
  usageId?: string
}

export type WarmAcpProcessScope = {
  agentId: string
  presetId?: string
  cwd: string
  executable: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
  launchBypass: boolean
}

type WarmEntry = {
  scope: WarmAcpProcessScope
  sessionId?: string
  usageId?: string
  controller: AbortController
  promise: Promise<WarmAcpProcessResource>
  resource?: WarmAcpProcessResource
  settled: boolean
  claimed: boolean
  timer?: ReturnType<typeof setTimeout>
  closePromise?: Promise<void>
  touchedAt: number
}

type ClosingTracker = {
  cwd: string
  sessionId?: string
  promise: Promise<void>
}

type FailedClosureRecord = {
  usageId: string
  cwd: string
  sessionId?: string
  entry: WarmEntry
}

/**
 * Observer placeholder used only to drive `client.initialize()` during prewarm.
 * Prewarm never calls `create()` or `restore()`, so these callbacks are never invoked.
 */
export const PREWARM_ACP_EVENTS: AcpSessionEvents = {
  opened() {},
  content() {},
  tool() {},
  plan() {},
  title() {},
  notice() {},
  usage() {},
  commands() {},
  options() {},
  compaction() {}
}

/**
 * Holds at most 1 pre-initialized (`spawn + initialize`, no `session/new`) ACP
 * process per agent (and at most 2 globally) so isolated ACP sessions skip cold
 * CLI startup and protocol handshake when the user sends their first message.
 */
export class AcpWarmProcessPool {
  private readonly entries: WarmEntry[] = []
  private readonly closingEntries = new Set<ClosingTracker>()
  private readonly failedClosures = new Map<string, FailedClosureRecord>()

  constructor(
    private readonly options: {
      idleTtlMs?: number
      maxGlobalEntries?: number
    } = {}
  ) {}

  private get idleTtlMs(): number {
    return this.options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
  }

  private get maxGlobalEntries(): number {
    return this.options.maxGlobalEntries ?? DEFAULT_MAX_GLOBAL_ENTRIES
  }

  size(): number {
    return this.entries.length
  }

  private removeEntry(entry: WarmEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    const index = this.entries.indexOf(entry)
    if (index >= 0) this.entries.splice(index, 1)
  }

  private disposeEntry(entry: WarmEntry, options?: { throwOnError?: boolean }): Promise<void> {
    this.removeEntry(entry)
    if (entry.closePromise) {
      return options?.throwOnError ? entry.closePromise : entry.closePromise.catch(() => {})
    }
    if (entry.claimed && !entry.resource) return Promise.resolve()
    entry.claimed = true
    entry.controller.abort()

    const closing = (async () => {
      const resource = entry.resource ?? (await entry.promise.catch(() => undefined))
      const usageId = resource?.usageId ?? entry.usageId
      const sessionId = resource?.sessionId ?? entry.sessionId
      if (!resource) {
        releaseWarmUsage(usageId)
        if (usageId) this.failedClosures.delete(usageId)
        return
      }
      try {
        await resource.client.shutdown()
        releaseWarmUsage(usageId)
        if (usageId) this.failedClosures.delete(usageId)
      } catch (error) {
        markWarmUsageUnconfirmed(usageId)
        if (usageId) {
          this.failedClosures.set(usageId, { usageId, cwd: entry.scope.cwd, sessionId, entry })
        }
        entry.closePromise = undefined
        logger.debug('Failed to shut down evicted warm ACP process', { error })
        throw error
      }
    })()

    const tracker: ClosingTracker = {
      cwd: entry.scope.cwd,
      sessionId: entry.sessionId,
      promise: closing
    }
    this.closingEntries.add(tracker)
    entry.closePromise = closing.finally(() => {
      this.closingEntries.delete(tracker)
    })
    return options?.throwOnError ? entry.closePromise : entry.closePromise.catch(() => {})
  }

  private scheduleExpiry(entry: WarmEntry): void {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      if (!entry.claimed) void this.disposeEntry(entry)
    }, this.idleTtlMs)
    entry.timer.unref?.()
  }

  prewarm(
    scope: WarmAcpProcessScope,
    start: (signal: AbortSignal) => Promise<WarmAcpProcessResource>,
    meta?: { sessionId?: string; usageId?: string }
  ): Promise<void> {
    const existing = this.entries.find((entry) => !entry.claimed && isDeepStrictEqual(entry.scope, scope))
    if (existing) {
      // Reuse existing warm process and release any duplicate usage hold acquired for this call.
      releaseWarmUsage(meta?.usageId)
      existing.touchedAt = Date.now()
      this.scheduleExpiry(existing)
      return existing.promise.then(
        () => undefined,
        () => undefined
      )
    }

    // Keep at most 1 warm entry per agent; replace stale cwd/config entries for the same agent.
    for (const stale of this.entries.filter((entry) => entry.scope.agentId === scope.agentId)) {
      void this.disposeEntry(stale)
    }
    while (this.entries.length >= this.maxGlobalEntries) {
      const oldest = [...this.entries].sort((a, b) => a.touchedAt - b.touchedAt)[0]
      if (!oldest) break
      void this.disposeEntry(oldest)
    }

    const controller = new AbortController()
    const entry: WarmEntry = {
      scope,
      sessionId: meta?.sessionId,
      usageId: meta?.usageId,
      controller,
      promise: Promise.resolve() as unknown as Promise<WarmAcpProcessResource>,
      settled: false,
      claimed: false,
      touchedAt: Date.now()
    }
    entry.promise = start(controller.signal)
      .then((resource) => {
        entry.resource = resource
        entry.sessionId ??= resource.sessionId
        entry.usageId ??= resource.usageId
        entry.settled = true
        if (entry.claimed || controller.signal.aborted || resource.client.signal.aborted) {
          if (!entry.claimed) void this.disposeEntry(entry)
          return resource
        }
        resource.client.signal.addEventListener(
          'abort',
          () => {
            if (!entry.claimed) void this.disposeEntry(entry)
          },
          { once: true }
        )
        this.scheduleExpiry(entry)
        return resource
      })
      .catch((error) => {
        entry.settled = true
        this.removeEntry(entry)
        releaseWarmUsage(entry.usageId)
        throw error
      })

    this.entries.push(entry)
    this.scheduleExpiry(entry)
    return entry.promise.then(
      () => undefined,
      () => undefined
    )
  }

  async claim(scope: WarmAcpProcessScope, signal?: AbortSignal): Promise<WarmAcpProcessResource | undefined> {
    const index = this.entries.findIndex((entry) => !entry.claimed && isDeepStrictEqual(entry.scope, scope))
    if (index < 0) return undefined
    const entry = this.entries[index]
    entry.claimed = true
    this.removeEntry(entry)
    try {
      const resource = await (signal
        ? new Promise<WarmAcpProcessResource>((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason)
              return
            }
            const onAbort = () => reject(signal.reason)
            signal.addEventListener('abort', onAbort, { once: true })
            entry.promise.then(
              (value) => {
                signal.removeEventListener('abort', onAbort)
                resolve(value)
              },
              (error) => {
                signal.removeEventListener('abort', onAbort)
                reject(error)
              }
            )
          })
        : entry.promise)
      const usageId = resource.usageId ?? entry.usageId
      if (resource.client.signal.aborted) {
        releaseWarmUsage(usageId)
        return undefined
      }
      // Handoff: the claiming connection already holds its own workspace usage registration.
      releaseWarmUsage(usageId)
      return resource
    } catch (error) {
      if (signal?.aborted) {
        entry.controller.abort()
        void entry.promise.then(
          (resource) =>
            resource.client
              .shutdown()
              .then(() => releaseWarmUsage(resource.usageId ?? entry.usageId))
              .catch(() => {
                const usageId = resource.usageId ?? entry.usageId
                markWarmUsageUnconfirmed(usageId)
                if (usageId) {
                  this.failedClosures.set(usageId, {
                    usageId,
                    cwd: entry.scope.cwd,
                    sessionId: resource.sessionId ?? entry.sessionId,
                    entry
                  })
                }
              }),
          () => releaseWarmUsage(entry.usageId)
        )
        throw error
      }
      releaseWarmUsage(entry.usageId)
      return undefined
    }
  }

  async invalidateAgent(agentId: string): Promise<void> {
    const matching = this.entries.filter((entry) => entry.scope.agentId === agentId)
    await Promise.all(matching.map((entry) => this.disposeEntry(entry)))
  }

  async closeByWorkspace(cwd?: string, sessionId?: string): Promise<void> {
    const matches = (entryCwd: string, entrySessionId?: string) =>
      (cwd !== undefined && entryCwd === cwd) || (sessionId !== undefined && entrySessionId === sessionId)
    const active = this.entries.filter((entry) => matches(entry.scope.cwd, entry.sessionId))
    const failed = [...this.failedClosures.values()].filter((record) => matches(record.cwd, record.sessionId))
    const inFlight = [...this.closingEntries].filter((tracker) => matches(tracker.cwd, tracker.sessionId))
    await Promise.all([
      ...active.map((entry) => this.disposeEntry(entry, { throwOnError: true })),
      ...failed.map((record) => this.disposeEntry(record.entry, { throwOnError: true })),
      ...inFlight.map((tracker) => tracker.promise)
    ])
  }

  async retryWorkspaceCleanup(usageId: string): Promise<boolean> {
    const record = this.failedClosures.get(usageId)
    if (!record) return false
    await this.disposeEntry(record.entry, { throwOnError: true })
    return true
  }

  async closeAll(): Promise<void> {
    await Promise.all([
      ...[...this.entries].map((entry) => this.disposeEntry(entry)),
      ...[...this.closingEntries].map((tracker) => tracker.promise.catch(() => {}))
    ])
  }
}

export const acpWarmProcessPool = new AcpWarmProcessPool()
