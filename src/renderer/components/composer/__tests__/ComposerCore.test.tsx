import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChatSidePaddingProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'

import { ComposerContextProvider, type ComposerOverride } from '../ComposerContext'
import ComposerCore from '../ComposerCore'
import { ComposerTools } from '../ComposerSurfaceFrame'
import { DecisionDock } from '../variants/shared/DecisionDock'

function StatefulComposer({ onMount, onUnmount }: { onMount: () => void; onUnmount: () => void }) {
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<string[]>([])
  const [undoDepth, setUndoDepth] = useState(0)

  useEffect(() => {
    onMount()
    return onUnmount
  }, [onMount, onUnmount])

  return (
    <div>
      <textarea aria-label="composer input" value={text} onChange={(event) => setText(event.target.value)} />
      <button type="button" onClick={() => setAttachments((current) => [...current, 'notes.txt'])}>
        add attachment
      </button>
      <button type="button" onClick={() => setUndoDepth((current) => current + 1)}>
        edit document
      </button>
      <div data-testid="attachments">{attachments.join(',')}</div>
      <div data-testid="undo-depth">{undoDepth}</div>
    </div>
  )
}

const permissionOverride: ComposerOverride = {
  id: 'tool-permission:approval-1',
  priority: 90,
  render: () => <button type="button">permission override</button>
}

const askUserQuestionOverride: ComposerOverride = {
  id: 'ask-user-question:approval-2',
  priority: 100,
  render: () => <button type="button">ask user question override</button>
}

function renderComposer(overrides: readonly ComposerOverride[], onMount: () => void, onUnmount: () => void) {
  return (
    <ComposerContextProvider value={{ overrides }}>
      <ComposerCore fallback={<StatefulComposer onMount={onMount} onUnmount={onUnmount} />} />
    </ComposerContextProvider>
  )
}

describe('ComposerCore', () => {
  it.each([true, false])('only shows inert tools for a decision with text input (input: %s)', (withInput) => {
    const decision: ComposerOverride = {
      id: 'permission',
      render: () => (
        <DecisionDock
          title="Permission"
          input={withInput ? { 'aria-label': 'Feedback' } : undefined}
          actions={<button type="button">Deny</button>}>
          Run command?
        </DecisionDock>
      )
    }
    function composer(overrides: ComposerOverride[]) {
      const left = <button type="button">Attach</button>
      const accessory = <button type="button">Model</button>
      return (
        <ComposerContextProvider value={{ overrides }}>
          <ComposerCore
            fallback={
              <ComposerTools left={left} accessory={accessory}>
                {left}
                {accessory}
                <button type="button">Send</button>
              </ComposerTools>
            }
          />
        </ComposerContextProvider>
      )
    }
    const view = render(composer([decision]))
    if (withInput) {
      for (const label of ['Attach', 'Model']) {
        const tool = screen.getByText(label)
        expect(tool.closest('[inert]')).toHaveAttribute('aria-disabled', 'true')
        expect(tool.closest('[aria-hidden=true]')).toBeNull()
      }
      expect(screen.queryByText('Send')).toBeNull()
    } else {
      for (const label of ['Attach', 'Model', 'Send']) {
        expect(screen.getByText(label).closest('[aria-hidden=true]')).not.toBeNull()
      }
      fireEvent.click(screen.getByRole('button', { expanded: true }))
      expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible()
    }
    expect(screen.getByText('Deny').closest('[inert]')).toBeNull()
    view.rerender(composer([]))
    for (const label of ['Attach', 'Model', 'Send']) expect(screen.getByText(label).closest('[inert]')).toBeNull()
  })

  it('keeps the primary composer instance and editor state mounted across approval overrides', () => {
    const onMount = vi.fn()
    const onUnmount = vi.fn()
    const view = render(renderComposer([], onMount, onUnmount))
    const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'composer input' })

    fireEvent.change(input, { target: { value: 'draft with attachment' } })
    fireEvent.click(screen.getByRole('button', { name: 'add attachment' }))
    fireEvent.click(screen.getByRole('button', { name: 'edit document' }))
    input.focus()
    input.setSelectionRange(6, 10)

    view.rerender(renderComposer([permissionOverride, askUserQuestionOverride], onMount, onUnmount))

    const primaryLayer = view.container.querySelector('[data-composer-primary-layer]')
    expect(screen.getByRole('button', { name: 'ask user question override' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'permission override' })).not.toBeInTheDocument()
    expect(primaryLayer).toHaveAttribute('inert')
    expect(primaryLayer).toHaveAttribute('aria-hidden', 'true')

    expect(view.container.querySelector('textarea')).toBe(input)
    expect(input).toHaveValue('draft with attachment')
    expect(screen.getByTestId('attachments')).toHaveTextContent('notes.txt')
    expect(screen.getByTestId('undo-depth')).toHaveTextContent('1')
    expect(document.activeElement).toBe(document.body)

    view.rerender(renderComposer([permissionOverride], onMount, onUnmount))

    expect(screen.getByRole('button', { name: 'permission override' })).toBeInTheDocument()
    expect(view.container.querySelector('textarea')).toBe(input)

    view.rerender(renderComposer([], onMount, onUnmount))

    expect(view.container.querySelector('textarea')).toBe(input)
    expect(input).toHaveValue('draft with attachment')
    expect(input.selectionStart).toBe(6)
    expect(input.selectionEnd).toBe(10)
    expect(document.activeElement).toBe(input)
    expect(primaryLayer).not.toHaveAttribute('inert')
    expect(primaryLayer).not.toHaveAttribute('aria-hidden')
  })

  it('keeps composer-width overrides inside the narrow conversation column', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.narrow_mode', true)
    const override: ComposerOverride = {
      id: 'tool-permission:approval-3',
      priority: 90,
      composerWidth: true,
      render: () => <button type="button">width-bound card</button>
    }

    render(
      <ChatSidePaddingProvider sidePaddingPx={12}>
        {renderComposer(
          [override],
          () => {},
          () => {}
        )}
      </ChatSidePaddingProvider>
    )

    const column = screen.getByRole('button', { name: 'width-bound card' }).closest('.narrow-mode')
    expect(column).not.toBeNull()
    expect(column).toHaveClass('max-w-[calc(var(--chat-narrow-width,800px)+3rem)]')
    expect(column).toHaveStyle({ paddingLeft: '12px', paddingRight: '12px' })
  })

  it('lets a composer-width override span the stage when wide mode is preferred', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.narrow_mode', false)
    const override: ComposerOverride = {
      id: 'tool-permission:approval-4',
      priority: 90,
      composerWidth: true,
      render: () => <button type="button">wide card</button>
    }

    render(
      renderComposer(
        [override],
        () => {},
        () => {}
      )
    )

    const column = screen.getByRole('button', { name: 'wide card' }).closest('.narrow-mode')
    expect(column).toHaveClass('max-w-full')
    expect(column).not.toHaveClass('max-w-[calc(var(--chat-narrow-width,800px)+3rem)]')
  })

  it('leaves overrides unmarked for composer width unconstrained', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.narrow_mode', true)
    const override: ComposerOverride = {
      id: 'plain-override',
      render: () => <button type="button">plain override</button>
    }

    render(
      renderComposer(
        [override],
        () => {},
        () => {}
      )
    )

    expect(screen.getByRole('button', { name: 'plain override' }).closest('.narrow-mode')).toBeNull()
  })

  afterEach(() => {
    MockUsePreferenceUtils.resetMocks()
  })
})
