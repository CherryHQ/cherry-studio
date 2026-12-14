// @vitest-environment jsdom

/**
 * Smoke tests for the static `<Markdown>` component. Confirms the rehype
 * pipeline composes correctly (headings get the prefixed id, sanitize lets
 * `<sup data-citation>` through, code blocks render).
 */

import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Markdown } from '../markdown'
import { withChatPlugins, withFullMarkdown } from '../mermaid-presets'

describe('Markdown (static)', () => {
  it('keeps SVG color() paint and strips external paint URLs by default', () => {
    const { container } = render(
      <Markdown id="svg-color-default">
        {`<svg><rect fill="color(display-p3 1 0 0)" stroke="color(srgb 0.2 0.4 0.6 / 0.5)" /><rect fill="url(file:///outside/a.svg#g)" /></svg>`}
      </Markdown>
    )

    expect(container.querySelector('rect[fill="color(display-p3 1 0 0)"]')).not.toBeNull()
    expect(container.querySelector('rect[stroke="color(srgb 0.2 0.4 0.6 / 0.5)"]')).not.toBeNull()
    expect(container.innerHTML).not.toContain('outside')
    expect(container.innerHTML).not.toContain('file:///')
  })

  it('keeps URL-free SVG clip-path, filter, and calc() colors while stripping external URLs by default', () => {
    const { container } = render(
      <Markdown id="svg-css-functions-default">
        {`<svg><rect clip-path="inset(10%)" filter="blur(4px)" fill="color(srgb calc(0.2 + 0.3) 0.4 0.6)" /><rect clip-path="circle(50%)" filter="drop-shadow(0 2px 4px rgba(0, 0, 0, 0.25))" /><rect clip-path="url(http://attacker.example/c.svg#c)" filter="url(data:image/svg+xml,<svg/>)" fill="url(file:///outside/a.svg#g)" /></svg>`}
      </Markdown>
    )

    expect(container.querySelector('rect[clip-path="inset(10%)"][filter="blur(4px)"]')).not.toBeNull()
    expect(container.querySelector('rect[fill]')?.getAttribute('fill')).toBe('color(srgb calc(0.2 + 0.3) 0.4 0.6)')
    expect(container.querySelector('rect[clip-path="circle(50%)"]')).not.toBeNull()
    expect(container.querySelector('rect[filter="drop-shadow(0 2px 4px rgba(0, 0, 0, 0.25))"]')).not.toBeNull()
    expect(container.innerHTML).not.toContain('attacker.example')
    expect(container.innerHTML).not.toContain('file:///')
    expect(container.innerHTML).not.toContain('data:image/svg+xml')
  })

  it('preserves valid http(s) picture source srcset while stripping disallowed attributes by default', () => {
    const { container } = render(
      <Markdown id="picture-web-default">
        {
          '<picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.avif 1x, https://example.com/dark@2x.avif 2x" /><source srcset="https://example.com/chart.webp?crop=400,,160 1x" /><source srcset="file:///outside/secret.png 1x" /><source srcset="./local.webp 1x" /><source srcset="https://example.com/ok.webp 1x, file:///outside/mixed.png 2x" /><source srcset="https://a/p,,file:///etc/passwd" /><source srcset="https://a/p,,javascript:x" /><img src="https://example.com/fallback.png" alt="diagram" /></picture>'
        }
      </Markdown>
    )

    expect(container.querySelector('source[media="(prefers-color-scheme: dark)"]')?.getAttribute('srcset')).toBe(
      'https://example.com/dark.avif 1x, https://example.com/dark@2x.avif 2x'
    )
    expect.soft(container.innerHTML).not.toContain('/etc/passwd')
    expect.soft(container.innerHTML).not.toContain('javascript:')
    expect(container.querySelectorAll('source[srcset]')).toHaveLength(2)
    expect(container.querySelector('source[srcset="https://example.com/chart.webp?crop=400,,160 1x"]')).not.toBeNull()
    expect(container.innerHTML).not.toContain('file:///')
    expect(container.innerHTML).not.toContain('outside')
    expect(container.innerHTML).not.toContain('./local.webp')
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.com/fallback.png')
  })

  it('keeps SVG color-mix() paint while stripping URL payloads by default', () => {
    const { container } = render(
      <Markdown id="svg-color-mix-default">
        {
          '<svg><rect fill="color-mix(in srgb, red 50%, blue)" stroke="light-dark(#fff, #000)" /><rect fill="color-mix(in srgb, url(file:///outside/a.svg#g), blue)" /><rect fill="color-mix(in srgb, color-mix(in srgb, red, blue), white)" /><rect fill="color-mix(in srgb, color-mix(in srgb, url(file:///outside/b.svg#g), red), white)" /></svg>'
        }
      </Markdown>
    )

    expect(
      container.querySelector('rect[fill="color-mix(in srgb, red 50%, blue)"][stroke="light-dark(#fff, #000)"]')
    ).not.toBeNull()
    expect(
      container.querySelector('rect[fill="color-mix(in srgb, color-mix(in srgb, red, blue), white)"]')
    ).not.toBeNull()
    expect(container.innerHTML).not.toContain('outside')
    expect(container.innerHTML).not.toContain('file:///')
  })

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

describe('Markdown local image opt-in', () => {
  it.each([
    ['C:/ws/a.png', 'C:/ws/a.png'],
    [String.raw`C:\ws\a.png`, 'C:%5Cws%5Ca.png'],
    ['file:///tmp/a.png', 'file:///tmp/a.png'],
    ['file://localhost/tmp/a.png', 'file://localhost/tmp/a.png'],
    ['/tmp/a.png', '/tmp/a.png'],
    ['./a.png', './a.png'],
    ['./icon.svg#symbol', './icon.svg#symbol'],
    [String.raw`images\a.png`, 'images%5Ca.png']
  ])('preserves %s for the opted-in image renderer', (source, expected) => {
    const { container } = render(<Markdown id="local-image" preserveLocalImageSrcs>{`![diagram](${source})`}</Markdown>)
    expect(container.querySelector('img')?.getAttribute('src')).toBe(expected)
  })

  it('sanitizes image attributes before restoring the source', () => {
    const { container } = render(
      <Markdown id="local-html" preserveLocalImageSrcs>
        {'<img src="file:///tmp/a.png" alt="chart" onerror="alert(1)" />'}
      </Markdown>
    )
    const image = container.querySelector('img')
    expect(image?.getAttribute('src')).toBe('file:///tmp/a.png')
    expect(image?.hasAttribute('onerror')).toBe(false)
    expect(image?.getAttributeNames().filter((name) => name.startsWith('data-') && name !== 'data-streamdown')).toEqual(
      []
    )
  })

  it('strips responsive image sources and restores the local fallback image', () => {
    const { container } = render(
      <Markdown id="picture-local" preserveLocalImageSrcs>
        {
          '<picture><source srcset="file:///outside/secret.png 1x, file:///outside/secret2.png 2x" /><img src="./chart.png" srcset="file:///outside/img.png 2x" alt="chart" /></picture>'
        }
      </Markdown>
    )

    expect(container.querySelector('source[srcset]')).toBeNull()
    expect(container.querySelector('img[srcset]')).toBeNull()
    expect(container.innerHTML).not.toContain('file:///outside')
    expect(container.querySelector('img')?.getAttribute('src')).toBe('./chart.png')
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('chart')
  })

  it('keeps valid web source srcset alongside a local fallback while stripping local or mixed source srcset', () => {
    const { container } = render(
      <Markdown id="picture-local-and-web" preserveLocalImageSrcs>
        {
          '<picture><source srcset="file:///outside/secret.png 1x" /><source srcset="./escape.webp 1x" /><source srcset="https://example.com/hero.webp 1x" /><img src="./chart.png" alt="chart" /></picture>'
        }
      </Markdown>
    )

    const sources = container.querySelectorAll('source[srcset]')
    expect(sources).toHaveLength(1)
    expect(sources[0].getAttribute('srcset')).toBe('https://example.com/hero.webp 1x')
    expect(container.innerHTML).not.toContain('file:///outside')
    expect(container.innerHTML).not.toContain('./escape.webp')
    expect(container.querySelector('img')?.getAttribute('src')).toBe('./chart.png')
  })

  it('strips external SVG resource attributes and preserves document references in local image mode', () => {
    const { container } = render(
      <Markdown id="svg-local" preserveLocalImageSrcs>
        {`<svg><defs><linearGradient id="g" /><clipPath id="c" /><symbol id="icon" /></defs>
<rect fill="url(#g)" clip-path="url(#c)" /><use href="#icon" />
<rect fill="url(file:///outside/a.svg#g)" mask="url(../outside.svg#m)" filter="url(https://attacker.example/f.svg#f)" />
<use href="../outside.svg#icon" xlink:href="https://attacker.example/s.svg#icon" /></svg>`}
      </Markdown>
    )

    expect(container.querySelector('[mask]')).toBeNull()
    expect(container.querySelector('[filter]')).toBeNull()
    expect(container.innerHTML).not.toContain('outside')
    expect(container.innerHTML).not.toContain('attacker.example')
    expect(container.querySelector('rect[fill="url(#user-content-g)"]')).not.toBeNull()
    expect(container.querySelector('rect[clip-path="url(#user-content-c)"]')).not.toBeNull()
    expect(container.querySelector('use[href="#user-content-icon"]')).not.toBeNull()
    expect(container.querySelectorAll('use[href]')).toHaveLength(1)
  })

  it.each([
    ['file://attacker.example/secret.png', '', 'file://attacker.example/secret.png'],
    ['file:///', '', 'file:///'],
    [String.raw`\\server\share\a.png`, '', '%5Cserver%5Cshare%5Ca.png'],
    [String.raw`\\\\server\share\a.png`, '', '%5C%5Cserver%5Cshare%5Ca.png'],
    ['C:relative.png', '', 'C:relative.png'],
    ['C:relative.png', 'Diagram', 'Diagram']
  ])('degrades the refused file reference %s to text', (src, alt, expected) => {
    const { container } = render(<Markdown id="refused-image" preserveLocalImageSrcs>{`![${alt}](${src})`}</Markdown>)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe(expected)
  })

  it.each(['javascript:alert(1)', 'sandbox:/x.png', 'cherry-media://session-image/s1?path=a.png'])(
    'drops unsafe or unsupported empty-alt source %s',
    (src) => {
      const { container } = render(<Markdown id="unsafe-image" preserveLocalImageSrcs>{`![](${src})`}</Markdown>)
      expect(container.querySelector('img')).toBeNull()
      expect(container.textContent).toBe('')
    }
  )

  it.each([
    ['//cdn.example.com/a.png', 'https://cdn.example.com/a.png'],
    ['https://example.com/a.png', 'https://example.com/a.png'],
    ['http://example.com/a.png', 'http://example.com/a.png'],
    ['data:image/png;base64,AAAA', 'data:image/png;base64,AAAA']
  ])('keeps normal image handling for %s', (src, expected) => {
    const { container } = render(
      <Markdown id="web-image" preserveLocalImageSrcs preserveFileLinkHrefs>{`![](${src})`}</Markdown>
    )
    expect(container.querySelector('img')?.getAttribute('src')).toBe(expected)
  })

  it.each([false, true])('blocks absolute file sources without the local opt-in (relative opt-in = %s)', (relative) => {
    const { container } = render(
      <Markdown id="disabled-local-image" preserveRelativeImageSrcs={relative}>
        {String.raw`![](file:///tmp/a.png) ![](C:/ws/a.png) ![](C:\ws\a.png)`}
      </Markdown>
    )
    expect(container.querySelector('img')).toBeNull()
  })
})
