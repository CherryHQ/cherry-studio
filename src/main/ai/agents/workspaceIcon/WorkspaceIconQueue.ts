import { PQueue } from '@shared/utils/async'

import { ICON_LIMITS } from './types'

type Status = 'queued' | 'scanning'
const PRIORITIES = { visible: 0, current: 1, refresh: 2 }
export type WorkspaceIconPriority = keyof typeof PRIORITIES

interface Job {
  priority: WorkspaceIconPriority
  controller: AbortController
  timer?: NodeJS.Timeout
  run: (signal: AbortSignal) => Promise<void>
  onIncomplete: () => void
}

export class WorkspaceIconQueue {
  private readonly queue = new PQueue({ concurrency: 2 })
  private readonly jobs = new Map<string, Job>()
  private readonly queued = new Set<string>()

  status(workspaceId: string): Status | undefined {
    if (!this.jobs.has(workspaceId)) return
    return this.queued.has(workspaceId) ? 'queued' : 'scanning'
  }

  schedule(workspaceId: string, priority: WorkspaceIconPriority, run: Job['run'], onIncomplete: () => void): Status {
    if (priority === 'refresh') this.cancel(workspaceId)
    const existing = this.jobs.get(workspaceId)
    if (existing) {
      if (!this.queued.has(workspaceId)) return 'scanning'
      if (PRIORITIES[priority] <= PRIORITIES[existing.priority]) return 'queued'
      existing.priority = priority
    } else {
      this.jobs.set(workspaceId, { priority, run, onIncomplete, controller: new AbortController() })
    }

    // Reuse each queued ID even across cancellations, so repeated refreshes cannot pile up behind hung reads.
    if (this.queued.has(workspaceId)) {
      this.queue.setPriority(workspaceId, PRIORITIES[priority])
      return 'queued'
    }
    this.queued.add(workspaceId)
    void this.queue.add(() => this.start(workspaceId), { id: workspaceId, priority: PRIORITIES[priority] })
    return this.queued.has(workspaceId) ? 'queued' : 'scanning'
  }

  // Unlike a subscription, a one-shot check or preview must settle when queued, superseded or disconnected.
  async runOnce<T>(key: string, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const { promise, resolve } = Promise.withResolvers<T | undefined>()
    const stop = () => resolve(undefined)
    this.schedule(key, 'refresh', async (signal) => resolve(await run(signal)), stop)
    const job = this.jobs.get(key)
    if (!job) return
    job.controller.signal.addEventListener('abort', stop, { once: true })
    // Start the deadline while queued if both slots are draining earlier reads.
    job.timer ??= setTimeout(() => this.cancel(key), ICON_LIMITS.deadlineMs)
    return promise
  }

  private async start(workspaceId: string): Promise<void> {
    this.queued.delete(workspaceId)
    const job = this.jobs.get(workspaceId)
    if (!job) return
    const { signal } = job.controller
    const fail = () => {
      if (signal.aborted) return
      this.cancel(workspaceId)
      job.onIncomplete()
    }
    job.timer ??= setTimeout(fail, ICON_LIMITS.deadlineMs)
    // PQueue's signal and timeout would free a slot before an in-flight read has actually settled.
    try {
      await job.run(signal)
      if (!signal.aborted) this.jobs.delete(workspaceId)
    } catch {
      fail()
    } finally {
      clearTimeout(job.timer)
    }
  }

  cancel(workspaceId: string): void {
    const job = this.jobs.get(workspaceId)
    this.jobs.delete(workspaceId)
    clearTimeout(job?.timer)
    job?.controller.abort()
  }

  dispose(): void {
    this.queue.clear()
    this.queued.clear()
    for (const id of this.jobs.keys()) this.cancel(id)
  }
}
