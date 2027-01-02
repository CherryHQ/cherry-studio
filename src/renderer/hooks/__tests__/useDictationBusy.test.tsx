import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DictationSnapshot } from '@renderer/services/voice'

import { useDictationBusy } from '../useDictationBusy'

type Snapshot = Pick<DictationSnapshot, 'phase' | 'preparing'>

describe('useDictationBusy', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const renderBusy = (initialProps: Snapshot) =>
    renderHook((snapshot: Snapshot) => useDictationBusy(snapshot), { initialProps })

  it('turns busy only when starting takes noticeably long, and starts fresh for the next run', () => {
    const { result, rerender } = renderBusy({ phase: 'starting' })
    act(() => void vi.advanceTimersByTime(100))
    expect(result.current).toBe(false)
    act(() => void vi.advanceTimersByTime(2_000))
    expect(result.current).toBe(true)

    rerender({ phase: 'recording' })
    expect(result.current).toBe(false)
    act(() => void vi.advanceTimersByTime(2_000))
    expect(result.current).toBe(false)

    rerender({ phase: 'idle' })
    rerender({ phase: 'starting' })
    expect(result.current).toBe(false)
  })

  it('stays busy from preparing speech files until recording begins', () => {
    const { result, rerender } = renderBusy({ phase: 'starting' })
    rerender({ phase: 'starting', preparing: true })
    expect(result.current).toBe(true)
    rerender({ phase: 'starting' })
    expect(result.current).toBe(true)
    rerender({ phase: 'recording' })
    expect(result.current).toBe(false)
  })
})
