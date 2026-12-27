import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import WindowFooter from '../WindowFooter'

const ipcRequest = vi.hoisted(() => vi.fn())

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: (_key: string, callback: () => void) => callback() })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('WindowFooter', () => {
  beforeEach(() => {
    ipcRequest.mockClear()
  })

  it('closes the action window', () => {
    render(<WindowFooter content="result" onRegenerate={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'selection.action.window.esc_close' }))
    expect(ipcRequest).toHaveBeenCalledWith('window.close')
  })

  it('only regenerates with R once the result is ready', () => {
    const onRegenerate = vi.fn()
    const onPause = vi.fn()
    const view = render(<WindowFooter loading onPause={onPause} onRegenerate={onRegenerate} />)
    const key = { key: 'r', code: 'KeyR' }
    fireEvent.keyDown(document, key)
    fireEvent.keyUp(document, key)
    expect(onPause).not.toHaveBeenCalled()
    expect(onRegenerate).not.toHaveBeenCalled()
    const result = (busy: boolean) => (
      <div data-stream-result="">
        <div data-stream-text="" aria-busy={busy} />
        <WindowFooter onRegenerate={onRegenerate} />
      </div>
    )
    view.rerender(result(true))
    fireEvent.keyDown(document, key)
    fireEvent.keyUp(document, key)
    expect(onRegenerate).not.toHaveBeenCalled()
    view.rerender(result(false))
    fireEvent.keyDown(document, key)
    fireEvent.keyUp(document, key)
    expect(onRegenerate).toHaveBeenCalledOnce()
  })

  it('pauses generation without closing the action window', () => {
    const onPause = vi.fn()
    render(<WindowFooter content="result" loading onPause={onPause} onRegenerate={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'selection.action.window.c_copy' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'selection.action.window.r_regenerate' })).toBeDisabled()

    const stopButton = screen.getByRole('button', { name: 'selection.action.window.esc_stop' })

    fireEvent.click(stopButton)
    expect(onPause).toHaveBeenCalledOnce()
    expect(ipcRequest).not.toHaveBeenCalledWith('window.close')
  })
})
