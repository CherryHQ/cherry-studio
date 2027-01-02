import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { Components } from '@cherrystudio/ui'
import type * as CherryStudioUi from '@cherrystudio/ui'
import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { StreamStartContext, StreamText } from '@renderer/components/StreamText'

import { AppMarkdown } from '../AppMarkdown'
import { MarkdownHostProvider } from '../MarkdownHostProvider'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('react-i18next', () => {
  const t = (key: string) => key
  return { useTranslation: () => ({ t }) }
})

const components: Partial<Components> = {
  code: ({ children }) => <textarea aria-label="Code draft" defaultValue={String(children)} />
}

describe('AppMarkdown', () => {
  it('keeps the chat wait through an empty Markdown heading until the first word renders', async () => {
    const started = vi.fn()
    const answer = (source: string) => (
      <StreamStartContext value={started}>
        <StreamText live markdown source={source}>
          {(shown, busy) => <AppMarkdown isStreaming={busy}>{shown}</AppMarkdown>}
        </StreamText>
      </StreamStartContext>
    )
    const view = render(answer('# Hello'), { wrapper: CodeStyleProvider })
    expect(await screen.findByRole('heading')).toBeEmptyDOMElement()
    expect(started).not.toHaveBeenCalled()
    view.rerender(answer('# Hello '))
    expect(await screen.findByRole('heading', { name: 'Hello' })).toBeInTheDocument()
    await waitFor(() => expect(started).toHaveBeenCalledOnce())
  })

  it('preserves literal emphasis markers after a fence-like line inside streamed code', () => {
    render(
      <AppMarkdown isStreaming components={components}>
        {'~~~txt\n~~~example\nvalue **'}
      </AppMarkdown>
    )
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Code draft' }).value).toBe(
      '~~~example\nvalue **\n'
    )
  })

  it('shows a complete pipe header before the separator arrives', () => {
    render(<AppMarkdown isStreaming>{'| City | Name |\n'}</AppMarkdown>)
    expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['City', 'Name'])
  })

  it.each([
    ['**bold', '[data-streamdown="strong"], strong'],
    ['*italic', 'em'],
    ['`code', 'code']
  ])('previews an unfinished %s run', (source, tag) => {
    const { container } = render(<AppMarkdown isStreaming>{source}</AppMarkdown>)
    expect(container.querySelector(tag)).toHaveTextContent(source.replace(/^[*`]+/, ''))
  })
  it('hides a partial emphasis marker without changing the final text', () => {
    const view = render(<AppMarkdown isStreaming>{'A word **'}</AppMarkdown>)
    expect(view.container.textContent?.trim()).toBe('A word')
    view.rerender(<AppMarkdown>{'A word **'}</AppMarkdown>)
    expect(view.container.textContent).toContain('A word **')
  })

  it('preserves a code draft when streaming finishes and resets it for another document', async () => {
    const user = userEvent.setup()
    const source = '```text\noriginal\n```'
    const view = render(
      <AppMarkdown id="first" isStreaming components={components}>
        {source}
      </AppMarkdown>
    )
    const draft = screen.getByRole('textbox', { name: 'Code draft' })
    await user.clear(draft)
    await user.type(draft, 'unsaved draft')

    view.rerender(
      <AppMarkdown id="first" components={components}>
        {source}
      </AppMarkdown>
    )
    expect(screen.getByRole('textbox', { name: 'Code draft' })).toHaveValue('unsaved draft')

    view.rerender(
      <AppMarkdown id="second" components={components}>
        {source}
      </AppMarkdown>
    )
    expect(screen.getByRole('textbox', { name: 'Code draft' })).toHaveValue('original\n')
  })

  it('repairs the same bold URL in static and streaming content', () => {
    const source = '**https://example.com/page**（说明）'
    const view = render(<AppMarkdown id="static">{source}</AppMarkdown>)
    expect(screen.getByRole('link', { name: 'https://example.com/page' })).toHaveAttribute(
      'href',
      'https://example.com/page'
    )
    view.rerender(
      <AppMarkdown id="stream" isStreaming>
        {source}
      </AppMarkdown>
    )
    expect(screen.getByRole('link', { name: 'https://example.com/page' })).toHaveAttribute(
      'href',
      'https://example.com/page'
    )
  })

  it('keeps a bracket formula with a blank line intact across streaming updates', () => {
    const view = render(
      <AppMarkdown id="math" isStreaming>{String.raw`Before

\[
a +

`}</AppMarkdown>
    )
    view.rerender(
      <AppMarkdown id="math" isStreaming>{String.raw`Before

\[
a +

b
\]

After`}</AppMarkdown>
    )
    expect(screen.getByRole('math', { hidden: true })).toHaveTextContent('a+b')
    expect(screen.getByText('After')).toBeVisible()
  })

  it('renders code controls without granting execution or editing', async () => {
    render(<AppMarkdown>{'```python\nprint(1)\n```'}</AppMarkdown>, { wrapper: CodeStyleProvider })
    expect(await screen.findByRole('button', { name: 'code_block.copy.source' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'code_block.run' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'code_block.edit.label' })).not.toBeInTheDocument()
  })

  it('renders bare non-ASCII and uppercase-scheme image URLs as images', () => {
    const { container } = render(
      <AppMarkdown>
        {'https://example.com/图片.png\n\nHTTPS://example.com/pic.png\n\nhttps://example.com/my%20图片.png'}
      </AppMarkdown>
    )
    const srcs = [...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))
    expect(srcs).toContain('https://example.com/%E5%9B%BE%E7%89%87.png')
    expect(srcs).toContain('https://example.com/pic.png')
    expect(srcs).toContain('https://example.com/my%20%E5%9B%BE%E7%89%87.png')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a bare image URL as an image during streaming', () => {
    const { container } = render(<AppMarkdown isStreaming>{'https://example.com/图片.png'}</AppMarkdown>)
    expect(container.querySelector('img')).toHaveAttribute('src', 'https://example.com/%E5%9B%BE%E7%89%87.png')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('keeps chat-style relative images on the default pipeline without an image resolver', () => {
    const { container } = render(
      <MarkdownHostProvider openFilePath={vi.fn()}>
        <AppMarkdown>{'![](images/diagram.png)\n\n![diagram](images/diagram.png)\n\n![icon](./icon.svg)'}</AppMarkdown>
      </MarkdownHostProvider>
    )
    expect(screen.getByText('diagram')).toBeVisible()
    expect(container.querySelectorAll('img')).toHaveLength(1)
    expect(screen.getByRole('img', { name: 'icon' })).toHaveAttribute('src', '/icon.svg')
  })

  it('opens relative links only through an explicitly supplied host', async () => {
    const user = userEvent.setup()
    const openFilePath = vi.fn()
    render(
      <MarkdownHostProvider openFilePath={openFilePath}>
        <AppMarkdown>{'[Guide](./guide.md)'}</AppMarkdown>
      </MarkdownHostProvider>
    )
    await user.click(screen.getByRole('link', { name: 'Guide' }))
    expect(openFilePath).toHaveBeenCalledWith('./guide.md')
  })

  it.each([false, true])(
    'renders the scaled dot-product attention display without errors (issue #18869, streaming: %s)',
    (isStreaming) => {
      const { container } = render(
        <AppMarkdown id="attention-18869" isStreaming={isStreaming}>
          {String.raw`\[
\operatorname{Attention}(Q,K,V)
=
\operatorname{softmax}
\left(
\frac{QK^{T}}{\sqrt{d_k}}
\right)V
\]`}
        </AppMarkdown>
      )
      expect(container.querySelector('.katex')).not.toBeNull()
      expect(container.querySelector('.katex-error')).toBeNull()
      expect(container.querySelector('.katex-display')).not.toBeNull()
    }
  )

  it.each([false, true])('renders a bmatrix display without errors (issue #18869, streaming: %s)', (isStreaming) => {
    const { container } = render(
      <AppMarkdown id="bmatrix-18869" isStreaming={isStreaming}>
        {'$$\nA^TA = \\begin{bmatrix} 3 & 8 \\\\ 8 & 30 \\end{bmatrix}\n$$'}
      </AppMarkdown>
    )
    expect(container.querySelector('.katex')).not.toBeNull()
    expect(container.querySelector('.katex-error')).toBeNull()
  })

  it.each([false, true])(
    'keeps formulas in headings and following text intact (issue #18869, streaming: %s)',
    (isStreaming) => {
      const { container } = render(
        <AppMarkdown id="heading-math-18869" isStreaming={isStreaming}>
          {'## Formula \\(E=mc^2\\)\n\nAfter text with \\(a+b\\).\n\n## Next\n\nText with \\(y=2\\)'}
        </AppMarkdown>
      )
      expect(container.querySelectorAll('.katex')).toHaveLength(3)
      expect(container.querySelector('.katex-error')).toBeNull()
      expect(container.querySelector('h2')?.textContent).toContain('Formula')
    }
  )
})

it.each([false, true])('keeps knowledge hrefs through AppMarkdown (streaming: %s)', (isStreaming) => {
  const hrefs = ['zotero://select/items/Note', 'obsidian://new?file=Note', 'siyuan://blocks/Note']
  render(
    <AppMarkdown id="knowledge-protocols" isStreaming={isStreaming}>
      {hrefs.map((href, index) => `[Note ${index}](${href})`).join('\n\n')}
    </AppMarkdown>
  )
  hrefs.forEach((href, index) =>
    expect(screen.getByRole('link', { name: `Note ${index}` })).toHaveAttribute('href', href)
  )
})

describe('growing Markdown blocks', () => {
  it('keeps the valid part of a display formula visible and reports invalid final input', () => {
    const source = '$$\nx + \\frac{1}{'
    const view = render(<AppMarkdown isStreaming>{source}</AppMarkdown>)
    expect(view.container.querySelector('annotation')?.textContent?.trim()).toBe('x +')
    expect(view.container.querySelector('.katex-error')).toBeNull()
    view.rerender(<AppMarkdown isStreaming>{source + '2}\n$$'}</AppMarkdown>)
    expect(view.container.querySelector('annotation')).toHaveTextContent('x + \\frac{1}{2}')
    view.rerender(<AppMarkdown>{source + '\n$$'}</AppMarkdown>)
    expect(view.container.querySelector('.katex-error')).not.toBeNull()
  })

  it('does not rerender a completed inline link for each plain suffix, and accepts corrections', () => {
    const link = vi.fn(() => <a href="#result">result</a>)
    const prefix = '请参考 [result](#result)。'.repeat(30)
    const answer = (text: string) => (
      <AppMarkdown isStreaming components={{ a: link }}>
        {text}
      </AppMarkdown>
    )
    const view = render(answer(prefix + '正在'))
    const first = view.container.querySelector('a')
    link.mockClear()
    view.rerender(answer(prefix + '正在生成'))
    expect(view.container.textContent).toMatch(/正在生成$/)
    expect(view.container.querySelector('a')).toBe(first)
    expect(link).not.toHaveBeenCalled()
    view.rerender(answer(prefix + '更正为 **成功**'))
    expect(view.container.querySelector('[data-streamdown="strong"], strong')).toHaveTextContent('成功')
  })
})

it('keeps plain Unicode text intact when a later update turns it into Markdown', () => {
  const text = '𠮷野家'.repeat(110)
  const view = render(<AppMarkdown isStreaming>{text}</AppMarkdown>)
  expect(view.container.querySelector('p')?.textContent).toBe(text)
  view.rerender(<AppMarkdown isStreaming>{text + '\n---\n'}</AppMarkdown>)
  expect(screen.getByRole('heading')).toHaveTextContent(text)
})

it('renders unordered, ordered, task, and nested lists consistently from streaming to completion (issue #29189)', () => {
  const source = [
    'Summary paragraph.',
    '',
    '- First **bold** item with `code`',
    '- Second item with [link](https://example.com/page)',
    '  - Nested item',
    '',
    '1. Ordered first',
    '2. Ordered second',
    '',
    '- [ ] Pending task',
    '- [x] Completed task'
  ].join('\n')

  const assertListStructure = (container: HTMLElement) => {
    expect(screen.getByText('Summary paragraph.')).toBeVisible()
    expect(container.querySelectorAll('ul').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelectorAll('ol')).toHaveLength(1)
    expect(container.querySelectorAll('li')).toHaveLength(7)
    expect(container.querySelector('strong, [data-streamdown="strong"]')).toHaveTextContent('bold')
    expect(container.querySelector('code')).toHaveTextContent('code')
    expect(screen.getByRole('link', { name: 'link' })).toHaveAttribute('href', 'https://example.com/page')

    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0]).not.toBeChecked()
    expect(checkboxes[1]).toBeChecked()
    expect(container.querySelector('[data-cherry-position]')).toBeNull()
  }

  const view = render(<AppMarkdown isStreaming>{source}</AppMarkdown>)
  assertListStructure(view.container)

  view.rerender(<AppMarkdown>{source}</AppMarkdown>)
  assertListStructure(view.container)
})

it('keeps currency dollars out of adjacent inline math across streaming updates (issue #31846)', () => {
  const chunks = [
    'It costs US$ 50',
    'It costs US$ 50 for each $',
    'It costs US$ 50 for each $n$',
    'It costs US$ 50 for each $n$ item.'
  ]
  const view = render(
    <AppMarkdown id="currency-math-31846" isStreaming>
      {chunks[0]}
    </AppMarkdown>
  )
  expect(view.container.querySelector('.katex-error')).toBeNull()
  expect(view.container.querySelector('.katex')).toBeNull()

  for (const chunk of chunks.slice(1)) {
    view.rerender(
      <AppMarkdown id="currency-math-31846" isStreaming>
        {chunk}
      </AppMarkdown>
    )
    expect(view.container.querySelector('.katex-error')).toBeNull()
  }

  view.rerender(<AppMarkdown id="currency-math-31846">{chunks[3]}</AppMarkdown>)
  const paragraph = view.container.querySelector('p')
  const katexNodes = view.container.querySelectorAll('.katex')
  expect(katexNodes).toHaveLength(1)
  expect(view.container.querySelector('.katex-error')).toBeNull()
  expect(katexNodes[0].querySelector('annotation[encoding="application/x-tex"]')?.textContent).toBe('n')
  expect(paragraph?.firstChild?.textContent).toBe('It costs US$ 50 for each ')
  expect(paragraph?.lastChild?.textContent).toBe(' item.')
})

it('keeps currency ranges plain while rendering valid single- and double-dollar math (issue #31846)', () => {
  const { container } = render(
    <AppMarkdown id="currency-ranges-31846">
      {'$5 to $10\n\n$5-$10\n\nUS$5 to US$10\n\n$5 ($10)\n\n$x$\n\n$$\nx + y\n$$'}
    </AppMarkdown>
  )
  const paragraphs = Array.from(container.querySelectorAll('p'))
  expect(paragraphs.slice(0, 4).map((node) => node.textContent)).toEqual([
    '$5 to $10',
    '$5-$10',
    'US$5 to US$10',
    '$5 ($10)'
  ])
  paragraphs.slice(0, 4).forEach((node) => {
    expect(node.querySelector('.katex')).toBeNull()
  })
  expect(container.querySelector('.katex-error')).toBeNull()
  const annotations = Array.from(container.querySelectorAll('annotation[encoding="application/x-tex"]')).map(
    (node) => node.textContent
  )
  expect(annotations).toEqual(['x', 'x + y'])
})
