import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { CHERRY_CODE_THEME } from '@cherrystudio/ui/code-highlight'

import FileEditor, { type CommittedLineComment } from '../FileEditor'

const editorMountState = vi.hoisted(() => ({ count: 0 }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    if (key === 'chat.message.font_size') return [14, vi.fn()]
    if (key === 'chat.code.show_line_numbers') return [true, vi.fn()]
    return [undefined, vi.fn()]
  }
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: CHERRY_CODE_THEME, isCodeThemeDark: false })
}))

vi.mock('@pierre/diffs/edit', () => ({
  Editor: class MockEditor {
    setOptions() {}
    edit() {
      editorMountState.count += 1
      return () => {}
    }
    cleanUp() {}
  }
}))

const SAMPLE_LINES = Array.from({ length: 16 }, (_, index) => `line ${index + 1}`).join('\n')

function getShadowRoot(container: HTMLElement): ShadowRoot {
  const root = container.querySelector('diffs-container')?.shadowRoot
  if (!root) throw new Error('Expected diffs-container shadowRoot to exist')
  return root
}

function getLineEl(root: ShadowRoot, line: number): HTMLElement {
  const el = root.querySelector<HTMLElement>(`[data-line="${line}"]`)
  if (!el) throw new Error(`Expected [data-line="${line}"] to exist`)
  return el
}

function getNumberEl(root: ShadowRoot, line: number): HTMLElement {
  const el = root.querySelector<HTMLElement>(`[data-column-number="${line}"]`)
  if (!el) throw new Error(`Expected [data-column-number="${line}"] to exist`)
  return el
}

function hoverLine(cell: HTMLElement) {
  fireEvent(cell, Object.assign(new MouseEvent('pointermove', { bubbles: true }), { pointerType: 'mouse' }))
}

function movePointerToLine(lineEl: HTMLElement, root: ShadowRoot, pointerId = 1) {
  const target = root as ShadowRoot & { elementFromPoint?: unknown }
  const origElementFromPoint = target.elementFromPoint
  Object.defineProperty(root, 'elementFromPoint', {
    configurable: true,
    value: () => lineEl
  })
  try {
    fireEvent(
      document,
      Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX: 20, clientY: 20 }), {
        pointerId,
        pointerType: 'mouse'
      })
    )
  } finally {
    if (origElementFromPoint === undefined) {
      Reflect.deleteProperty(root, 'elementFromPoint')
    } else {
      Object.defineProperty(root, 'elementFromPoint', { configurable: true, value: origElementFromPoint })
    }
  }
}

function releasePointerAtLine(lineEl: HTMLElement, root: ShadowRoot, pointerId = 1) {
  const target = root as ShadowRoot & { elementFromPoint?: unknown }
  const origElementFromPoint = target.elementFromPoint
  Object.defineProperty(root, 'elementFromPoint', {
    configurable: true,
    value: () => lineEl
  })
  try {
    fireEvent(
      document,
      Object.assign(new MouseEvent('pointerup', { bubbles: true, clientX: 20, clientY: 20 }), {
        pointerId,
        pointerType: 'mouse'
      })
    )
  } finally {
    if (origElementFromPoint === undefined) {
      Reflect.deleteProperty(root, 'elementFromPoint')
    } else {
      Object.defineProperty(root, 'elementFromPoint', { configurable: true, value: origElementFromPoint })
    }
  }
}

async function waitForEditorReady(container: HTMLElement): Promise<ShadowRoot> {
  return waitFor(() => {
    if (editorMountState.count < 1) throw new Error('Waiting for EditProvider editor mount')
    const root = getShadowRoot(container)
    if (root.querySelectorAll('[data-column-number]').length < 12) throw new Error('Waiting for rendered lines')
    return root
  })
}

function startDragOnLine(root: ShadowRoot, line: number, pointerId = 1) {
  const numberCell = getNumberEl(root, line)
  hoverLine(numberCell)
  const utilityButton = numberCell.querySelector<HTMLElement>('[data-utility-button]')
  if (!utilityButton) throw new Error(`Expected [data-utility-button] on line ${line}`)
  fireEvent(
    utilityButton,
    Object.assign(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }), {
      pointerId,
      pointerType: 'mouse'
    })
  )
}

function expectSelectedRange(root: ShadowRoot, start: number, end: number) {
  for (let line = start; line <= end; line += 1) {
    const expected = start === end ? 'single' : line === start ? 'first' : line === end ? 'last' : ''
    expect(getNumberEl(root, line).getAttribute('data-selected-line')).toBe(expected)
    expect(getLineEl(root, line).getAttribute('data-selected-line')).toBe(
      line === end && root.querySelector('[data-line-annotation]') ? '' : expected
    )
  }
}

// jsdom lacks constructable stylesheets and observers used by Pierre's shadow root and Virtualizer.
beforeAll(() => {
  vi.stubGlobal('Worker', undefined)
  vi.stubGlobal(
    'CSSStyleSheet',
    class extends CSSStyleSheet {
      replaceSync() {}
    }
  )
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

afterAll(() => {
  vi.unstubAllGlobals()
})

beforeEach(() => {
  editorMountState.count = 0
})

describe('FileEditor region comments', () => {
  it('highlights the full dragged line range during drag, keeps it while drafting, and guards active-line and annotation CSS', async () => {
    const onLineComment = vi.fn()
    const { container } = render(<FileEditor fileName="demo.md" value={SAMPLE_LINES} onLineComment={onLineComment} />)
    const root = await waitForEditorReady(container)

    const unsafeCSS = root.querySelector('style[data-unsafe-css]')?.textContent ?? ''
    expect(unsafeCSS).toContain('[data-editor-active-line]:not([data-selected-line]):not([data-comment-range])')
    expect(unsafeCSS).toContain(
      ':is([data-line-annotation],[data-gutter-buffer="annotation"])[data-selected-line]{--diffs-computed-selected-line-bg:transparent}'
    )

    startDragOnLine(root, 4)
    movePointerToLine(getLineEl(root, 8), root)

    await waitFor(() => {
      for (let line = 4; line <= 8; line += 1) {
        const expected = line === 4 ? 'first' : line === 8 ? 'last' : ''
        expect(getLineEl(root, line).getAttribute('data-selected-line')).toBe(expected)
        expect(getNumberEl(root, line).getAttribute('data-selected-line')).toBe(expected)
      }
    })
    expect(getLineEl(root, 3).hasAttribute('data-selected-line')).toBe(false)
    expect(getLineEl(root, 9).hasAttribute('data-selected-line')).toBe(false)

    releasePointerAtLine(getLineEl(root, 8), root)

    const rangeBadge = await waitFor(() => {
      const badge = container.querySelector('[data-file-comment-range]')
      if (!badge) throw new Error('Expected comment box range badge')
      return badge
    })
    expect(rangeBadge.textContent).toBe('L4–8')
    expectSelectedRange(root, 4, 8)
  })

  it('clears drag highlight on pointercancel', async () => {
    const { container } = render(<FileEditor fileName="demo.md" value={SAMPLE_LINES} onLineComment={vi.fn()} />)
    const root = await waitForEditorReady(container)

    startDragOnLine(root, 4)
    movePointerToLine(getLineEl(root, 8), root)
    await waitFor(() => expect(getLineEl(root, 8).hasAttribute('data-selected-line')).toBe(true))

    fireEvent(window, new Event('pointercancel'))

    await waitFor(() => expect(root.querySelectorAll('[data-selected-line]')).toHaveLength(0))
  })

  it('marks the full committed range, supports clicking the anchor to re-highlight and dismissing it, removes cleanly, and frees the + handle', async () => {
    const onLineComment = vi.fn()
    const onRemoveCommittedComment = vi.fn()
    const { container, rerender } = render(
      <FileEditor
        fileName="demo.md"
        value={SAMPLE_LINES}
        onLineComment={onLineComment}
        onRemoveCommittedComment={onRemoveCommittedComment}
      />
    )
    const root = await waitForEditorReady(container)

    // Drag lines 4–8 and submit.
    startDragOnLine(root, 4)
    movePointerToLine(getLineEl(root, 8), root)
    releasePointerAtLine(getLineEl(root, 8), root)
    const input = await screen.findByRole('textbox', { name: 'agent.preview_pane.comment.placeholder' })
    fireEvent.change(input, { target: { value: 'Clarify this section' } })
    fireEvent.click(screen.getByRole('button', { name: 'agent.preview_pane.comment.submit' }))

    expect(onLineComment).toHaveBeenCalledWith({
      startLine: 4,
      endLine: 8,
      lines: 'line 4\nline 5\nline 6\nline 7\nline 8',
      comment: 'Clarify this section'
    })

    // After submit, "+" follows hover to line 12 instead of staying locked on line 8.
    hoverLine(getNumberEl(root, 12))
    await waitFor(() => expect(getNumberEl(root, 12).querySelector('[data-utility-button]')).not.toBeNull())

    const committed: CommittedLineComment[] = [{ id: 'c1', startLine: 4, endLine: 8, comment: 'Clarify this section' }]
    rerender(
      <FileEditor
        fileName="demo.md"
        value={SAMPLE_LINES}
        onLineComment={onLineComment}
        committedComments={committed}
        onRemoveCommittedComment={onRemoveCommittedComment}
      />
    )

    await waitFor(() => {
      for (let line = 4; line <= 8; line += 1) {
        const expected = line === 4 ? 'first' : line === 8 ? 'last' : ''
        expect(getLineEl(root, line).getAttribute('data-comment-range')).toBe(expected)
        expect(getNumberEl(root, line).getAttribute('data-comment-range')).toBe(expected)
      }
    })
    expect(getLineEl(root, 3).hasAttribute('data-comment-range')).toBe(false)
    expect(getLineEl(root, 9).hasAttribute('data-comment-range')).toBe(false)

    // Clicking the committed anchor highlights lines 4–8.
    const anchor = await waitFor(() => {
      const node = container.querySelector('[data-committed-comment-anchor="c1"]')
      if (!node) throw new Error('Expected committed anchor c1')
      return node
    })
    const locateButton = anchor.querySelectorAll('button')[0]
    expect(locateButton.textContent).toContain('L4–8')
    expect(locateButton.textContent).toContain('Clarify this section')
    fireEvent.click(locateButton)

    await waitFor(() => {
      for (let line = 4; line <= 8; line += 1) {
        expect(getNumberEl(root, line).hasAttribute('data-selected-line')).toBe(true)
        expect(getLineEl(root, line).hasAttribute('data-selected-line')).toBe(true)
      }
    })

    // Clicking elsewhere in the editor dismisses the transient selection so "+" moves freely again.
    fireEvent.pointerDown(getLineEl(root, 12))
    await waitFor(() => expect(root.querySelectorAll('[data-selected-line]')).toHaveLength(0))
    hoverLine(getNumberEl(root, 12))
    await waitFor(() => expect(getNumberEl(root, 12).querySelector('[data-utility-button]')).not.toBeNull())

    // Clicking remove fires the removal callback with the comment id.
    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))
    expect(onRemoveCommittedComment).toHaveBeenCalledExactlyOnceWith('c1')
  })

  it('keeps location range highlighting working', async () => {
    const { container } = render(
      <FileEditor fileName="demo.md" value={SAMPLE_LINES} location={{ line: 4, endLine: 8 }} />
    )
    const root = await waitForEditorReady(container)
    await waitFor(() => {
      for (let line = 4; line <= 8; line += 1) {
        const expected = line === 4 ? 'first' : line === 8 ? 'last' : ''
        expect(getLineEl(root, line).getAttribute('data-selected-line')).toBe(expected)
        expect(getNumberEl(root, line).getAttribute('data-selected-line')).toBe(expected)
      }
    })
  })

  it('switches selection immediately from a focused committed anchor to a new location', async () => {
    const committed: CommittedLineComment[] = [{ id: 'c2', startLine: 12, endLine: 14, comment: 'Check later section' }]
    const { container, rerender } = render(
      <FileEditor fileName="demo.md" value={SAMPLE_LINES} onLineComment={vi.fn()} committedComments={committed} />
    )
    const root = await waitForEditorReady(container)

    const anchor = await waitFor(() => {
      const node = container.querySelector('[data-committed-comment-anchor="c2"]')
      if (!node) throw new Error('Expected committed anchor c2')
      return node
    })
    fireEvent.click(anchor.querySelectorAll('button')[0])

    await waitFor(() => {
      for (let line = 12; line <= 14; line += 1) {
        expect(getNumberEl(root, line).hasAttribute('data-selected-line')).toBe(true)
        expect(getLineEl(root, line).hasAttribute('data-selected-line')).toBe(true)
      }
    })

    rerender(
      <FileEditor
        fileName="demo.md"
        value={SAMPLE_LINES}
        onLineComment={vi.fn()}
        committedComments={committed}
        location={{ line: 4, endLine: 8 }}
      />
    )

    await waitFor(() => {
      for (let line = 4; line <= 8; line += 1) {
        const expected = line === 4 ? 'first' : line === 8 ? 'last' : ''
        expect(getLineEl(root, line).getAttribute('data-selected-line')).toBe(expected)
        expect(getNumberEl(root, line).getAttribute('data-selected-line')).toBe(expected)
      }
      for (let line = 12; line <= 14; line += 1) {
        expect(getLineEl(root, line).hasAttribute('data-selected-line')).toBe(false)
        expect(getNumberEl(root, line).hasAttribute('data-selected-line')).toBe(false)
      }
    })
  })

  it('highlights focused committed anchors without onLineComment or location and clears state on fileName change', async () => {
    const committed: CommittedLineComment[] = [{ id: 'c3', startLine: 12, endLine: 14, comment: 'Read-only note' }]
    const { container, rerender } = render(
      <FileEditor fileName="demo.md" value={SAMPLE_LINES} committedComments={committed} />
    )
    const root = await waitForEditorReady(container)

    const anchor = await waitFor(() => {
      const node = container.querySelector('[data-committed-comment-anchor="c3"]')
      if (!node) throw new Error('Expected committed anchor c3')
      return node
    })
    fireEvent.click(anchor.querySelectorAll('button')[0])

    await waitFor(() => {
      for (let line = 12; line <= 14; line += 1) {
        expect(getNumberEl(root, line).hasAttribute('data-selected-line')).toBe(true)
        expect(getLineEl(root, line).hasAttribute('data-selected-line')).toBe(true)
      }
    })

    rerender(<FileEditor fileName="other.md" value={SAMPLE_LINES} committedComments={[]} />)

    await waitFor(() => {
      expect(root.querySelectorAll('[data-selected-line]')).toHaveLength(0)
      expect(root.querySelectorAll('[data-comment-range]')).toHaveLength(0)
    })
  })
})
