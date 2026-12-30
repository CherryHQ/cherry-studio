import { describe, expect, it } from 'vitest'

import { DiffFileCache } from '@renderer/services/agentDiff/fileCache'

import { DiffFetchScheduler } from '../diffFetchScheduler'

describe('DiffFetchScheduler', () => {
  it('caps in-flight tasks and aborts queued tasks immediately', async () => {
    const scheduler = new DiffFetchScheduler(2)
    let active = 0
    let peak = 0
    const resolvers: Array<() => void> = []

    const run = (signal: AbortSignal, id: number) =>
      scheduler.schedule(signal, () => {
        active += 1
        peak = Math.max(peak, active)
        return new Promise<number>((resolve) => {
          resolvers.push(() => {
            active -= 1
            resolve(id)
          })
        })
      })

    const c1 = new AbortController()
    const c2 = new AbortController()
    const c3 = new AbortController()
    const c4 = new AbortController()

    const p1 = run(c1.signal, 1)
    const p2 = run(c2.signal, 2)
    const p3 = run(c3.signal, 3)
    const p4 = run(c4.signal, 4)

    expect(active).toBe(2)
    expect(peak).toBe(2)

    // Abort queued task 3 before a slot opens; it must reject immediately and never start.
    c3.abort()
    await expect(p3).rejects.toThrow(/Aborted/)

    resolvers.shift()?.()
    await expect(p1).resolves.toBe(1)
    expect(active).toBe(2)
    expect(peak).toBe(2)

    resolvers.shift()?.()
    resolvers.shift()?.()
    await expect(p2).resolves.toBe(2)
    await expect(p4).resolves.toBe(4)
  })

  it('propagates caller aborts through DiffFileCache so obsolete queued jobs free scheduler slots', async () => {
    const scheduler = new DiffFetchScheduler(1)
    const cache = new DiffFileCache()
    const started: string[] = []
    let releaseFirst!: () => void

    const c1 = new AbortController()
    const c2 = new AbortController()
    const c3 = new AbortController()

    const p1 = cache.load(
      'scope:a',
      'v1',
      (signal) =>
        scheduler.schedule(signal, () => {
          started.push('a')
          return new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                format: 'patch',
                path: 'a.ts',
                previousPath: null,
                kind: 'modified',
                binary: false,
                patch: 'a',
                truncated: false
              })
          })
        }),
      c1.signal
    )

    // Queue `b` behind `a`, then abort `b` before `a` finishes.
    const p2 = cache.load(
      'scope:b',
      'v1',
      (signal) =>
        scheduler.schedule(signal, async () => {
          started.push('b')
          return {
            format: 'patch',
            path: 'b.ts',
            previousPath: null,
            kind: 'modified',
            binary: false,
            patch: 'b',
            truncated: false
          }
        }),
      c2.signal
    )

    // Let microtasks enqueue both tasks into the scheduler.
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toEqual(['a'])

    c2.abort()
    await expect(p2).rejects.toThrow(/Aborted/)

    const p3 = cache.load(
      'scope:c',
      'v1',
      (signal) =>
        scheduler.schedule(signal, async () => {
          started.push('c')
          return {
            format: 'patch',
            path: 'c.ts',
            previousPath: null,
            kind: 'modified',
            binary: false,
            patch: 'c',
            truncated: false
          }
        }),
      c3.signal
    )

    releaseFirst()
    await expect(p1).resolves.toMatchObject({ path: 'a.ts' })
    await expect(p3).resolves.toMatchObject({ path: 'c.ts' })
    expect(started).toEqual(['a', 'c'])
  })
})
