import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useTimer } from '@renderer/hooks/useTimer'

import { ComposerContextProvider, type ComposerOverride } from '../ComposerContext'
import ComposerCore from '../ComposerCore'
import { useComposerEditorFrameSizing } from '../useComposerEditorFrameSizing'

let stageHeight = 700
let chromeHeight = 100

function EditorFrame() {
  const [expanded, setExpanded] = useState(false)
  const { setTimeoutTimer } = useTimer()
  const sizing = useComposerEditorFrameSizing({
    fontSize: 14,
    isExpanded: expanded,
    onExpandedChange: setExpanded,
    focusEditor: () => undefined,
    setTimeoutTimer
  })
  return (
    <div data-composer-inputbar="">
      <div
        ref={sizing.frameRef}
        data-composer-editor-frame=""
        style={sizing.frameStyle}
        onTransitionEnd={sizing.handleTransitionEnd}>
        <div style={sizing.editorContentStyle}>
          <div className="composer-tiptap" />
        </div>
      </div>
      <button type="button" onClick={() => sizing.toggleExpanded(true)}>
        Expand
      </button>
      <button type="button" onClick={() => sizing.toggleExpanded(false)}>
        Collapse
      </button>
      <button type="button" onClick={sizing.restoreDefaultHeight}>
        Restore
      </button>
      <button type="button" onClick={sizing.fitContentHeight}>
        Fit pasted content
      </button>
      <button
        type="button"
        role="separator"
        aria-label="Resize input"
        aria-orientation="horizontal"
        aria-valuemin={sizing.minHeight}
        aria-valuemax={sizing.maxHeight}
        aria-valuenow={sizing.resizeHandleValue}
        onKeyDown={sizing.handleResizeKeyDown}
      />
      <output aria-label="Sizing mode">{sizing.hasCustomHeight ? 'fixed' : 'auto'}</output>
    </div>
  )
}

function Harness({
  overrides = [],
  inConversation = true
}: {
  overrides?: readonly ComposerOverride[]
  inConversation?: boolean
}) {
  return (
    <div data-composer-stage="">
      <div data-composer-dock-surface="">
        {inConversation ? (
          <ComposerContextProvider value={{ overrides }}>
            <ComposerCore fallback={<EditorFrame />} />
          </ComposerContextProvider>
        ) : (
          <EditorFrame />
        )}
      </div>
    </div>
  )
}

beforeEach(() => {
  stageHeight = 700
  chromeHeight = 100
  // jsdom has no layout; stub only the browser's measured boxes, including composer controls.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-composer-stage') ? stageHeight : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute('data-composer-editor-frame')) return Number.parseFloat(this.style.height) || 80
    if (this.hasAttribute('data-composer-dock-surface')) {
      if (this.querySelector('[data-composer-active-override]')) return 200
      return this.querySelector<HTMLElement>('[data-composer-editor-frame]')!.offsetHeight + chromeHeight
    }
    return 80
  })
})

afterEach(() => vi.restoreAllMocks())

describe('composer available height', () => {
  it('caps automatic height at half the conversation stage with room for controls and a minimum editor', () => {
    const { container } = render(<Harness />)
    const frame = container.querySelector<HTMLElement>('[data-composer-editor-frame]')!
    const handle = screen.getByRole('separator', { name: 'Resize input' })
    expect(frame).toHaveStyle({ maxHeight: '250px' })
    expect(handle).toHaveAttribute('aria-valuemax', '600')

    stageHeight = 400
    fireEvent(window, new Event('resize'))
    expect(frame).toHaveStyle({ maxHeight: '100px' })
    expect(handle).toHaveAttribute('aria-valuemax', '300')

    chromeHeight = 180
    fireEvent(window, new Event('resize'))
    expect(frame).toHaveStyle({ minHeight: '46px', maxHeight: '46px' })
    expect(handle).toHaveAttribute('aria-valuemax', '220')
  })

  it('allows automatic height to reach the available height outside a conversation slot', () => {
    const { container } = render(<Harness inConversation={false} />)
    const frame = container.querySelector<HTMLElement>('[data-composer-editor-frame]')!
    expect(frame).toHaveStyle({ maxHeight: '600px' })
  })

  it.each(['Collapse', 'Restore'])('animates long content to the automatic cap on %s', async (action) => {
    const { container } = render(<Harness />)
    const frame = container.querySelector<HTMLElement>('[data-composer-editor-frame]')!
    const editor = frame.querySelector<HTMLElement>('.composer-tiptap')!
    vi.spyOn(editor, 'scrollHeight', 'get').mockReturnValue(500)

    if (action === 'Collapse') {
      fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
      await waitFor(() => expect(frame).toHaveStyle({ height: '600px', maxHeight: '600px' }))
      fireEvent.transitionEnd(frame, { propertyName: 'height' })
    } else {
      fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize input' }), { key: 'End' })
    }

    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(frame).toHaveStyle({ height: '600px', maxHeight: '600px' })
    await waitFor(() => expect(frame).toHaveStyle({ height: '250px', maxHeight: '600px' }))
    fireEvent.transitionEnd(frame, { propertyName: 'height' })
    expect(frame.style.height).toBe('')
    expect(frame).toHaveStyle({ maxHeight: '250px' })
  })

  it('freezes the mounted editor during approval overrides and remeasures on return', async () => {
    const view = render(<Harness />)
    const handle = screen.getByRole('separator', { name: 'Resize input' })
    const frame = view.container.querySelector<HTMLElement>('[data-composer-editor-frame]')!
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    await waitFor(() => expect(frame).toHaveStyle({ height: '600px' }))

    const override = { id: 'permission', render: () => <button type="button">Approve</button> }
    view.rerender(<Harness overrides={[override]} />)
    stageHeight = 500
    for (let i = 0; i < 3; i++) fireEvent(window, new Event('resize'))

    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    expect(frame).toHaveStyle({ height: '600px' })
    expect(handle).toHaveAttribute('aria-valuemax', '600')

    view.rerender(<Harness />)
    await waitFor(() => expect(frame).toHaveStyle({ height: '400px' }))
    expect(handle).toHaveAttribute('aria-valuemax', '400')
    expect(view.container.querySelector('[data-composer-editor-frame]')).toBe(frame)
  })

  it('reserves controls below the tab bar and clamps manual sizing when the window shrinks', () => {
    render(<Harness />)
    const handle = screen.getByRole('separator', { name: 'Resize input' })
    expect(handle).toHaveAttribute('aria-valuemax', '600')

    fireEvent.keyDown(handle, { key: 'End' })
    expect(handle).toHaveAttribute('aria-valuenow', '600')

    stageHeight = 400
    fireEvent(window, new Event('resize'))
    expect(handle).toHaveAttribute('aria-valuemax', '300')
    expect(handle).toHaveAttribute('aria-valuenow', '300')

    chromeHeight = 180
    fireEvent(window, new Event('resize'))
    expect(handle).toHaveAttribute('aria-valuemax', '220')
    expect(handle).toHaveAttribute('aria-valuenow', '220')
  })

  it('preserves manual height when fitting pasted content', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const handle = screen.getByRole('separator', { name: 'Resize input' })
    handle.focus()
    await user.keyboard('{ArrowUp}')
    expect(handle).toHaveAttribute('aria-valuenow', '96')

    await user.click(screen.getByRole('button', { name: 'Fit pasted content' }))
    expect(screen.getByLabelText('Sizing mode')).toHaveTextContent('fixed')
    expect(handle).toHaveAttribute('aria-valuenow', '96')
  })

  it('preserves each successive manual adjustment when fitting pasted content', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const handle = screen.getByRole('separator', { name: 'Resize input' })

    for (const height of [96, 112]) {
      handle.focus()
      await user.keyboard('{ArrowUp}')
      expect(handle).toHaveAttribute('aria-valuenow', String(height))

      await user.click(screen.getByRole('button', { name: 'Fit pasted content' }))
      expect(screen.getByLabelText('Sizing mode')).toHaveTextContent('fixed')
      expect(handle).toHaveAttribute('aria-valuenow', String(height))
    }
  })

  it('preserves the manual maximum height when fitting pasted content', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const handle = screen.getByRole('separator', { name: 'Resize input' })
    handle.focus()
    await user.keyboard('{End}')
    expect(handle).toHaveAttribute('aria-valuenow', '600')

    await user.click(screen.getByRole('button', { name: 'Fit pasted content' }))
    expect(screen.getByLabelText('Sizing mode')).toHaveTextContent('fixed')
    expect(handle).toHaveAttribute('aria-valuenow', '600')
  })

  it('restores automatic content height on paste from expanded sizing', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Expand' }))
    expect(screen.getByLabelText('Sizing mode')).toHaveTextContent('fixed')

    await user.click(screen.getByRole('button', { name: 'Fit pasted content' }))
    expect(screen.getByLabelText('Sizing mode')).toHaveTextContent('auto')
    expect(screen.getByRole('separator', { name: 'Resize input' })).toHaveAttribute('aria-valuemax', '600')
  })

  it('restores automatic height on paste after expanding a manually sized editor', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const handle = screen.getByRole('separator', { name: 'Resize input' })
    handle.focus()
    await user.keyboard('{ArrowUp}')
    expect(handle).toHaveAttribute('aria-valuenow', '96')
    await user.click(screen.getByRole('button', { name: 'Expand' }))
    expect(handle).toHaveAttribute('aria-valuenow', '600')

    await user.click(screen.getByRole('button', { name: 'Fit pasted content' }))
    expect(screen.getByLabelText('Sizing mode')).toHaveTextContent('auto')
    expect(screen.getByRole('separator', { name: 'Resize input' })).toHaveAttribute('aria-valuemax', '600')
  })
})
