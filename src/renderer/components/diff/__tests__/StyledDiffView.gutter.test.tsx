import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { StyledDiffView } from '../StyledDiffView'

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: 'github-light', isCodeThemeDark: false })
}))

vi.mock('@renderer/components/FileCommentBox', () => ({
  default: ({ onSubmit }: { onSubmit: (comment: string) => void }) => (
    <button type="button" onClick={() => onSubmit('review')}>
      Submit
    </button>
  )
}))

// jsdom lacks constructable stylesheets used by Pierre's shadow root.
beforeAll(() => {
  vi.stubGlobal('Worker', undefined)
  vi.stubGlobal(
    'CSSStyleSheet',
    class extends CSSStyleSheet {
      replaceSync() {}
    }
  )
})
afterAll(() => {
  vi.unstubAllGlobals()
})

describe('StyledDiffView gutter', () => {
  it.each([
    [{ newStartLine: 120 }, ['', '120']],
    [{ oldStartLine: 120 }, ['120', '']],
    [{ oldStartLine: 120, newStartLine: 120 }, ['120', '120']]
  ] as const)('shows only known file numbers for %j', async (starts, expected) => {
    const source = {
      kind: 'hunks' as const,
      filePath: 'test.txt',
      hunks: [{ oldString: 'old\n', newString: 'new\n', ...starts }]
    }
    const { container, rerender } = render(<StyledDiffView source={source} diffStyle="split" />)
    const root = container.querySelector('diffs-container')!.shadowRoot!
    const numbers = () => Array.from(root.querySelectorAll('[data-column-number]'), (cell) => cell.textContent)
    await waitFor(() => expect(numbers()).toHaveLength(2))
    expect(numbers()).toEqual(expected)
    rerender(<StyledDiffView source={source} diffStyle="unified" />)
    expect(numbers()).toEqual(expected)
    rerender(<StyledDiffView source={source} diffStyle="split" />)
    expect(numbers()).toEqual(expected)
  })

  it.each([
    [{ newStartLine: 120 }, '120'],
    [{ oldStartLine: 120 }, '']
  ] as const)('uses the new side for unified context lines with %j', async (starts, expected) => {
    const { container } = render(
      <StyledDiffView
        source={{
          kind: 'hunks',
          filePath: 'test.txt',
          hunks: [{ oldString: 'context\nold\n', newString: 'context\nnew\n', ...starts }]
        }}
        diffStyle="unified"
      />
    )
    const root = container.querySelector('diffs-container')!.shadowRoot!
    await waitFor(() =>
      expect(root.querySelector('[data-column-number][data-line-type="context"]')?.textContent).toBe(expected)
    )
  })

  it.each(['deletions', 'additions'] as const)(
    'keeps %s comments anchored to the excerpt when only the other side is known',
    async (unknown) => {
      const starts = unknown === 'deletions' ? { newStartLine: 120 } : { oldStartLine: 120 }
      const onLineComment = vi.fn()
      const { container } = render(
        <StyledDiffView
          source={{
            kind: 'hunks',
            filePath: 'test.txt',
            hunks: [{ oldString: 'old\n', newString: 'new\n', ...starts }]
          }}
          diffStyle="split"
          onLineComment={onLineComment}
        />
      )
      const root = container.querySelector('diffs-container')!.shadowRoot!
      await waitFor(() => expect(root.querySelectorAll('[data-column-number]')).toHaveLength(2))
      for (const side of ['deletions', 'additions']) {
        const cell = root.querySelector(`[data-${side}] [data-column-number]`)!
        fireEvent(cell, Object.assign(new MouseEvent('pointermove', { bubbles: true }), { pointerType: 'mouse' }))
        fireEvent.pointerDown(cell.querySelector('[data-utility-button]')!)
        fireEvent.pointerUp(document)
        expect(root.querySelector(`[data-${unknown}] [data-column-number]`)?.textContent).toBe('')
        fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
        expect(onLineComment).toHaveBeenLastCalledWith({
          side,
          comment: 'review',
          lines: side === 'deletions' ? 'old' : 'new',
          ...(side === unknown
            ? { coordinateSpace: 'excerpt' }
            : { coordinateSpace: 'file', startLine: 120, endLine: 120 })
        })
      }
    }
  )

  it('keeps line 1 for a new file', async () => {
    const { container } = render(
      <StyledDiffView
        source={{
          kind: 'hunks',
          filePath: 'test.txt',
          hunks: [{ oldString: '', newString: 'new\n', newStartLine: 1 }]
        }}
        diffStyle="split"
      />
    )
    const root = container.querySelector('diffs-container')!.shadowRoot!
    await waitFor(() => expect(root.querySelector('[data-additions] [data-column-number]')?.textContent).toBe('1'))
    expect(root.querySelector('style[data-unsafe-css]')?.textContent).toContain(
      '[data-code][data-deletions] [data-gutter-buffer]::before{min-width:0}'
    )
  })
})
