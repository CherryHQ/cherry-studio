// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import type { ExtraProps } from 'streamdown'
import { describe, expect, it, vi } from 'vitest'

import { StreamingMarkdown } from '../streaming-markdown'

describe('Engine StreamingMarkdown', () => {
  it('reuses completed top-level blocks when the tail grows', () => {
    const rendered: string[] = []
    function CountingParagraph({ children }: JSX.IntrinsicElements['p'] & ExtraProps) {
      rendered.push(String(children))
      return <p>{children}</p>
    }
    const first = 'First paragraph\n\nSecond paragraph\n\n'
    const view = render(
      <StreamingMarkdown id="engine-stable" components={{ p: CountingParagraph }} incrementalEngine>
        {first}
      </StreamingMarkdown>
    )
    expect(rendered).toEqual(['First paragraph', 'Second paragraph'])
    rendered.length = 0
    view.rerender(
      <StreamingMarkdown id="engine-stable" components={{ p: CountingParagraph }} incrementalEngine>
        {`${first}Third paragraph`}
      </StreamingMarkdown>
    )
    expect(rendered).toEqual(['Third paragraph'])
  })

  it('repairs incomplete inline syntax while streaming and matches the final static parse', () => {
    const view = render(
      <StreamingMarkdown id="engine-repair" incrementalEngine>
        {'A word **bold'}
      </StreamingMarkdown>
    )
    expect(view.container.querySelector('strong, [data-streamdown="strong"]')?.textContent).toBe('bold')
    const view2 = render(
      <StreamingMarkdown id="engine-repair-final" incrementalEngine parseIncompleteMarkdown={false}>
        {'A word **bold**'}
      </StreamingMarkdown>
    )
    expect(view2.container.textContent).toBe(view.container.textContent)
  })

  it('reuses unchanged inline links while a single paragraph receives a plain suffix', () => {
    const link = vi.fn(() => <a href="#result">result</a>)
    const prefix = '请参考 [result](#result)。'.repeat(3)
    const answer = (text: string) => (
      <StreamingMarkdown id="engine-paragraph" components={{ a: link }} incrementalEngine>
        {text}
      </StreamingMarkdown>
    )
    const view = render(answer(`${prefix}正在`))
    const first = view.container.querySelector('a')
    link.mockClear()
    view.rerender(answer(`${prefix}正在生成`))
    expect(view.container.textContent).toMatch(/正在生成$/)
    expect(view.container.querySelector('a')).toBe(first)
    expect(link).not.toHaveBeenCalled()
  })

  it('resets from a corrected source', () => {
    const view = render(
      <StreamingMarkdown id="engine-reset" incrementalEngine>
        {'First **bold**'}
      </StreamingMarkdown>
    )
    expect(screen.getByText('bold').matches('strong, [data-streamdown="strong"]')).toBe(true)
    view.rerender(
      <StreamingMarkdown id="engine-reset" incrementalEngine>
        {'Second *italic*'}
      </StreamingMarkdown>
    )
    expect(view.container.textContent).toBe('Second italic')
    expect(view.container.querySelector('em')?.textContent).toBe('italic')
    expect(view.container.querySelector('strong, [data-streamdown="strong"]')).toBeNull()
  })
})
