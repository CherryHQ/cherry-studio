import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { act, renderHook } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import { useDebouncedRender } from '../hooks/useDebouncedRender'

describe('useDebouncedRender', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('renders only the latest content after the debounce delay', async () => {
    const renderFunction = vi.fn(async () => {})
    const { result } = renderHook(() => useDebouncedRender('', renderFunction, { debounceDelay: 100 }))
    const container = document.createElement('div')
    result.current.containerRef.current = container

    act(() => {
      result.current.triggerRender('first')
      result.current.triggerRender('second')
    })

    expect(result.current.isLoading).toBe(true)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(renderFunction).toHaveBeenCalledOnce()
    expect(renderFunction).toHaveBeenCalledWith('second', container)
    expect(result.current.isLoading).toBe(false)
  })

  it('logs the source-free summary while the original failure stays available', async () => {
    const logError = vi.spyOn(mockRendererLoggerService, 'error').mockImplementation(() => undefined)
    const failure = new Error('unexpected statement: "PRIVATE_MARKER"')
    const renderFunction = vi.fn().mockRejectedValueOnce(failure)
    const describeForReport = () => 'Diagram parse error'
    const { result } = renderHook(() =>
      useDebouncedRender('', renderFunction, { debounceDelay: 100, describeForReport })
    )
    result.current.containerRef.current = document.createElement('div')

    act(() => {
      result.current.triggerRender('broken')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(result.current.cause).toBe(failure)
    expect(result.current.reportMessage).toBe('Diagram parse error')
    expect(logError).toHaveBeenCalledExactlyOnceWith('Diagram parse error')
  })

  it('reports rendering errors and clears them after a successful retry', async () => {
    const renderFunction = vi.fn().mockRejectedValueOnce(new Error('Invalid diagram')).mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => useDebouncedRender('', renderFunction, { debounceDelay: 100 }))
    result.current.containerRef.current = document.createElement('div')

    act(() => {
      result.current.triggerRender('broken')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(result.current.error).toBe('Invalid diagram')
    expect(result.current.cause).toEqual(expect.objectContaining({ message: 'Invalid diagram' }))
    expect(result.current.isLoading).toBe(false)

    act(() => {
      result.current.triggerRender('fixed')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(result.current.error).toBeNull()
    expect(result.current.isLoading).toBe(false)
  })

  it('shows a translated fallback for a non-error failure and keeps the raw value', async () => {
    const renderFunction = vi.fn().mockRejectedValueOnce('renderer crashed')
    const { result } = renderHook(() => useDebouncedRender('', renderFunction, { debounceDelay: 100 }))
    result.current.containerRef.current = document.createElement('div')

    act(() => {
      result.current.triggerRender('broken')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(result.current.error).toBe(i18n.t('preview.render.unknown'))
    expect(result.current.cause).toBe('renderer crashed')
  })

  // The failure overlay would cover the newer diagram that already rendered.
  it('ignores a failure from an older render that settles after a newer one succeeded', async () => {
    let rejectOlder: (error: Error) => void = () => {}
    const renderFunction = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => (rejectOlder = reject)))
      .mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => useDebouncedRender('', renderFunction, { debounceDelay: 100 }))
    result.current.containerRef.current = document.createElement('div')

    act(() => {
      result.current.triggerImmediateRender('older')
    })
    await act(async () => {
      result.current.triggerImmediateRender('newer')
    })
    await act(async () => {
      rejectOlder(new Error('PlantUML server unavailable'))
    })

    expect(result.current.error).toBeNull()
    expect(result.current.cause).toBeNull()
  })

  it('retires queued work when new source commits before passive effects', async () => {
    const renderFunction = async (content: string, container: HTMLDivElement) => {
      container.textContent = content
    }
    const { result, rerender } = renderHook(
      ({ source }) => {
        const preview = useDebouncedRender(source, renderFunction, { debounceDelay: 100 })
        useLayoutEffect(() => {
          if (source === 'new diagram') vi.advanceTimersByTime(50)
        }, [source])
        return preview
      },
      { initialProps: { source: 'old diagram' } }
    )
    const container = document.createElement('div')
    result.current.containerRef.current = container
    act(() => {
      vi.advanceTimersByTime(50)
    })

    rerender({ source: 'new diagram' })

    expect(container.textContent).toBe('')
    expect(result.current.isLoading).toBe(true)
    await act(async () => vi.advanceTimersByTimeAsync(50))
    expect(container.textContent).toBe('new diagram')
    expect(result.current.isLoading).toBe(false)
  })

  it('keeps the new preview loading while a superseded render fails', async () => {
    const previous = Promise.withResolvers<void>()
    const current = Promise.withResolvers<void>()
    const renderFunction = vi.fn().mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
    const { result } = renderHook(() => useDebouncedRender('', renderFunction, { debounceDelay: 100 }))
    result.current.containerRef.current = document.createElement('div')

    act(() => result.current.triggerImmediateRender('old diagram'))
    act(() => result.current.triggerRender('new diagram'))

    await act(async () => previous.reject(new Error('Old source was invalid')))
    expect(result.current.isLoading).toBe(true)
    expect(result.current.error).toBeNull()

    await act(async () => vi.advanceTimersByTimeAsync(100))
    await act(async () => current.resolve())
    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it('does not display a failure after cancelling an in-flight preview', async () => {
    const pending = Promise.withResolvers<void>()
    const renderFunction = () => pending.promise
    const { result } = renderHook(() => useDebouncedRender('', renderFunction))
    result.current.containerRef.current = document.createElement('div')

    act(() => result.current.triggerImmediateRender('old diagram'))
    act(() => result.current.cancelRender())
    await act(async () => pending.reject(new Error('Old source was invalid')))

    expect(result.current.error).toBeNull()
    expect(result.current.isLoading).toBe(false)
  })

  it('cancels pending renders', async () => {
    const renderFunction = vi.fn(async () => {})
    const { result } = renderHook(() => useDebouncedRender('', renderFunction, { debounceDelay: 100 }))
    result.current.containerRef.current = document.createElement('div')

    act(() => {
      result.current.triggerRender('diagram')
      result.current.cancelRender()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(renderFunction).not.toHaveBeenCalled()
    expect(result.current.isLoading).toBe(false)
  })

  it('renders immediately with triggerImmediateRender and cancels pending debounced renders', async () => {
    const renderFunction = vi.fn(async () => {})
    const { result } = renderHook(() => useDebouncedRender('', renderFunction, { debounceDelay: 100 }))
    const container = document.createElement('div')
    result.current.containerRef.current = container

    act(() => {
      result.current.triggerRender('first')
    })

    act(() => {
      result.current.triggerImmediateRender('second')
    })

    expect(renderFunction).toHaveBeenCalledOnce()
    expect(renderFunction).toHaveBeenCalledWith('second', container)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(renderFunction).toHaveBeenCalledOnce()
  })
})
