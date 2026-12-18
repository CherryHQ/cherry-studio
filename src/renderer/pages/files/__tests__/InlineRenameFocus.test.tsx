// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { InlineRename } from '../InlineRename'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('InlineRename focus return (fix/26145)', () => {
  it('returns focus to the file row on Escape without touching its tabindex', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(
      <div data-file-entry-id="file-1" data-ui="files.row" tabIndex={-1}>
        <InlineRename value="report.md" onConfirm={onConfirm} onCancel={onCancel} />
      </div>
    )

    const input = screen.getByRole('textbox')
    input.focus()
    expect(input).toHaveFocus()

    fireEvent.keyDown(input, { key: 'Escape' })

    expect(onCancel).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()

    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))

    const row = document.querySelector('[data-file-entry-id="file-1"]') as HTMLElement
    expect(row).toHaveFocus()
    // Chromium blurs a focused element whose tabindex is removed; the
    // production rows keep tabIndex={-1}, so the restore must not remove it.
    expect(row).toHaveAttribute('tabindex', '-1')
    expect(document.activeElement).not.toBe(document.body)
  })

  it('returns focus to the file row on Enter commit', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(
      <div data-file-entry-id="file-1" data-ui="files.row" tabIndex={-1}>
        <InlineRename value="report.md" onConfirm={onConfirm} onCancel={onCancel} />
      </div>
    )

    const input = screen.getByRole<HTMLInputElement>('textbox')
    input.focus()
    fireEvent.change(input, { target: { value: 'summary.md' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('summary.md')
    expect(onCancel).not.toHaveBeenCalled()

    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))

    const row = document.querySelector('[data-file-entry-id="file-1"]') as HTMLElement
    expect(row).toHaveFocus()
    expect(row).toHaveAttribute('tabindex', '-1')
    expect(document.activeElement).not.toBe(document.body)
  })
})
