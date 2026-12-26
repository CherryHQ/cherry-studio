// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useExitPresence } from '../use-exit-presence'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useExitPresence', () => {
  it('keeps the last committed value until exit completes, even with fresh objects on every render', async () => {
    vi.useFakeTimers()
    const initialProps: { title: string | null } = { title: null }
    const { result, rerender } = renderHook(
      ({ title }: { title: string | null }) => useExitPresence(title === null ? null : { title }, 120),
      {
        initialProps
      }
    )
    expect(result.current).toEqual({ value: null, isPresent: false })
    rerender({ title: 'First' })
    rerender({ title: 'Latest' })
    rerender({ title: null })
    await act(() => vi.advanceTimersByTime(119))
    expect(result.current).toEqual({ value: { title: 'Latest' }, isPresent: true })
    await act(() => vi.advanceTimersByTime(1))
    expect(result.current).toEqual({ value: null, isPresent: false })
  })

  it('cancels a pending exit when reopened and preserves non-null falsey values', async () => {
    vi.useFakeTimers()
    const initialProps: { value: number | null } = { value: 1 }
    const { result, rerender } = renderHook(({ value }: { value: number | null }) => useExitPresence(value, 120), {
      initialProps
    })
    rerender({ value: null })
    await act(() => vi.advanceTimersByTime(60))
    rerender({ value: 0 })
    await act(() => vi.advanceTimersByTime(60))
    expect(result.current).toEqual({ value: 0, isPresent: true })
    rerender({ value: null })
    await act(() => vi.advanceTimersByTime(119))
    expect(result.current).toEqual({ value: 0, isPresent: true })
    await act(() => vi.advanceTimersByTime(1))
    expect(result.current).toEqual({ value: null, isPresent: false })
  })
})
