// @vitest-environment jsdom

import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type JSX, useLayoutEffect, useRef } from 'react'
import { describe, expect, it } from 'vitest'

import { useMarkdownBlockContext } from '../context'
import { StreamingMarkdown } from '../streaming-markdown'
import type { ExtraProps } from '../types'

describe('StreamingMarkdown', () => {
  it('commits the current text when the stream advances past a code block', () => {
    // A deferred Markdown update can stay behind the stream while more frames arrive.
    const visible: string[] = []
    function Answer({ tail }: { tail: string }) {
      const ref = useRef<HTMLDivElement>(null)
      useLayoutEffect(() => {
        visible.push(ref.current?.querySelector('p')?.textContent ?? '')
      }, [tail])
      return (
        <div ref={ref}>
          <StreamingMarkdown id="answer" animated={false}>
            {`~~~js\nconst n = 1\n~~~\n\n${tail}`}
          </StreamingMarkdown>
        </div>
      )
    }

    const view = render(<Answer tail="First" />)
    view.rerender(<Answer tail="First and second" />)
    expect(visible.at(-1)).toBe('First and second')
  })

  it.each(['initial', 'appended'] as const)('does not delay received words in a long %s paragraph', (arrival) => {
    const prefix = 'Opening paragraph.\n\n'
    const content = `${prefix}${'received '.repeat(120)}middle-marker\n\nlater-marker`
    const view = render(<StreamingMarkdown id="burst">{arrival === 'initial' ? content : prefix}</StreamingMarkdown>)
    if (arrival === 'appended') {
      view.rerender(<StreamingMarkdown id="burst">{content}</StreamingMarkdown>)
    }

    for (const marker of ['middle-marker', 'later-marker']) {
      expect(view.container.textContent).toContain(marker)
    }
    for (const element of view.container.querySelectorAll<HTMLElement>('[style]')) {
      expect(Number.parseFloat(element.style.getPropertyValue('--sd-delay') || '0')).toBe(0)
    }
  })

  it('preserves GitHub alert markup while streaming', () => {
    const { container } = render(
      <StreamingMarkdown id="alert-stream">{'> [!NOTE]\n> Streaming alert'}</StreamingMarkdown>
    )

    const alert = container.querySelector('.markdown-alert-note')
    expect(alert).not.toBeNull()
    expect(alert?.querySelector('.markdown-alert-title')?.textContent).toContain('NOTE')
    expect(alert?.textContent).toContain('Streaming alert')
  })

  it('provides each streaming block source to custom renderers', async () => {
    const user = userEvent.setup()
    const copied: string[] = []
    const tableMarkdown = `| Name | Type |
| :--- | ---: |
| Project A | In progress |`
    const content = `Intro paragraph\n\n${tableMarkdown}`

    function CopyableTable({ node, ...props }: JSX.IntrinsicElements['table'] & ExtraProps) {
      const markdownContext = useMarkdownBlockContext()
      const position = node?.position
      const source = position
        ? markdownContext?.content
            .split('\n')
            .slice(position.start.line - 1, position.end.line)
            .join('\n')
            .trim()
        : ''

      return (
        <div>
          <table {...props} />
          <button type="button" onClick={() => copied.push(source ?? '')}>
            Copy table
          </button>
        </div>
      )
    }

    render(
      <StreamingMarkdown id="table-source" animated={false} components={{ table: CopyableTable }}>
        {content}
      </StreamingMarkdown>
    )

    await user.click(screen.getByRole('button', { name: 'Copy table' }))
    expect(copied).toEqual([tableMarkdown])
  })

  it('reuses memoized blocks when content grows but plugin values are unchanged', () => {
    // Catches: new-but-equal remark/rehype/components identities on each
    // streaming tick forcing Streamdown to re-parse every settled block
    // (JSON.stringify cache key + rehype walk) and freeze the renderer.
    const rendered: string[] = []
    function CountingParagraph({ children }: JSX.IntrinsicElements['p'] & ExtraProps) {
      rendered.push(String(children))
      return <p>{children}</p>
    }
    const remarkNoop = () => {}
    const rehypeNoop = () => {}
    const first = 'First paragraph\n\nSecond paragraph\n\n'
    const { rerender } = render(
      <StreamingMarkdown
        id="stable-blocks"
        animated={false}
        components={{ p: CountingParagraph }}
        remarkPlugins={[remarkNoop]}
        rehypePlugins={[rehypeNoop]}>
        {first}
      </StreamingMarkdown>
    )
    expect(rendered).toEqual(['First paragraph', 'Second paragraph'])
    rendered.length = 0
    rerender(
      <StreamingMarkdown
        id="stable-blocks"
        animated={false}
        components={{ p: CountingParagraph }}
        remarkPlugins={[remarkNoop]}
        rehypePlugins={[rehypeNoop]}>
        {`${first}Third paragraph`}
      </StreamingMarkdown>
    )
    expect(rendered).toEqual(['Third paragraph'])
  })
})

describe('additional link protocols', () => {
  it('keeps an arriving mixed-case link clickable without changing its query', () => {
    const { getByRole, rerender } = render(<StreamingMarkdown id="mixed-case-protocol">{'Opening'}</StreamingMarkdown>)
    rerender(
      <StreamingMarkdown
        id="mixed-case-protocol"
        components={{ a: ({ href, children }) => <a href={href}>{children}</a> }}
        additionalLinkProtocols={['obsidian']}>
        {'Opening\n\n[Note](Obsidian://open?vault=My%20Vault&file=Note)'}
      </StreamingMarkdown>
    )

    const link = getByRole('link', { name: 'Note' })
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('href')).toBe('obsidian://open?vault=My%20Vault&file=Note')
  })

  it.each([false, true])('only preserves injected application links (injected: %s)', (injected) => {
    const href = 'zotero://select/items/Note'
    const { container } = render(
      <StreamingMarkdown
        id="protocol"
        components={{ a: ({ href, children }) => <a href={href}>{children}</a> }}
        additionalLinkProtocols={injected ? ['zotero'] : undefined}>
        {`[Note](${href})`}
      </StreamingMarkdown>
    )
    expect(container.querySelector('a')?.getAttribute('href') ?? null).toBe(injected ? href : null)
  })
})
