import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Components } from 'streamdown'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'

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

const mixedPriceSource = 'The price increased from $5 to $10 today and $E=mc^2$ works.\n\n$$\na^2 + b^2 = c^2\n$$'

function expectMixedPriceMath(container: HTMLElement) {
  expect(container.querySelectorAll('.katex')).toHaveLength(2)
  expect(container.querySelectorAll('.katex-display')).toHaveLength(1)
  expect(container.querySelectorAll('.katex-error')).toHaveLength(0)
  expect(
    Array.from(container.querySelectorAll('annotation[encoding="application/x-tex"]'), (node) => node.textContent)
  ).toEqual(['E=mc^2', 'a^2 + b^2 = c^2'])
  expect(container.querySelector('p')?.textContent).toContain('The price increased from $5 to $10 today and ')
}

describe('AppMarkdown', () => {
  it('keeps a dollar price range as exact text in static Markdown', () => {
    const source = 'PRICE-VERIFY-2 The price increased from $5 to $10 today END-VERIFY'
    const { container } = render(<AppMarkdown>{source}</AppMarkdown>)

    expect(container.querySelectorAll('.katex, math, .katex-error')).toHaveLength(0)
    expect(container.querySelector('p')?.textContent).toBe(source)
  })

  it('keeps prices alongside inline and display formulas in static Markdown', () => {
    const { container } = render(<AppMarkdown>{mixedPriceSource}</AppMarkdown>)

    expectMixedPriceMath(container)
  })

  it.each([
    [
      'updated content',
      'The price increased from $5 to $10 today.\n\n$$\na^2 + ',
      /^The price increased from \$5 to \$10 today\.$/,
      []
    ],
    [
      'appended content',
      mixedPriceSource.slice(0, -'b^2 = c^2\n$$'.length),
      /^The price increased from \$5 to \$10 today and /,
      ['E=mc^2']
    ]
  ])(
    'keeps prices and formulas as the same streamed message completes with %s',
    (_, partialSource, priceText, expectedInlineTex) => {
      const view = render(
        <AppMarkdown id="streamed-price" isStreaming>
          {partialSource}
        </AppMarkdown>
      )
      expect(view.container.querySelector('p')?.textContent).toMatch(priceText)
      expect(view.container.querySelectorAll('.katex-error')).toHaveLength(0)
      expect(
        Array.from(
          view.container.querySelectorAll('p annotation[encoding="application/x-tex"]'),
          (node) => node.textContent
        )
      ).toEqual(expectedInlineTex)

      view.rerender(
        <AppMarkdown id="streamed-price" isStreaming>
          {mixedPriceSource}
        </AppMarkdown>
      )
      expectMixedPriceMath(view.container)

      view.rerender(
        <AppMarkdown id="streamed-price" isStreaming={false}>
          {mixedPriceSource}
        </AppMarkdown>
      )
      expectMixedPriceMath(view.container)
    }
  )

  it('keeps a formula with trailing space rendered when punctuation arrives during streaming', () => {
    const partialSource = '因此 $2 + 2 = 4 $'
    const completeSource = '因此 $2 + 2 = 4 $，所以 $x=4$。'
    const view = render(
      <AppMarkdown id="streamed-trailing-space-math" isStreaming>
        {partialSource}
      </AppMarkdown>
    )

    const expectTex = (tex: string[]) => {
      expect(view.container.querySelectorAll('.katex-error')).toHaveLength(0)
      expect(
        Array.from(
          view.container.querySelectorAll('annotation[encoding="application/x-tex"]'),
          (node) => node.textContent
        )
      ).toEqual(tex)
    }
    const expectCompleteMath = () => {
      expect(view.container.querySelectorAll('.katex')).toHaveLength(2)
      expectTex(['2 + 2 = 4 ', 'x=4'])
      expect(view.container.querySelector('p')?.textContent).toContain('，所以 ')
    }

    expectTex(['2 + 2 = 4 '])

    view.rerender(
      <AppMarkdown id="streamed-trailing-space-math" isStreaming>
        {partialSource + '，'}
      </AppMarkdown>
    )
    expectTex(['2 + 2 = 4 '])
    expect(view.container.querySelector('p')?.textContent).toMatch(/，$/)

    view.rerender(
      <AppMarkdown id="streamed-trailing-space-math" isStreaming>
        {completeSource}
      </AppMarkdown>
    )
    expectCompleteMath()

    view.rerender(
      <AppMarkdown id="streamed-trailing-space-math" isStreaming={false}>
        {completeSource}
      </AppMarkdown>
    )
    expectCompleteMath()
  })

  it.each([false, true])('preserves single-dollar compatibility (streaming: %s)', (isStreaming) => {
    const source = '$ x $\n\n$x$5\n\n$a$1\n\n$f(x)=5$\n\n$5$\n\nPay $5 for $E=mc^2$'
    const { container } = render(
      <AppMarkdown id="single-dollar-compatibility" isStreaming={isStreaming}>
        {source}
      </AppMarkdown>
    )

    expect(container.querySelectorAll('.katex')).toHaveLength(6)
    expect(container.querySelectorAll('.katex-error')).toHaveLength(0)
    expect(
      Array.from(container.querySelectorAll('annotation[encoding="application/x-tex"]'), (node) => node.textContent)
    ).toEqual(['x', 'x', 'a', 'f(x)=5', '5', 'E=mc^2'])
    const paragraphs = container.querySelectorAll('p')
    expect(paragraphs[1]?.lastChild?.textContent).toBe('5')
    expect(paragraphs[2]?.lastChild?.textContent).toBe('1')
    expect(paragraphs[5]?.textContent).toContain('Pay $5 for ')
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

  it('renders a bare image URL as an image during animated streaming', () => {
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
