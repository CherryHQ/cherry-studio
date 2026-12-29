import { loggerService } from '@logger'

const logger = loggerService.withContext('AcpRuntimeCoordinator')
const DEFAULT_MAX_CONCURRENT_STARTS = 2

type QueuedSlot = {
  priority: 'foreground' | 'background'
  grant: () => void
  reject: (error: unknown) => void
  cleanup: () => void
}

/**
 * Coordinates ACP startup concurrency and foreground preemption:
 * - Caps simultaneous cold starts so restore waves do not contend on CPU or CLI state locks.
 * - Preempts active background probes (model discovery, quota reads) when a foreground chat
 *   connection for the same scope begins starting.
 */
export class AcpRuntimeCoordinator {
  private readonly activeForegroundCounts = new Map<string, number>()
  private readonly activeBackgroundProbes = new Map<string, Set<AbortController>>()
  private available: number
  private readonly waiters: QueuedSlot[] = []

  constructor(private readonly maxConcurrent = DEFAULT_MAX_CONCURRENT_STARTS) {
    this.available = Math.max(1, maxConcurrent)
  }

  private acquireSlot(priority: 'foreground' | 'background', signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.available > 0) {
      this.available -= 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(entry)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(signal?.reason ?? new Error('Aborted while waiting for ACP startup slot'))
      }
      const entry: QueuedSlot = {
        priority,
        grant: () => {
          entry.cleanup()
          resolve()
        },
        reject: (error) => {
          entry.cleanup()
          reject(error)
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort)
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (priority === 'foreground') {
        const firstBackground = this.waiters.findIndex((item) => item.priority === 'background')
        if (firstBackground >= 0) this.waiters.splice(firstBackground, 0, entry)
        else this.waiters.push(entry)
      } else {
        this.waiters.push(entry)
      }
    })
  }

  private releaseSlot(): void {
    const next = this.waiters.shift()
    if (next) {
      next.grant()
      return
    }
    this.available = Math.min(this.maxConcurrent, this.available + 1)
  }

  private preemptBackgroundProbes(scopeKey: string): void {
    const probes = this.activeBackgroundProbes.get(scopeKey)
    if (!probes?.size) return
    logger.debug('Preempting background ACP probes for foreground startup', { scopeKey, count: probes.size })
    for (const controller of [...probes]) {
      controller.abort(new DOMException('Preempted by foreground ACP connection', 'AbortError'))
    }
  }

  hasActiveForeground(scopeKey: string): boolean {
    return (this.activeForegroundCounts.get(scopeKey) ?? 0) > 0
  }

  async withForegroundStartup<T>(scopeKey: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const count = (this.activeForegroundCounts.get(scopeKey) ?? 0) + 1
    this.activeForegroundCounts.set(scopeKey, count)
    this.preemptBackgroundProbes(scopeKey)
    try {
      await this.acquireSlot('foreground', signal)
      try {
        return await work()
      } finally {
        this.releaseSlot()
      }
    } finally {
      const remaining = (this.activeForegroundCounts.get(scopeKey) ?? 1) - 1
      if (remaining <= 0) this.activeForegroundCounts.delete(scopeKey)
      else this.activeForegroundCounts.set(scopeKey, remaining)
    }
  }

  async runBackgroundProbe<T>(
    scopeKey: string,
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    signal?.throwIfAborted()
    if (this.hasActiveForeground(scopeKey)) {
      throw new DOMException('Deferred to active foreground ACP startup', 'AbortError')
    }
    const probeController = new AbortController()
    const combinedSignal = signal ? AbortSignal.any([signal, probeController.signal]) : probeController.signal
    let probes = this.activeBackgroundProbes.get(scopeKey)
    if (!probes) {
      probes = new Set()
      this.activeBackgroundProbes.set(scopeKey, probes)
    }
    probes.add(probeController)
    try {
      if (this.hasActiveForeground(scopeKey)) {
        throw new DOMException('Deferred to active foreground ACP startup', 'AbortError')
      }
      await this.acquireSlot('background', combinedSignal)
      try {
        combinedSignal.throwIfAborted()
        return await work(combinedSignal)
      } finally {
        this.releaseSlot()
      }
    } finally {
      probes.delete(probeController)
      if (probes.size === 0) this.activeBackgroundProbes.delete(scopeKey)
    }
  }
}

export const acpRuntimeCoordinator = new AcpRuntimeCoordinator()

export function acpCoordinatorScopeKey(config: { presetId?: string; executableOverride?: string }): string {
  return config.presetId ?? config.executableOverride ?? 'custom-acp'
}
