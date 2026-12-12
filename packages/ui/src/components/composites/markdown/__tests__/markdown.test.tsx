// @vitest-environment jsdom

/**
 * Smoke tests for the static `<Markdown>` component. Confirms the rehype
 * pipeline composes correctly (headings get the prefixed id, sanitize lets
 * `<sup data-citation>` through, code blocks render).
 */

import { render, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Markdown } from '../markdown'
import { withChatPlugins, withFullMarkdown } from '../mermaid-presets'
import { StreamingMarkdown } from '../streaming-markdown'

function expectMath(container: HTMLElement, tex: string[]) {
  const annotations = Array.from(
    container.querySelectorAll('annotation[encoding="application/x-tex"]'),
    (node) => node.textContent
  )
  expect(container.querySelectorAll('.katex'), `Rendered TeX: ${JSON.stringify(annotations)}`).toHaveLength(tex.length)
  expect(container.querySelectorAll('.katex-error')).toHaveLength(0)
  expect(annotations).toEqual(tex)
}

describe('single-dollar math beside prose', () => {
  it('preserves the price range and parenthesized formula in Cost: $5 to $10 ($x$)', () => {
    const { container } = render(
      <Markdown id="price-with-parenthesized-math" plugins={withFullMarkdown({ singleDollarMath: true })}>
        {'Cost: $5 to $10 ($x$)'}
      </Markdown>
    )

    expectMath(container, ['x'])
    const formula = container.querySelector('.katex')!
    expect(formula.previousSibling?.textContent).toBe('Cost: $5 to $10 (')
    expect(formula.nextSibling?.textContent).toBe(')')
  })

  describe.each([
    {
      prefix: 'See $2 + 2 = 4 $',
      suffix: '[source](https://example.org) and $x=4$.',
      prose: ' and ',
      punctuation: '.',
      linkHref: 'https://example.org'
    },
    {
      prefix: '因此 $2 + 2 = 4 $',
      suffix: '所以 $x=4$。',
      prose: '所以 ',
      punctuation: '。'
    }
  ])('$prefix', ({ prefix, suffix, prose, punctuation, linkHref }) => {
    const source = prefix + suffix
    const plugins = withFullMarkdown({ singleDollarMath: true })
    // Inspect the parsed destination directly through a native link.
    const components = { a: 'a' } as const

    function expectCompleteMath(container: HTMLElement) {
      expectMath(container, ['2 + 2 = 4 ', 'x=4'])
      const [first, second] = container.querySelectorAll('.katex')
      const between = document.createRange()
      between.setStartAfter(first)
      between.setEndBefore(second)
      if (linkHref) {
        const link = within(container).getByRole('link', { name: 'source' })
        expect(link.getAttribute('href')).toBe(new URL(linkHref).href)
        expect(between.comparePoint(link, 0)).toBe(0)
        between.setStartAfter(link)
      }
      expect(between.toString()).toBe(prose)

      const end = document.createRange()
      end.selectNodeContents(second.closest('p')!)
      end.setStartAfter(second)
      expect(end.toString()).toBe(punctuation)
    }

    it(`preserves both formulas in static Markdown for ${source}`, () => {
      const { container } = render(
        <Markdown id="math-before-prose" plugins={plugins} components={components}>
          {source}
        </Markdown>
      )

      expectCompleteMath(container)
    })

    it(`keeps the first formula closed during streaming for ${source}`, () => {
      const view = render(
        <StreamingMarkdown id="streamed-math-before-prose" plugins={plugins} components={components}>
          {prefix}
        </StreamingMarkdown>
      )
      expectMath(view.container, ['2 + 2 = 4 '])

      view.rerender(
        <StreamingMarkdown id="streamed-math-before-prose" plugins={plugins} components={components}>
          {source}
        </StreamingMarkdown>
      )
      expectCompleteMath(view.container)
    })
  })
})

describe('Markdown (static)', () => {
  it('renders a heading with the prefixed id', () => {
    const { container } = render(<Markdown id="m1">{'# Hello World'}</Markdown>)
    const h1 = container.querySelector('h1')
    expect(h1).not.toBeNull()
    expect(h1?.getAttribute('id')).toBe('heading-m1--hello-world')
  })

  it('dedupes duplicate heading ids and falls back after normalization', () => {
    const { container } = render(<Markdown id="m1">{'# Hello World\n\n# Hello World\n\n# !!!'}</Markdown>)
    const headings = Array.from(container.querySelectorAll('h1')).map((heading) => heading.getAttribute('id'))
    expect(headings).toEqual(['heading-m1--hello-world', 'heading-m1--hello-world-1', 'heading-m1--section'])
  })

  it('preserves an id-only HTML anchor as an in-page target', () => {
    const { container } = render(
      <Markdown id="custom-anchor">{'[Jump](#custom-anchor)\n\n<a id="custom-anchor"></a>Target'}</Markdown>
    )

    expect(container.querySelector('#user-content-custom-anchor')).not.toBeNull()
  })

  it('keeps single tildes literal while retaining double-tilde strikethrough', () => {
    const { container } = render(
      <Markdown id="tilde-markdown" plugins={withChatPlugins()}>
        {'~literal~ and ~~deleted~~\n\n`~inline~`\n\n```text\n~fenced~\n```\n\n$$\n\\tilde{x}\n$$'}
      </Markdown>
    )

    expect(container.textContent).toContain('~literal~ and deleted')
    expect(container.querySelectorAll('del')).toHaveLength(1)
    expect(container.querySelector('del')?.textContent).toBe('deleted')
    expect(container.querySelector('code')?.textContent).toBe('~inline~')
    expect(container.querySelector('pre code')?.textContent).toBe('~fenced~')
    expect(container.querySelector('math')).not.toBeNull()
  })

  it('renders all GitHub alert types with their semantic classes', () => {
    const alertTypes = ['note', 'tip', 'important', 'warning', 'caution']
    const source = alertTypes.map((type) => `> [!${type.toUpperCase()}]\n> ${type} content`).join('\n\n')
    const { container } = render(<Markdown id="alerts">{source}</Markdown>)

    const alerts = container.querySelectorAll('.markdown-alert')
    expect(alerts).toHaveLength(alertTypes.length)

    alertTypes.forEach((type, index) => {
      expect(alerts[index].classList.contains(`markdown-alert-${type}`)).toBe(true)
      expect(alerts[index].querySelector('.markdown-alert-title')?.textContent).toContain(type.toUpperCase())
      expect(alerts[index].querySelector('svg.octicon')?.getAttribute('aria-hidden')).toBe('true')
      expect(alerts[index].textContent).toContain(`${type} content`)
    })
  })

  it('renders highlight syntax and definition lists used by Markdown previews', () => {
    const { container } = render(<Markdown id="extended-markdown">{'==Important==\n\nTerm\n: Definition'}</Markdown>)

    expect(container.querySelector('mark')?.textContent).toBe('Important')
    expect(container.querySelector('dl')).not.toBeNull()
    expect(container.querySelector('dt')?.textContent).toBe('Term')
    expect(container.querySelector('dd')?.textContent?.trim()).toBe('Definition')
  })

  it('renders single-dollar inline math when the full preview preset enables it', () => {
    const { container } = render(
      <Markdown id="inline-math" plugins={withFullMarkdown({ singleDollarMath: true })}>
        {'Inline: $a^2 + b^2 = c^2$'}
      </Markdown>
    )

    expect(container.querySelector('.katex')).not.toBeNull()
    expect(container.textContent).not.toContain('$a^2 + b^2 = c^2$')
  })

  it('keeps a dollar price range as exact text with single-dollar math enabled', () => {
    const source = 'PRICE-VERIFY-2 The price increased from $5 to $10 today END-VERIFY'
    const { container } = render(
      <Markdown id="dollar-price" plugins={withFullMarkdown({ singleDollarMath: true })}>
        {source}
      </Markdown>
    )

    expect(container.querySelectorAll('.katex, math, .katex-error')).toHaveLength(0)
    expect(container.querySelector('p')?.textContent).toBe(source)
  })

  it.each([
    ['Cost: $5-$10 or $5–$10 or $5~$10 or $5/$10', 'Cost: $5-$10 or $5–$10 or $5~$10 or $5/$10'],
    ['The price is $5 to **$10** today', 'The price is $5 to $10 today'],
    ['The price is $5 ($10)', 'The price is $5 ($10)'],
    ['US$5 to US$10', 'US$5 to US$10'],
    ['价格从$5涨到$10元', '价格从$5涨到$10元'],
    [
      'The price increased from $5 to $10, depending on shipping.',
      'The price increased from $5 to $10, depending on shipping.'
    ],
    ['The price dropped from $5 to $0.99.', 'The price dropped from $5 to $0.99.'],
    ['$5, $10, and $20.', '$5, $10, and $20.']
  ])('preserves currency notation in %s', (source, expected) => {
    const { container } = render(
      <Markdown
        id="price-notation"
        plugins={withFullMarkdown({ singleDollarMath: true })}
        components={{ strong: 'strong' }}>
        {source}
      </Markdown>
    )

    expect(container.querySelectorAll('.katex, math, .katex-error')).toHaveLength(0)
    expect(container.querySelector('p')?.textContent).toBe(expected)
    if (source.includes('**')) expect(container.querySelector('strong')?.textContent).toBe('$10')
  })

  it('preserves a price range beside inline and display math', () => {
    const source = 'The price increased from $5 to $10 today and $E=mc^2$ works.\n\n$$\na^2 + b^2 = c^2\n$$'
    const { container } = render(
      <Markdown id="price-with-math" plugins={withFullMarkdown({ singleDollarMath: true })}>
        {source}
      </Markdown>
    )

    expectMath(container, ['E=mc^2', 'a^2 + b^2 = c^2'])
    expect(container.querySelectorAll('.katex-display')).toHaveLength(1)
    expect(container.querySelector('p')?.textContent).toContain('The price increased from $5 to $10 today and ')
  })

  it.each([
    ['Pay $5 for $E=mc^2$', 'Pay $5 for ', ['E=mc^2']],
    ['Pay $5 for $$E=mc^2$$ and $x$', 'Pay $5 for ', ['E=mc^2', 'x']],
    ['价格从$5涨到$10元，公式 $E=mc^2$。', '价格从$5涨到$10元，公式 ', ['E=mc^2']],
    [String.raw`Pay $5 for $\alpha$`, 'Pay $5 for ', [String.raw`\alpha`]],
    ['Pay $5 for $(a+b)$', 'Pay $5 for ', ['(a+b)']],
    ['Pay $5 for $-x$', 'Pay $5 for ', ['-x']],
    ['Pay $5 for $|x|$', 'Pay $5 for ', ['|x|']]
  ])('keeps currency outside the formulas in %s', (source, prose, tex) => {
    const { container } = render(
      <Markdown id="currency-before-math" plugins={withFullMarkdown({ singleDollarMath: true })}>
        {source}
      </Markdown>
    )

    expectMath(container, tex)
    expect(container.querySelector('p')?.textContent).toContain(prose)
  })

  it.each<[string, string[], string?, string?]>([
    ['$ x $', ['x']],
    ['$x$5', ['x'], '5'],
    ['$a$1', ['a'], '1'],
    ['$f(x)=5$', ['f(x)=5']],
    ['$5$', ['5']],
    ['$5$ to $10$', ['5', '10']],
    ['$1 + 2 = 3$', ['1 + 2 = 3']],
    [String.raw`$2\pi r$`, [String.raw`2\pi r`]],
    ['$1$+$2$', ['1', '2']],
    ['$100$%', ['100'], '%'],
    ['有$5$个，从$1$到$10$', ['5', '1', '10']],
    ['因此 $2 + 2 = 4 $，所以 $x=4$。', ['2 + 2 = 4 ', 'x=4'], undefined, '，所以 '],
    ['So $2 + 2 = 4 $, hence $x=4$.', ['2 + 2 = 4 ', 'x=4'], undefined, ', hence '],
    ['因此 $2 + 2 = 4 $，且 $3 + 3 = 6 $。', ['2 + 2 = 4 ', '3 + 3 = 6 '], undefined, '，且 '],
    ['结果（$2 + 2 = 4 $）满足 $x=4$', ['2 + 2 = 4 ', 'x=4'], undefined, '）满足 '],
    ['We get $2 + 2 = 4 $. Then $x=4$.', ['2 + 2 = 4 ', 'x=4'], undefined, '. Then '],
    ['He said "$2 + 2 = 4 $", so $x=4$.', ['2 + 2 = 4 ', 'x=4'], undefined, '", so '],
    ['他说“$2 + 2 = 4 $”，所以 $x=4$。', ['2 + 2 = 4 ', 'x=4'], undefined, '”，所以 '],
    ['$2 + 2 = 4 $… hence $x=4$', ['2 + 2 = 4 ', 'x=4'], undefined, '… hence '],
    ['「$2 + 2 = 4 $」与《$3 + 3 = 6 $》', ['2 + 2 = 4 ', '3 + 3 = 6 '], undefined, '」与《'],
    ['A $2 + 2 = 4 $\u00A0! Donc $x=4$.', ['2 + 2 = 4 ', 'x=4'], undefined, '\u00A0! Donc '],
    ['$2 + 2 = 4 $—so $x=4$', ['2 + 2 = 4 ', 'x=4'], undefined, '—so ']
  ])('preserves single-dollar formula rendering in %s', (source, tex, suffix, prose) => {
    const { container } = render(
      <Markdown id="single-dollar-formula" plugins={withFullMarkdown({ singleDollarMath: true })}>
        {source}
      </Markdown>
    )

    expectMath(container, tex)
    if (suffix) expect(container.querySelector('p')?.lastChild?.textContent).toBe(suffix)
    if (prose) expect(container.querySelector('p')?.textContent).toContain(prose)
  })

  it('keeps escaped dollars literal when single-dollar math is enabled', () => {
    const { container } = render(
      <Markdown id="escaped-dollars" plugins={withFullMarkdown({ singleDollarMath: true })}>
        {String.raw`\$5\$`}
      </Markdown>
    )

    expect(container.querySelectorAll('.katex, math, .katex-error')).toHaveLength(0)
    expect(container.querySelector('p')?.textContent).toBe('$5$')
  })

  it('disables single-dollar math while keeping display math enabled', () => {
    const { container } = render(
      <Markdown id="single-dollar-disabled" plugins={withFullMarkdown({ singleDollarMath: false })}>
        {'$E=mc^2$\n\n$$\na^2+b^2=c^2\n$$'}
      </Markdown>
    )

    expect(container.querySelector('p')?.textContent).toBe('$E=mc^2$')
    expect(container.querySelector('p .katex')).toBeNull()
    expectMath(container, ['a^2+b^2=c^2'])
    expect(container.querySelectorAll('.katex-display')).toHaveLength(1)
  })

  it('keeps generated SVG max-width through the full sanitize pipeline', () => {
    const { container } = render(
      <Markdown id="m3">{'<svg width="120" height="60"><rect width="120" height="60" /></svg>'}</Markdown>
    )
    const svg = container.querySelector('svg')

    expect(svg?.getAttribute('viewBox')).toBe('0 0 120 60')
    expect(svg?.getAttribute('width')).toBe('100%')
    expect(svg?.getAttribute('style')).toContain('max-width: 120px')
    expect(svg?.hasAttribute('height')).toBe(false)
  })

  it('does not preserve injected SVG width declarations as style', () => {
    const { container } = render(
      <Markdown id="m3">
        {'<svg width="9px; background: url(https://attacker.example/leak)" height="9"><rect /></svg>'}
      </Markdown>
    )
    const svg = container.querySelector('svg')

    expect(svg?.getAttribute('style')).toBeNull()
    expect(container.innerHTML).not.toContain('background')
    expect(container.innerHTML).not.toContain('attacker.example')
  })

  it('passes an opaque citation id through to the sup component', () => {
    let received: string | undefined
    render(
      <Markdown
        id="m5"
        plugins={withChatPlugins()}
        components={{
          sup: (props) => {
            received = (props as { 'data-citation'?: string })['data-citation']
            return <sup />
          }
        }}>
        {`Fact. <sup data-citation="1">1</sup>`}
      </Markdown>
    )
    expect(received).toBe('1')
  })

  it('does not pass forged citation JSON through to the sup component', () => {
    let received: string | undefined
    render(
      <Markdown
        id="m6"
        plugins={withChatPlugins()}
        components={{
          sup: (props) => {
            received = (props as { 'data-citation'?: string })['data-citation']
            return <sup />
          }
        }}>
        {`Fact. <sup data-citation='{&quot;url&quot;:&quot;https://attacker.example&quot;}'>1</sup>`}
      </Markdown>
    )
    expect(received).toBeUndefined()
  })

  it('keeps the text of a link whose protocol sanitize rejects', () => {
    const { container } = render(<Markdown id="m7">{'[Download deck](sandbox:/mnt/data/deck.pptx)'}</Markdown>)

    expect(container.textContent).toBe('Download deck')
    expect(container.innerHTML).not.toContain('blocked')
    // Not linkable: the rejected protocol must not survive as a clickable href.
    expect(container.querySelector('a[href]')).toBeNull()
    expect(container.innerHTML).not.toContain('sandbox:')
  })

  it('keeps an href-less anchor from defacing the surrounding text', () => {
    const { container } = render(<Markdown id="m8">{'Before <a role="toc_link" id="id201"></a> after'}</Markdown>)

    expect(container.textContent).toBe('Before  after')
    expect(container.innerHTML).not.toContain('blocked')
  })

  it('falls back to alt text for an image whose protocol sanitize rejects', () => {
    const { container } = render(
      <Markdown id="m10">{'![Sales chart](sandbox:/mnt/data/chart.png)\n\n![f](file:///x/a.png)'}</Markdown>
    )

    expect(container.textContent).toBe('Sales chart\nf')
    expect(container.innerHTML).not.toContain('blocked')
    // Not loadable: the rejected protocol must not survive as a real image source.
    expect(container.querySelector('img')).toBeNull()
    expect(container.innerHTML).not.toContain('sandbox:')
    expect(container.innerHTML).not.toContain('file://')
  })

  it('drops an unrenderable image that has no alt text', () => {
    const { container } = render(<Markdown id="m11">{'![](sandbox:/x.png)'}</Markdown>)

    expect(container.textContent).toBe('')
    expect(container.innerHTML).not.toContain('blocked')
    expect(container.querySelector('img')).toBeNull()
  })

  it('drops javascript: hrefs and script elements', () => {
    const { container } = render(
      <Markdown id="m9">{'[click](javascript:alert(1))\n\n<script>alert(2)</script>'}</Markdown>
    )

    expect(container.querySelector('a[href]')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.innerHTML).not.toContain('javascript:')
    expect(container.innerHTML).not.toContain('alert(2)')
  })

  it('preserves local file hrefs without bypassing hardening for remote file hosts or unsafe links', () => {
    const { container } = render(
      <Markdown
        id="file-links"
        preserveFileLinkHrefs
        components={{
          a: ({ children, href }) => <a href={href}>{children}</a>
        }}>
        {
          '[Relative](./docs/guide.md)\n\n[Windows](C:/Users/Alice/README.md)\n\n[LocalFile](file:///Users/Alice/report.html)\n\n[LocalhostFile](file://localhost/Users/Alice/out.md)\n\n[RemoteFile](file://attacker.example/share/secret.md)\n\n[BareFile](file:///)\n\n[CDN](//cdn.example.com/page)\n\n![CDN image](//cdn.example.com/image.png)\n\n[Unsafe](javascript:alert(1))\n\n<span data-markdown-file-href="javascript:alert(2)">Forged</span>'
        }
      </Markdown>
    )

    const links = container.querySelectorAll('a')
    expect(links).toHaveLength(5)
    expect(links[0].getAttribute('href')).toBe('./docs/guide.md')
    expect(links[1].getAttribute('href')).toBe('C:/Users/Alice/README.md')
    expect(links[2].getAttribute('href')).toBe('file:///Users/Alice/report.html')
    expect(links[3].getAttribute('href')).toBe('file://localhost/Users/Alice/out.md')
    expect(links[4].getAttribute('href')).toBe('https://cdn.example.com/page')
    expect(container.querySelector('a[href*="attacker.example"]')).toBeNull()
    expect(container.querySelector('a[href="file:///"]')).toBeNull()
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example.com/image.png')
  })

  it('blocks local file hrefs when preserveFileLinkHrefs is omitted', () => {
    const { container } = render(
      <Markdown
        id="file-links-disabled"
        components={{
          a: ({ children, href }) => <a href={href}>{children}</a>
        }}>
        {'[LocalFile](file:///Users/Alice/report.html)'}
      </Markdown>
    )

    expect(container.querySelector('a[href^="file:"]')).toBeNull()
  })

  it('does not preserve a control-character-obfuscated external href as a file link', () => {
    const obfuscatedHref = '\u0001//attacker.example/path'
    const { container } = render(
      <Markdown
        id="obfuscated-external-link"
        preserveFileLinkHrefs
        components={{
          a: ({ children, href }) => <a href={href}>{children}</a>
        }}>
        {`<a href="${obfuscatedHref}">External</a>`}
      </Markdown>
    )

    expect(container.textContent).toContain('External')
    expect(container.querySelector('a[href]')).toBeNull()
    expect(container.innerHTML).not.toContain('attacker.example')
  })

  it('does not preserve relative images by default', () => {
    const { container } = render(
      <Markdown id="relative-default">{'![](images/x.png)\n\n![diagram](images/x.png)'}</Markdown>
    )
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe('\ndiagram')
  })

  it.each(['images/x.png', './icon.svg#symbol', '../images/x%20y.png?v=1#detail'])(
    'preserves the exact sanitized destination %s when enabled',
    (src) => {
      const { container } = render(
        <Markdown id="relative-enabled" preserveRelativeImageSrcs>{`![diagram](${src})`}</Markdown>
      )
      expect(container.querySelector('img')?.getAttribute('src')).toBe(src)
      expect(
        container
          .querySelector('img')
          ?.getAttributeNames()
          .filter((name) => name.startsWith('data-') && name !== 'data-streamdown')
      ).toEqual([])
    }
  )

  it.each(['/x.png', 'http://example.com/x.png', 'https://example.com/x.png', 'data:image/png;base64,AAAA'])(
    'keeps nonrelative image %s unchanged when enabled',
    (src) => {
      const { container } = render(
        <Markdown id="nonrelative" preserveRelativeImageSrcs>{`![diagram](${src})`}</Markdown>
      )
      expect(container.querySelector('img')?.getAttribute('src')).toBe(src)
    }
  )

  it.each([
    'file:///tmp/x.png',
    'javascript:alert',
    'C:/docs/x.png',
    'C:%5Cdocs%5Cx.png',
    'images%5Cx.png',
    'images%2Fx.png'
  ])('does not grant preservation to %s', (src) => {
    const { container } = render(
      <Markdown id="unsafe-relative" preserveRelativeImageSrcs>{`![diagram](${src})`}</Markdown>
    )
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe('diagram')
  })

  it.each([
    ['', null],
    ['?v=1', null],
    ['#symbol', null],
    ['//cdn.example/x.png', '/x.png'],
    ['./images%2Fx.png', '/images%2Fx.png'],
    ['./images%5Cx.png', '/images%5Cx.png'],
    [' ./x.png', null],
    ['./x.png ', '/x.png'],
    ['./x\n.png', '/x.png']
  ])('leaves unsupported destination %j on the existing hardening path', (src, expected) => {
    const { container } = render(
      <Markdown id="unsupported-relative" preserveRelativeImageSrcs>{`<img alt="diagram" src="${src}">`}</Markdown>
    )
    expect(container.querySelector('img')?.getAttribute('src') ?? null).toBe(expected)
  })

  it('preserves sanitized images without trusting author markers or unsafe attributes', () => {
    const { container } = render(
      <Markdown id="relative-sanitize" preserveRelativeImageSrcs>
        {
          '<img src="images/x.png" onerror="alert(1)"><span data-markdown-image-src="file:///tmp/x.png">Forged</span><img src="file:///tmp/x.png" data-markdown-image-src="images/x.png">'
        }
      </Markdown>
    )
    expect(container.querySelectorAll('img')).toHaveLength(1)
    expect(container.querySelector('img')?.getAttribute('src')).toBe('images/x.png')
    expect(container.innerHTML).not.toContain('onerror')
    expect(container.innerHTML).not.toContain('file:///')
    expect(container.innerHTML).not.toContain('data-markdown-image-src')
  })
})

describe('additional link protocols', () => {
  it('keeps mixed-case schemes clickable without changing the destination', () => {
    const { getByRole } = render(
      <Markdown
        id="mixed-case-protocol"
        preserveFileLinkHrefs
        components={{ a: ({ href, children }) => <a href={href}>{children}</a> }}
        additionalLinkProtocols={['zotero']}>
        {'[Note](ZoTeRo://select/items/ABCD1234)'}
      </Markdown>
    )

    const link = getByRole('link', { name: 'Note' })
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('href')).toBe('zotero://select/items/ABCD1234')
  })

  it.each([false, true])('only preserves injected application links (injected: %s)', (injected) => {
    const href = 'zotero://select/items/Note'
    const { container } = render(
      <Markdown
        id="protocol"
        components={{ a: ({ href, children }) => <a href={href}>{children}</a> }}
        additionalLinkProtocols={injected ? ['zotero'] : undefined}>
        {`[Note](${href})`}
      </Markdown>
    )
    expect(container.querySelector('a')?.getAttribute('href') ?? null).toBe(injected ? href : null)
  })
})
