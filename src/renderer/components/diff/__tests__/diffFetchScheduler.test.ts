import { describe, expect, it } from 'vitest'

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
})
