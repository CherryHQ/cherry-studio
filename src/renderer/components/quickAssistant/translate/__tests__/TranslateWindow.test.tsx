import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import '@testing-library/jest-dom/vitest'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const resizeObserver = ResizeObserver

const state = vi.hoisted(() => ({
  targetLanguage: 'en-us',
  translateModel: { id: 'openai::gpt-4o' } as { id: string } | undefined,
  setTargetLanguage: vi.fn(),
  translateText:
    vi.fn<
      (
        text: string,
        targetLanguage: string,
        onResponse?: (text: string, isComplete: boolean) => void,
        signal?: AbortSignal
      ) => Promise<string>
    >(),
  t: vi.fn((key: string) => key)
}))

vi.mock('@cherrystudio/ui', () => ({
  ScrollArea: MockCherrystudioUI.ScrollArea
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: () => [state.targetLanguage, state.setTargetLanguage]
}))

vi.mock('@renderer/components/LanguageSelect', () => ({
  default: () => null
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => ({ translateModel: state.translateModel })
}))

vi.mock('@renderer/utils/translate', () => ({
  translateText: (...args: Parameters<typeof state.translateText>) => state.translateText(...args)
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: state.t })
}))

import TranslateWindow from '../TranslateWindow'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('TranslateWindow', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', resizeObserver)
    state.targetLanguage = 'en-us'
    state.translateModel = { id: 'openai::gpt-4o' }
    state.setTargetLanguage.mockReset()
    state.translateText.mockReset()
    state.t.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('reports only drained, nonblank output and clears it on restart and unmount', async () => {
    vi.useFakeTimers()
    const report = vi.fn()
    const request = createDeferred<string>()
    state.translateText.mockImplementationOnce((_text, _target, respond) => {
      respond?.('First!', false)
      return request.promise
    })
    const view = render(<TranslateWindow text="hello" onCopyableResultChange={report} />)
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(view.getByText('First!')).toBeInTheDocument()
    expect(report).toHaveBeenLastCalledWith('')
    await act(async () => {
      state.translateText.mock.calls[0][2]?.('First! Second!', true)
      request.resolve('First! Second!')
      await request.promise
    })
    expect(report).toHaveBeenLastCalledWith('')
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(report).toHaveBeenLastCalledWith('First! Second!')

    state.targetLanguage = 'zh-cn'
    state.translateText.mockImplementationOnce(async (_text, _target, respond) => {
      respond?.('你好', true)
      return '你好'
    })
    view.rerender(<TranslateWindow text="hello" onCopyableResultChange={report} />)
    expect(report).toHaveBeenLastCalledWith('')
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(report).toHaveBeenLastCalledWith('你好')
    view.unmount()
    expect(report).toHaveBeenLastCalledWith('')
  })

  it.each(['Partial!', 'Partial'])('never offers a failed stream fragment "%s" for copy', async (partial) => {
    vi.useFakeTimers()
    const report = vi.fn()
    state.translateText.mockImplementationOnce(async (_text, _target, respond) => {
      respond?.(partial, false)
      throw new Error('Stream interrupted')
    })
    const view = render(<TranslateWindow text="hello" onCopyableResultChange={report} />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(view.getByText(partial)).toBeInTheDocument()
    expect(report).toHaveBeenLastCalledWith('')
    expect(report).not.toHaveBeenCalledWith(expect.stringMatching(/.+/))
  })

  it('clears a successful result when the next language stream fails', async () => {
    vi.useFakeTimers()
    const report = vi.fn()
    state.translateText
      .mockImplementationOnce(async (_text, _target, respond) => {
        respond?.('Hello!', true)
        return 'Hello!'
      })
      .mockImplementationOnce(async (_text, _target, respond) => {
        respond?.('Partial', false)
        throw new Error('Stream interrupted')
      })
    const view = render(<TranslateWindow text="hello" onCopyableResultChange={report} />)
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(report).toHaveBeenLastCalledWith('Hello!')
    report.mockClear()
    state.targetLanguage = 'zh-cn'
    view.rerender(<TranslateWindow text="hello" onCopyableResultChange={report} />)
    expect(report).toHaveBeenLastCalledWith('')
    await act(() => vi.advanceTimersByTimeAsync(0))
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(view.getByText('Partial')).toBeInTheDocument()
    expect(report).toHaveBeenLastCalledWith('')
    expect(report).not.toHaveBeenCalledWith(expect.stringMatching(/.+/))
  })

  it('keeps whitespace and missing-model results unavailable', async () => {
    vi.useFakeTimers()
    const report = vi.fn()
    state.translateText.mockImplementationOnce(async (_text, _target, respond) => {
      respond?.('   ', true)
      return '   '
    })
    const view = render(<TranslateWindow text="hello" onCopyableResultChange={report} />)
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(report).toHaveBeenCalledWith('')
    expect(report).not.toHaveBeenCalledWith(expect.stringMatching(/.+/))
    view.unmount()

    report.mockClear()
    state.translateModel = undefined
    render(<TranslateWindow text="hello" onCopyableResultChange={report} />)
    expect(report).toHaveBeenCalledWith('')
    expect(report).not.toHaveBeenCalledWith(expect.stringMatching(/.+/))
  })

  it('keeps Thinking for a leading newline and preserves it when the first phrase arrives', async () => {
    vi.useFakeTimers()
    const request = createDeferred<string>()
    state.translateText.mockImplementationOnce((_text, _target, respond) => {
      respond?.('\nFirst phrase', false)
      return request.promise
    })
    const view = render(<TranslateWindow text="hello" />)
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(view.getByTestId('message-status-placeholder')).toBeInTheDocument()
    act(() => state.translateText.mock.calls[0][2]?.('\nFirst phrase!', false))
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(view.getByText('First phrase!').textContent).toBe('\nFirst phrase!')
    expect(view.queryByTestId('message-status-placeholder')).toBeNull()
  })

  it('does not start another translation after the current request settles', async () => {
    const firstRequest = createDeferred<string>()
    state.translateText
      .mockImplementationOnce(() => firstRequest.promise)
      .mockImplementation(() => new Promise<string>(() => {}))

    render(<TranslateWindow text="hello" />)

    await waitFor(() => expect(state.translateText).toHaveBeenCalledTimes(1))

    await act(async () => {
      firstRequest.resolve('你好')
      await firstRequest.promise
    })

    expect(state.translateText).toHaveBeenCalledTimes(1)
  })

  it('supersedes the active translation when the target language changes', async () => {
    const requests: Array<{ targetLanguage: string; signal?: AbortSignal }> = []
    state.translateText.mockImplementation((_text, targetLanguage, _onResponse, signal) => {
      requests.push({ targetLanguage, signal })
      return new Promise<string>(() => {})
    })

    const { rerender } = render(<TranslateWindow text="hello" />)
    await waitFor(() => expect(state.translateText).toHaveBeenCalledTimes(1))

    state.targetLanguage = 'zh-cn'
    rerender(<TranslateWindow text="hello" />)

    await waitFor(() => expect(state.translateText).toHaveBeenCalledTimes(2))
    expect(requests[0].signal?.aborted).toBe(true)
    expect(requests[1].targetLanguage).toBe('zh-cn')
  })

  it('cancels the active translation when the configured model becomes unavailable', async () => {
    let pendingFrame: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      pendingFrame = callback
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', () => {
      pendingFrame = undefined
    })
    let activeSignal: AbortSignal | undefined
    state.translateText.mockImplementation((_text, _targetLanguage, _onResponse, signal) => {
      activeSignal = signal
      return new Promise<string>(() => {})
    })

    const { rerender } = render(<TranslateWindow text="hello" />)
    await waitFor(() => expect(state.translateText).toHaveBeenCalledTimes(1))
    expect(activeSignal?.aborted).toBe(false)

    state.translateModel = undefined
    rerender(<TranslateWindow text="hello" />)

    await waitFor(() => expect(activeSignal?.aborted).toBe(true))
    expect(state.translateText).toHaveBeenCalledTimes(1)

    act(() => {
      const callback = pendingFrame
      pendingFrame = undefined
      callback?.(performance.now())
    })
    expect(pendingFrame).toBeUndefined()
  })
})
