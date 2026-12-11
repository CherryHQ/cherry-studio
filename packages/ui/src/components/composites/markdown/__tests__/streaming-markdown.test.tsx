// @vitest-environment jsdom

import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JSX } from 'react'
import type { ExtraProps } from 'streamdown'
import { describe, expect, it } from 'vitest'

import { useMarkdownBlockContext } from '../context'
import { StreamingMarkdown } from '../streaming-markdown'

describe('StreamingMarkdown', () => {
  it.each([true, false])(
    'keeps text outside a path ending in a backslash (completion: %s)',
    (parseIncompleteMarkdown) => {
      const source = '`C:\\dir\\` and more'
      const { container } = render(
        <StreamingMarkdown id="path" animated={false} parseIncompleteMarkdown={parseIncompleteMarkdown}>
          {source}
        </StreamingMarkdown>
      )

      expect(container.querySelector('code')?.textContent).toBe('C:\\dir\\')
      expect(container.textContent).toBe('C:\\dir\\ and more')
    }
  )

  it('preserves ordinary code and escaped prose backticks while streaming', () => {
    const source = '`example` and \\`escaped\n\n```text\nexample\n```'
    const { container } = render(
      <StreamingMarkdown id="ordinary-code" animated={false}>
        {source}
      </StreamingMarkdown>
    )

    expect(Array.from(container.querySelectorAll('code'), (code) => code.textContent?.trim())).toEqual([
      'example',
      'example'
    ])
    expect(container.querySelector('p')?.textContent).toBe('example and `escaped')
  })

  it.each(['initial', 'appended'] as const)('does not delay received words in a long %s paragraph', (arrival) => {
    const prefix = 'Opening paragraph.\n\n'
    const content = `${prefix}${'received '.repeat(120)}middle-marker\n\nlater-marker`
    const view = render(<StreamingMarkdown id="burst">{arrival === 'initial' ? content : prefix}</StreamingMarkdown>)
    if (arrival === 'appended') {
      view.rerender(<StreamingMarkdown id="burst">{content}</StreamingMarkdown>)
    }

    // The vendor CSS uses this delay with backwards fill, hiding received words until it expires.
    for (const marker of ['middle-marker', 'later-marker']) {
      const element = screen.getByText(marker)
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
    const first = 'First paragraph\n\nSecond paragraph'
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
        {`${first}\n\nThird paragraph`}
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
