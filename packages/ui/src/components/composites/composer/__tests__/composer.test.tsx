// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Composer, ComposerFooter, ComposerHeader, ComposerInput, ComposerSubmit, ComposerTools } from '../index'

afterEach(cleanup)

describe('Composer', () => {
  it('submits via Cmd/Ctrl+Enter and ComposerSubmit when canSubmit is true', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()

    render(
      <Composer canSubmit onSubmit={onSubmit}>
        <ComposerInput aria-label="Comment" defaultValue="Looks good" />
        <ComposerFooter>
          <ComposerSubmit aria-label="Send comment" />
        </ComposerFooter>
      </Composer>
    )

    const input = screen.getByRole('textbox', { name: 'Comment' })
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    await user.click(screen.getByRole('button', { name: 'Send comment' }))

    expect(onSubmit).toHaveBeenCalledTimes(3)
  })

  it('blocks submit when canSubmit is false, disabled is true, or IME is composing', () => {
    const onSubmit = vi.fn()
    const { rerender } = render(
      <Composer canSubmit={false} onSubmit={onSubmit}>
        <ComposerInput aria-label="Comment" />
        <ComposerFooter>
          <ComposerSubmit>Post</ComposerSubmit>
        </ComposerFooter>
      </Composer>
    )

    const input = screen.getByRole('textbox', { name: 'Comment' })
    const button = screen.getByRole('button', { name: 'Post' })
    expect(button).toBeDisabled()
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(onSubmit).not.toHaveBeenCalled()

    rerender(
      <Composer canSubmit disabled onSubmit={onSubmit}>
        <ComposerInput aria-label="Comment" />
        <ComposerFooter>
          <ComposerSubmit>Post</ComposerSubmit>
        </ComposerFooter>
      </Composer>
    )
    expect(input).toBeDisabled()
    expect(button).toBeDisabled()
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(onSubmit).not.toHaveBeenCalled()

    rerender(
      <Composer canSubmit onSubmit={onSubmit}>
        <ComposerInput aria-label="Comment" />
        <ComposerFooter>
          <ComposerSubmit>Post</ComposerSubmit>
        </ComposerFooter>
      </Composer>
    )
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true, isComposing: true })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('focuses the inner textarea when clicking non-interactive space in the shell', async () => {
    const user = userEvent.setup()
    const onTool = vi.fn()

    render(
      <Composer size="sm">
        <ComposerHeader>Replying to #42</ComposerHeader>
        <ComposerInput aria-label="Reply" />
        <ComposerFooter>
          <ComposerTools>
            <button type="button" onClick={onTool}>
              Attach
            </button>
          </ComposerTools>
          <ComposerSubmit aria-label="Send" />
        </ComposerFooter>
      </Composer>
    )

    await user.click(screen.getByText('Replying to #42'))
    expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Attach' }))
    expect(onTool).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox', { name: 'Reply' })).not.toHaveFocus()
  })

  it('applies branded composer surface and viewport-independent compact typography', () => {
    render(
      <Composer size="sm" layout="inline" data-testid="composer">
        <ComposerInput aria-label="Issue comment" />
        <ComposerSubmit aria-label="Send" />
      </Composer>
    )

    const shell = screen.getByTestId('composer')
    const input = screen.getByRole('textbox', { name: 'Issue comment' })

    expect(shell).toHaveClass('bg-composer-surface', 'rounded-xl')
    expect(input).toHaveClass('text-xs', 'resize-none', 'border-0', 'bg-transparent')
    expect(input).not.toHaveClass('text-lg', 'md:text-sm')
  })
})
