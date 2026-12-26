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

  it('retains an undefined payload instead of treating it as absent', async () => {
    vi.useFakeTimers()
    const initialProps: { value: string | undefined | null } = { value: null }
    const { result, rerender } = renderHook(
      ({ value }: { value: string | undefined | null }) => useExitPresence(value, 120),
      {
        initialProps
      }
    )
    rerender({ value: undefined })
    expect(result.current).toEqual({ value: undefined, isPresent: true })
    rerender({ value: null })
    await act(() => vi.advanceTimersByTime(119))
    expect(result.current).toEqual({ value: undefined, isPresent: true })
    await act(() => vi.advanceTimersByTime(1))
    expect(result.current).toEqual({ value: null, isPresent: false })
  })

  it('keeps function-valued payloads intact without invoking them', async () => {
    vi.useFakeTimers()
    const payload = vi.fn(() => 'value')
    const initialProps: { value: (() => string) | null } = { value: payload }
    const { result, rerender } = renderHook(
      ({ value }: { value: (() => string) | null }) => useExitPresence(value, 120),
      { initialProps }
    )
    rerender({ value: null })
    expect(result.current).toEqual({ value: payload, isPresent: true })
    expect(payload).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTime(120))
    expect(result.current).toEqual({ value: null, isPresent: false })
    expect(payload).not.toHaveBeenCalled()
  })
})
