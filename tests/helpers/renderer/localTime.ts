import { vi } from 'vitest'

/**
 * Freezes the clock at `now` and makes the local `Date` getters read `offsetHours` from UTC.
 * Renderer tests run in worker threads, where changing `process.env.TZ` has no effect.
 * Undo with `vi.useRealTimers()` and `vi.restoreAllMocks()`.
 */
export function mockLocalTime(now: string, offsetHours: number): void {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) })
  for (const part of ['FullYear', 'Month', 'Date', 'Hours'] as const) {
    vi.spyOn(Date.prototype, `get${part}`).mockImplementation(function (this: Date) {
      return new Date(this.getTime() + offsetHours * 3_600_000)[`getUTC${part}`]()
    })
  }
}
