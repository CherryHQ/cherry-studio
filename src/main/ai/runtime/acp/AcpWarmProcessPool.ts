import { isDeepStrictEqual } from 'node:util'

import type { connectAcpStdio, AcpSessionEvents } from '@cherrystudio/agent-runtime-acp/v1'
import { loggerService } from '@logger'

import type { RequestDecision } from './acpPresets'
import type { AcpProcess } from './AcpProcess'
import type { sharedCallbacks } from './sharedCallbacks'

const logger = loggerService.withContext('AcpWarmProcessPool')

const DEFAULT_IDLE_TTL_MS = 120_000
const DEFAULT_MAX_GLOBAL_ENTRIES = 2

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
  controller: AbortController
  promise: Promise<WarmAcpProcessResource>
  resource?: WarmAcpProcessResource
  settled: boolean
  claimed: boolean
  timer?: ReturnType<typeof setTimeout>
  touchedAt: number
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

  private async disposeEntry(entry: WarmEntry): Promise<void> {
    this.removeEntry(entry)
    if (entry.claimed) return
    entry.claimed = true
    entry.controller.abort()
    try {
      const resource = entry.resource ?? (await entry.promise.catch(() => undefined))
      if (resource) {
        await resource.client.shutdown().catch((error) => {
          logger.debug('Failed to shut down evicted warm ACP process', { error })
        })
      }
    } catch {
      /* ignore cleanup errors */
    }
  }

  private scheduleExpiry(entry: WarmEntry): void {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      if (!entry.claimed) void this.disposeEntry(entry)
    }, this.idleTtlMs)
    entry.timer.unref?.()
  }

  prewarm(scope: WarmAcpProcessScope, start: (signal: AbortSignal) => Promise<WarmAcpProcessResource>): Promise<void> {
    const existing = this.entries.find((entry) => !entry.claimed && isDeepStrictEqual(entry.scope, scope))
    if (existing) {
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
      controller,
      promise: Promise.resolve() as unknown as Promise<WarmAcpProcessResource>,
      settled: false,
      claimed: false,
      touchedAt: Date.now()
    }
    entry.promise = start(controller.signal)
      .then((resource) => {
        entry.resource = resource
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
      if (resource.client.signal.aborted) return undefined
      return resource
    } catch (error) {
      if (signal?.aborted) {
        entry.controller.abort()
        void entry.promise.then(
          (resource) => resource.client.shutdown().catch(() => {}),
          () => {}
        )
        throw error
      }
      return undefined
    }
  }

  async invalidateAgent(agentId: string): Promise<void> {
    const matching = this.entries.filter((entry) => entry.scope.agentId === agentId)
    await Promise.all(matching.map((entry) => this.disposeEntry(entry)))
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.entries].map((entry) => this.disposeEntry(entry)))
  }
}

export const acpWarmProcessPool = new AcpWarmProcessPool()
