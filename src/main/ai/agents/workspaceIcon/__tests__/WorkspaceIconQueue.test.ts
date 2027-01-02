import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ICON_LIMITS } from '../types'
import { WorkspaceIconQueue, type WorkspaceIconPriority } from '../WorkspaceIconQueue'

describe('WorkspaceIconQueue', () => {
  let jobs: WorkspaceIconQueue
  const incomplete = vi.fn()

  beforeEach(() => {
    incomplete.mockClear()
    vi.useFakeTimers()
    jobs = new WorkspaceIconQueue()
  })

  afterEach(() => {
    jobs.dispose()
    vi.useRealTimers()
  })

  function block(id: string, priority: WorkspaceIconPriority = 'visible') {
    const read = Promise.withResolvers<void>()
    const run = vi.fn((_: AbortSignal) => read.promise)
    jobs.schedule(id, priority, run, incomplete)
    return { read, signal: run.mock.calls[0][0] }
  }

  it('settles superseded and timed-out previews without releasing blocked slots', async () => {
    const gate = Promise.withResolvers<string>()
    const read = vi.fn(() => gate.promise)
    const first = jobs.runOnce('editor', read)
    const second = jobs.runOnce('editor', read)
    const queued = jobs.runOnce('editor', read)
    expect(await first).toBeUndefined()
    expect(await second).toBeUndefined()
    await vi.advanceTimersByTimeAsync(ICON_LIMITS.deadlineMs)
    expect(await queued).toBeUndefined()
    gate.resolve('stale')
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(2)
    expect(await jobs.runOnce('editor', async () => 'fresh')).toBe('fresh')
  })

  it('prioritizes refresh over promoted current and visible scans, allowing later requests', async () => {
    const first = block('a')
    const second = block('b')
    const order: string[] = []
    const enqueue = (id: string, priority: WorkspaceIconPriority) => {
      const run = async () => {
        order.push(id)
      }
      return jobs.schedule(id, priority, run, incomplete)
    }
    enqueue('visible', 'visible')
    enqueue('promoted', 'visible')
    enqueue('promoted', 'current')
    expect(enqueue('manual', 'refresh')).toBe('queued')
    enqueue('manual', 'current')
    first.read.resolve()
    second.read.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(order).toEqual(['manual', 'promoted', 'visible'])
    enqueue('visible', 'visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(order).toEqual(['manual', 'promoted', 'visible', 'visible'])
  })

  it('supersedes both running and queued refreshes without releasing a blocked slot early', async () => {
    const { read, signal } = block('a', 'refresh')
    const other = block('b')
    const superseded = vi.fn(async () => {})
    const latest = vi.fn(async () => {})
    jobs.schedule('a', 'refresh', superseded, incomplete)
    expect(jobs.schedule('a', 'refresh', latest, incomplete)).toBe('queued')
    expect(signal.aborted).toBe(true)
    expect(latest).not.toHaveBeenCalled()

    read.resolve()
    other.read.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(superseded).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledOnce()
    expect(incomplete).not.toHaveBeenCalled()
  })

  it('reports timeout at the deadline while blocked reads still occupy both slots', async () => {
    const active = [block('a'), block('b')]
    const queued = vi.fn(async () => {})
    jobs.schedule('c', 'refresh', queued, incomplete)
    vi.advanceTimersByTime(ICON_LIMITS.deadlineMs - 1)
    expect(incomplete).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(incomplete).toHaveBeenCalledTimes(2)
    for (const { signal } of active) expect(signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.status('c')).toBe('queued')
    expect(queued).not.toHaveBeenCalled()

    for (const { read } of active) read.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(queued).toHaveBeenCalledOnce()
    expect(incomplete).toHaveBeenCalledTimes(2)
  })

  it('reports a failed scan only once and never passes the error to subscribers', async () => {
    block('a').read.reject(new Error('private details'))
    await vi.advanceTimersByTimeAsync(ICON_LIMITS.deadlineMs)
    expect(incomplete).toHaveBeenCalledExactlyOnceWith()
  })

  it('cancels pending and active jobs without treating late read failures as incomplete', async () => {
    const { read, signal } = block('a')
    const other = block('b')
    const pending = vi.fn(async () => {})
    jobs.schedule('c', 'current', pending, incomplete)
    jobs.cancel('a')
    jobs.cancel('c')
    expect(signal.aborted).toBe(true)
    read.reject(new Error('late failure'))
    await vi.advanceTimersByTimeAsync(0)
    expect(pending).not.toHaveBeenCalled()
    jobs.dispose()
    expect(other.signal.aborted).toBe(true)
    other.read.reject(new Error('disposed'))
    await vi.advanceTimersByTimeAsync(ICON_LIMITS.deadlineMs)
    expect(incomplete).not.toHaveBeenCalled()
  })
})
