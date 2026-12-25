// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { useMarkdownCodeFenceIncomplete } from '../context'
import { StreamingMarkdown } from '../streaming-markdown'
import type { Components, ExtraProps } from '../types'

describe('Engine StreamingMarkdown', () => {
  it('reuses completed top-level blocks when the tail grows', () => {
    const rendered: string[] = []
    function CountingParagraph({ children }: JSX.IntrinsicElements['p'] & ExtraProps) {
      rendered.push(String(children))
      return <p>{children}</p>
    }
    const first = 'First paragraph\n\nSecond paragraph\n\n'
    const view = render(
      <StreamingMarkdown id="engine-stable" components={{ p: CountingParagraph }}>
        {first}
      </StreamingMarkdown>
    )
    expect(rendered).toEqual(['First paragraph', 'Second paragraph'])
    rendered.length = 0
    view.rerender(
      <StreamingMarkdown id="engine-stable" components={{ p: CountingParagraph }}>
        {`${first}Third paragraph`}
      </StreamingMarkdown>
    )
    expect(rendered).toEqual(['Third paragraph'])
  })

  it('repairs incomplete inline syntax while streaming and matches the final static parse', () => {
    const view = render(<StreamingMarkdown id="engine-repair">{'A word **bold'}</StreamingMarkdown>)
    expect(view.container.querySelector('strong, [data-streamdown="strong"]')?.textContent).toBe('bold')
    const view2 = render(
      <StreamingMarkdown id="engine-repair-final" parseIncompleteMarkdown={false}>
        {'A word **bold**'}
      </StreamingMarkdown>
    )
    expect(view2.container.textContent).toBe(view.container.textContent)
  })

  it('reuses unchanged inline links while a single paragraph receives a plain suffix', () => {
    const link = vi.fn(() => <a href="#result">result</a>)
    const prefix = '请参考 [result](#result)。'.repeat(3)
    const answer = (text: string) => (
      <StreamingMarkdown id="engine-paragraph" components={{ a: link }}>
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

  it('does not extend an existing autolink through the plain suffix fast path', () => {
    const view = render(
      <StreamingMarkdown id="engine-autolink" components={{ a: ({ href, children }) => <a href={href}>{children}</a> }}>
        {'See https://example.com/foo'}
      </StreamingMarkdown>
    )
    expect(view.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/foo')
    view.rerender(
      <StreamingMarkdown id="engine-autolink" components={{ a: ({ href, children }) => <a href={href}>{children}</a> }}>
        {'See https://example.com/foobar'}
      </StreamingMarkdown>
    )
    expect(view.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/foobar')
  })

  it('routes inline code overrides separately from fenced code', () => {
    const view = render(
      <StreamingMarkdown id="engine-inline-code" components={{ inlineCode: ({ children }) => <mark>{children}</mark> }}>
        {'Use `badge` now'}
      </StreamingMarkdown>
    )
    expect(view.container.querySelector('mark')?.textContent).toBe('badge')
  })

  it('only marks an open code fence incomplete while streaming', () => {
    function CodeProbe({ children }: JSX.IntrinsicElements['code']) {
      const incomplete = useMarkdownCodeFenceIncomplete()
      return <code data-incomplete={String(incomplete)}>{children}</code>
    }
    const source = '```plantuml\nA -> B'
    const components = { code: CodeProbe } as unknown as Partial<Components>
    const view = render(
      <StreamingMarkdown id="engine-fence" components={components}>
        {source}
      </StreamingMarkdown>
    )
    expect(view.container.querySelector('code')?.getAttribute('data-incomplete')).toBe('true')
    view.rerender(
      <StreamingMarkdown id="engine-fence" components={components} parseIncompleteMarkdown={false}>
        {source}
      </StreamingMarkdown>
    )
    expect(view.container.querySelector('code')?.getAttribute('data-incomplete')).toBe('false')
  })

  it('resets from a corrected source', () => {
    const view = render(<StreamingMarkdown id="engine-reset">{'First **bold**'}</StreamingMarkdown>)
    expect(screen.getByText('bold').matches('strong, [data-streamdown="strong"]')).toBe(true)
    view.rerender(<StreamingMarkdown id="engine-reset">{'Second *italic*'}</StreamingMarkdown>)
    expect(view.container.textContent).toBe('Second italic')
    expect(view.container.querySelector('em')?.textContent).toBe('italic')
    expect(view.container.querySelector('strong, [data-streamdown="strong"]')).toBeNull()
  })
})
