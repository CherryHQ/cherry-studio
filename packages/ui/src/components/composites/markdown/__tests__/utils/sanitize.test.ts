import type { Element, Root } from 'hast'
import rehypeParse from 'rehype-parse'
import rehypeStringify from 'rehype-stringify'
import { defaultRehypePlugins } from 'streamdown'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'

import { createMarkdownSanitizeSchema, rehypePrefixSvgReferences } from '../..'
import { rehypeNormalizeLinkScheme } from '../../utils/normalize-link-scheme'

describe('link scheme normalization before sanitize', () => {
  it.each([
    ['ZOTERO://select/items/ABCD1234', 'zotero://select/items/ABCD1234'],
    ['Obsidian://open?vault=My%20Vault&file=Note', 'obsidian://open?vault=My%20Vault&file=Note'],
    ['SIYUAN://blocks/20210101000000-abcdefg', 'siyuan://blocks/20210101000000-abcdefg'],
    ['/foo/Bar', '/foo/Bar'],
    ['#Anchor', '#Anchor'],
    ['mailto:Foo@Bar.com', 'mailto:Foo@Bar.com'],
    ['MAILTO:Foo@Bar.com', 'mailto:Foo@Bar.com']
  ])('preserves the destination of %s, changing only its scheme', async (href, expected) => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const pipeline = unified()
      .use(rehypeParse, { fragment: true })
      .use(rehypeNormalizeLinkScheme)
      .use(sanitizeFn, createMarkdownSanitizeSchema(schema, ['zotero', 'obsidian', 'siyuan']))
    const tree = (await pipeline.run(pipeline.parse(`<a href="${href}">Note</a>`))) as Root

    expect((tree.children[0] as Element).properties.href).toBe(expected)
  })

  it.each(['DATA:text/html;base64,xxx', 'JAVASCRIPT:alert(1)'])(
    'still strips the dangerous href %s after normalization',
    async (href) => {
      const { sanitize } = defaultRehypePlugins as Record<string, any>
      const [sanitizeFn, schema] = sanitize
      const output = String(
        await unified()
          .use(rehypeParse, { fragment: true })
          .use(rehypeNormalizeLinkScheme)
          .use(sanitizeFn, createMarkdownSanitizeSchema(schema, ['zotero', 'obsidian', 'siyuan']))
          .use(rehypeStringify)
          .process(`<a href="${href}">Note</a>`)
      )

      expect(output).toBe('<a>Note</a>')
    }
  )

  it.each(['xlinkHref', 'xLinkHref'])('normalizes SVG href and %s without rewriting other content', (property) => {
    const tree: Root = {
      type: 'root',
      children: [
        {
          type: 'element',
          tagName: 'use',
          properties: {
            href: 'HTTPS://example.com/Icon%2FPath#Anchor',
            [property]: 'HTTPS://example.com/Icon%2FPath#Anchor',
            title: 'HTTPS://Keep'
          },
          children: []
        },
        { type: 'element', tagName: 'img', properties: { src: 'HTTPS://example.com/Image.png' }, children: [] },
        { type: 'text', value: 'HTTPS://Keep' }
      ]
    }

    rehypeNormalizeLinkScheme()(tree)

    expect((tree.children[0] as Element).properties).toEqual({
      href: 'https://example.com/Icon%2FPath#Anchor',
      [property]: 'https://example.com/Icon%2FPath#Anchor',
      title: 'HTTPS://Keep'
    })
    expect((tree.children[1] as Element).properties.src).toBe('HTTPS://example.com/Image.png')
    expect(tree.children[2]).toEqual({ type: 'text', value: 'HTTPS://Keep' })
  })
})

describe('Markdown sanitize schema', () => {
  it('preserves common SVG content required for gradients and clipping', async () => {
    const { sanitize, harden } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const [hardenFn, hardenOptions] = harden
    const html = `
      <svg width="100" height="50" viewBox="0 0 100 50">
        <defs>
          <linearGradient id="g" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="red" />
            <stop offset="100%" stop-color="blue" />
          </linearGradient>
          <clipPath id="clip">
            <ellipse cx="50" cy="25" rx="40" ry="20" />
          </clipPath>
        </defs>
        <ellipse cx="50" cy="25" rx="40" ry="20" fill="url(#g)" clip-path="url(#clip)" />
      </svg>
    `

    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypePrefixSvgReferences, schema.clobberPrefix)
        .use(hardenFn, hardenOptions)
        .use(rehypeStringify)
        .process(html)
    )

    expect(output).toContain('<linearGradient id="user-content-g" gradientUnits="userSpaceOnUse">')
    expect(output).toContain('<stop offset="0%" stop-color="red">')
    expect(output).toContain('<clipPath id="user-content-clip">')
    expect(output).toContain('<ellipse cx="50" cy="25" rx="40" ry="20">')
    expect(output).toContain('fill="url(#user-content-g)"')
    expect(output).toContain('clip-path="url(#user-content-clip)"')
  })

  it('keeps the default clobber prefix for non-SVG ids', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize

    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process('<h1 id="location">Title</h1>')
    )

    expect(output).toContain('<h1 id="user-content-location">Title</h1>')
  })

  it('strips raw style elements and SVG inline style attributes from untrusted markdown html', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize

    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process(
          [
            '<style>*{background:url("https://attacker.example/leak")}</style>',
            '<svg><rect width="10" height="10" style="background:url(https://attacker.example/svg-leak)"></rect></svg>',
            '<p>Safe</p>'
          ].join('')
        )
    )

    expect(output).toContain('<p>Safe</p>')
    expect(output).not.toContain('<style>')
    expect(output).not.toContain('style=')
    expect(output).not.toContain('attacker.example')
  })

  it('filters unsafe SVG link protocols while preserving fragment references', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize

    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process(
          '<svg><use href="#icon" xlink:href="#icon"></use><a href="javascript:alert(1)" xlink:href="javascript:alert(2)"></a></svg>'
        )
    )

    expect(output).toContain('href="#icon"')
    expect(output).toContain('xlink:href="#icon"')
    expect(output).not.toContain('javascript:')
  })

  it('preserves composer token placeholders without allowing unsafe span attributes', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize

    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process('<span data-composer-token-index="0" data-composer-token-block="block-1" onclick="alert(1)"></span>')
    )

    expect(output).toContain('<span data-composer-token-index="0" data-composer-token-block="block-1"></span>')
    expect(output).not.toContain('onclick')
  })

  it('keeps preview-safe semantic HTML', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize

    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process(
          [
            '<mark>Important</mark>',
            '<u>Underline</u><small>Small</small>',
            '<progress value="72" max="100">72%</progress>',
            '<iframe src="https://example.com/embed"></iframe>'
          ].join('')
        )
    )

    expect(output).toContain('<mark>Important</mark>')
    expect(output).toContain('<u>Underline</u><small>Small</small>')
    expect(output).toContain('<progress value="72" max="100">72%</progress>')
    expect(output).not.toContain('iframe')
  })

  it('keeps color-only span styles and strips unsafe declarations', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize

    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process(
          [
            '<span style="color: #ef4444">Red</span>',
            '<span style="background-color: rgb(254, 226, 226)">Tint</span>',
            '<span style="color: red; background: url(https://attacker.example/leak)">Unsafe</span>'
          ].join('')
        )
    )

    expect(output).toContain('<span style="color: #ef4444">Red</span>')
    expect(output).toContain('<span style="background-color: rgb(254, 226, 226)">Tint</span>')
    expect(output).toContain('<span>Unsafe</span>')
    expect(output).not.toContain('attacker.example')
  })

  it('keeps schemeless workspace file links through sanitize while blocking file:/drive/unsafe protocols', async () => {
    // This exercises the sanitize schema in isolation. The production pipeline also runs
    // hardening, with local hrefs temporarily preserved around both security plugins.
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const run = (html: string) =>
      unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process(html)
        .then(String)

    // Relative + POSIX-absolute workspace file links survive sanitize unchanged —
    // this is exactly what the markdown file-link (open-in-preview) feature relies on.
    expect(await run('<a href="./README.md">x</a>')).toContain('href="./README.md"')
    expect(await run('<a href=".agents/skills/gh-create-pr/SKILL.md">x</a>')).toContain(
      'href=".agents/skills/gh-create-pr/SKILL.md"'
    )
    expect(await run('<a href="/Users/alice/notes.md">x</a>')).toContain('href="/Users/alice/notes.md"')
    // In this isolated sanitize pass, drive paths (`c:`), file: URLs and unsafe protocols
    // are dropped. The production pipeline preserves supported drive paths around sanitization.
    expect(await run('<a href="C:/Users/Alice/README.md">x</a>')).not.toContain('C:/Users')
    expect(await run('<a href="file:///C:/Users/x.md">x</a>')).not.toContain('file:///C:/Users/x.md')
    expect(await run('<a href="javascript:alert(1)">x</a>')).not.toContain('javascript:')
  })

  it('keeps only opaque numeric citation ids', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process('<sup data-citation="2">2</sup><sup data-citation=\'{"url":"https://attacker.example"}\'>3</sup>')
    )

    expect(output).toContain('<sup data-citation="2">2</sup>')
    expect(output).toContain('<sup>3</sup>')
    expect(output).not.toContain('attacker.example')
  })

  it('keeps only the fixed classes emitted by GitHub alerts', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process(
          '<div class="markdown-alert markdown-alert-note injected"><p class="markdown-alert-title injected">Title</p></div>'
        )
    )

    expect(output).toContain('class="markdown-alert markdown-alert-note"')
    expect(output).toContain('class="markdown-alert-title"')
    expect(output).not.toContain('injected')
  })

  it('strips responsive image sources and keeps the fallback image', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypeStringify)
        .process(
          '<picture><source srcset="file:///outside/secret.png 1x, https://attacker.example/s.png 2x" /><img src="https://example.com/ok.png" srcset="file:///outside/img.png 1x" alt="ok" /></picture>'
        )
    )

    expect(output).not.toContain('srcset')
    expect(output).not.toContain('file:///outside')
    expect(output).not.toContain('attacker.example')
    expect(output).toContain('src="https://example.com/ok.png"')
  })

  it('preserves validated http(s) source srcset attributes and strips any invalid candidate', async () => {
    const { sanitize } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const pipeline = unified()
      .use(rehypeParse, { fragment: true })
      .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
      .use(rehypeStringify)
    const validValues = [
      'https://example.com/dark.avif 1x, https://example.com/dark@2x.avif 2x',
      'https://a/p 1x, https://b/q 2x',
      'http://example.com/a-480.webp 480w, HTTPS://example.com/a-800.webp 800w',
      'https://res.cloudinary.com/demo/image/upload/w_400,c_scale/sample.jpg 1x, https://res.cloudinary.com/demo/image/upload/w_800,c_scale/sample.jpg 2x',
      'https://example.com/sci.webp 1e0x, https://example.com/sci2.webp 1.5E+0x, https://example.com:8443/p.webp .5x',
      'https://example.com/chart.webp?crop=400,,160 1x',
      'https://example.com/chart.webp?crop=400,,,160 1x, https://example.com/chart.webp?crop=800,,320 2x'
    ]
    const sources = validValues.map(
      (value, index) => `<source${index === 0 ? ' media="(prefers-color-scheme: dark)"' : ''} srcset="${value}">`
    )
    const output = String(
      await pipeline.process(
        `<picture>${sources.join('')}<source srcset="file:///outside/secret.png 1x"><img src="https://example.com/fallback.png" alt="ok"></picture>`
      )
    )
    for (const value of validValues) {
      expect(output).toContain(`srcset="${value}"`)
    }
    expect(output).toContain('media="(prefers-color-scheme: dark)"')
    expect(output).toContain('<source><img src="https://example.com/fallback.png" alt="ok">')
    expect(output).not.toContain('file:///outside')

    const invalidValues = [
      'http\u017f://example.com/a.webp 1x',
      'https://example.com/ok.webp 1x, http\u017f://example.com/bad.webp 2x',
      'https://example.com:invalid/a.webp 1x',
      'https://example.com:65536/a.webp 1x',
      'https://example.com:/a.webp 1x',
      'https://example.com/ok.webp 0w',
      'https://example.com/ok.webp 0x',
      'https://example.com/ok.webp 0e0x',
      'https://example.com/ok.webp 1X',
      'file:///outside/secret.png 1x',
      'file://localhost/outside/secret.png 1x',
      './chart.png 1x',
      'images/chart.png 1x',
      '../outside/chart.png 1x',
      '/outside/chart.png 1x',
      '//cdn.example.com/a.webp 1x',
      'javascript:alert(1) 1x',
      'data:image/png;base64,AAAA 1x',
      'blob:file:///uuid 1x',
      'cherry-media://x 1x',
      'C:/ws/a.png 1x',
      '\\\\server\\share\\a.png 1x',
      'https://example.com/ok.webp 1x, file:///outside/secret.png 2x',
      'https://example.com/ok.webp 1x,file:///outside/secret.png 2x',
      'https://example.com/ok.webp, file:///outside/secret.png',
      'https://example.com/ok.webp ,file:///outside/secret.png',
      'https://example.com,file:///outside/secret.png',
      'https://example.com/ok.webp 1x, ./local.png 2x',
      'https://example.com/ok.webp\u00a01x, file:///outside/secret.png',
      'https://example.com/ok.webp (1x), file:///outside/secret.png',
      'https://',
      'https:///etc/passwd',
      'https://user@example.com/ok.webp 1x',
      'https://example.com/chart.webp?crop=400,, 1x',
      'https://example.com/chart.webp?crop=400,,',
      'https://example.com/chart.webp?crop=400,,160 1x, file:///outside/secret.png 2x',
      'https://example.com/ok.webp,, file:///outside/secret.png',
      'https://a/p,,file:///etc/passwd',
      'https://a/p,,javascript:x',
      'https://a/p,file:///etc/passwd',
      'https://a/p,javascript:x'
    ]
    for (const value of invalidValues) {
      const output = String(await pipeline.process(`<picture><source srcset="${value}"></picture>`))
      expect.soft(output, value).not.toContain('srcset')
    }
  })

  it('strips external SVG resource attributes and keeps document references and paint', async () => {
    const { sanitize, harden } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const [hardenFn, hardenOptions] = harden
    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypePrefixSvgReferences, schema.clobberPrefix)
        .use(hardenFn, hardenOptions)
        .use(rehypeStringify).process(`
          <svg>
            <defs><linearGradient id="g" /><clipPath id="c" /><symbol id="icon" /></defs>
            <rect fill="url(#g)" stroke="#123456" clip-path="url(#c)" mask="none" filter="none" />
            <rect fill="color(display-p3 1 0 0)" stroke="color(srgb 0.2 0.4 0.6 / 0.5)" />
            <rect fill="color(url(file:///outside/c.svg#c))" />
            <use href="#icon" xlink:href="#icon" />
            <rect fill="url(file:///outside/g.svg#g)" stroke="url(../outside.svg#s)"
              clip-path="url(https://attacker.example/c.svg#c)" mask="url(../outside.svg#m)"
              filter="url(file:///outside/f.svg#f)" marker-start="url(../ms.svg#a)"
              marker-mid="url(https://attacker.example/mm.svg#b)" marker-end="url(file:///outside/me.svg#c)" />
            <use href="../outside.svg#icon" xlink:href="https://attacker.example/s.svg#icon" />
            <use href="file:///outside/s.svg#icon" />
          </svg>
        `)
    )

    expect(output).toContain('fill="url(#user-content-g)"')
    expect(output).toContain('stroke="#123456"')
    expect(output).toContain('fill="color(display-p3 1 0 0)"')
    expect(output).toContain('stroke="color(srgb 0.2 0.4 0.6 / 0.5)"')
    expect(output).toContain('clip-path="url(#user-content-c)"')
    expect(output).toContain('mask="none"')
    expect(output).toContain('filter="none"')
    expect(output).toContain('href="#user-content-icon"')
    expect(output).toContain('xlink:href="#user-content-icon"')
    expect(output).not.toContain('outside')
    expect(output).not.toContain('attacker.example')
    expect(output).not.toContain('file:///')
    expect(output).not.toContain('ms.svg')
  })

  it('preserves URL-free SVG clip-path, filter, and calc() color syntax while rejecting external URLs', async () => {
    const { sanitize, harden } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const [hardenFn, hardenOptions] = harden
    const output = String(
      await unified()
        .use(rehypeParse, { fragment: true })
        .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
        .use(rehypePrefixSvgReferences, schema.clobberPrefix)
        .use(hardenFn, hardenOptions)
        .use(rehypeStringify).process(String.raw`
          <svg>
            <defs><filter id="f" /></defs>
            <rect clip-path="inset(10%)" filter="blur(4px)"
              fill="color(srgb calc(0.2 + 0.3) 0.4 0.6 / calc(50% + 10%))"
              stroke="color(display-p3 calc((0.5 + 0.1) * 0.8) 0 0)" />
            <rect clip-path="circle(50%)" filter="drop-shadow(0 2px 4px rgba(0, 0, 0, 0.25)) brightness(1.1)"
              fill="rgb(calc(100 + 55) 0 0)" />
            <rect clip-path="ellipse(40% 25% at 50% 50%)" filter="url(#f) blur(2px)" />
            <rect clip-path="polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)" />
            <rect clip-path="inset(calc(10% + 4px) 5%) border-box" />
            <rect clip-path="path('M 0 0 L 10 10 Z')" />
            <rect clip-path="url(http://attacker.example/c.svg#c)" filter="url(http://attacker.example/f.svg#f)"
              fill="url(data:image/svg+xml,<svg/>)" stroke="\75rl(http://attacker.example/s.svg#s)"
              mask="url(data:image/svg+xml,<svg/>)" marker-end="url(http://attacker.example/m.svg#m)" />
            <rect clip-path="url(file:///outside/c.svg#c)" filter="url(file:///outside/f.svg#f)" />
            <rect clip-path="url(data:image/svg+xml,<svg/>)" filter="url(data:image/svg+xml,<svg/>)" />
            <rect clip-path="inset(url(file:///outside/x.svg#x))"
              filter="blur(4px) url(https://attacker.example/f.svg#f)" />
            <rect clip-path="inset(10%) url(file:///outside/x.svg#x)"
              filter="drop-shadow(0 2px 4px url(file:///outside/ds.svg#d))" />
            <rect clip-path="path('url(file:///outside/p.svg#p)')"
              filter="blur(calc(1 /*)) url(#*/http://attacker.example/f.svg#f)" />
            <rect fill="color(srgb calc(url(file:///outside/c.svg#c)) 0 0)" />
            <rect fill="color(srgb var(--evil) 0 0)" />
          </svg>
        `)
    )

    expect(output).toContain('<defs><filter id="user-content-f"></filter></defs>')
    expect(output).toContain('clip-path="inset(10%)"')
    expect(output).toContain('filter="blur(4px)"')
    expect(output).toContain('fill="color(srgb calc(0.2 + 0.3) 0.4 0.6 / calc(50% + 10%))"')
    expect(output).toContain('stroke="color(display-p3 calc((0.5 + 0.1) * 0.8) 0 0)"')
    expect(output).toContain('clip-path="circle(50%)"')
    expect(output).toContain('filter="drop-shadow(0 2px 4px rgba(0, 0, 0, 0.25)) brightness(1.1)"')
    expect(output).toContain('fill="rgb(calc(100 + 55) 0 0)"')
    expect(output).toContain('clip-path="ellipse(40% 25% at 50% 50%)"')
    expect(output).toContain('filter="url(#user-content-f) blur(2px)"')
    expect(output).toContain('clip-path="polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)"')
    expect(output).toContain('clip-path="inset(calc(10% + 4px) 5%) border-box"')
    expect(output).toContain('clip-path="path(&#x27;M 0 0 L 10 10 Z&#x27;)"')
    expect(output).not.toContain('attacker.example')
    expect(output).not.toContain('file:///')
    expect(output).not.toContain('outside')
    expect(output).not.toContain('data:image/svg+xml')
    expect(output).not.toContain('var(--evil)')
    expect(output).not.toContain('\\75rl')
  })

  it('preserves URL-free SVG color-mix() and light-dark() paint values while stripping disallowed payloads', async () => {
    const { sanitize, harden } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const [hardenFn, hardenOptions] = harden
    const pipeline = unified()
      .use(rehypeParse, { fragment: true })
      .use(sanitizeFn, createMarkdownSanitizeSchema(schema))
      .use(rehypePrefixSvgReferences, schema.clobberPrefix)
      .use(hardenFn, hardenOptions)
      .use(rehypeStringify)
    const output = String(
      await pipeline.process(`
        <svg>
          <defs><linearGradient id="g" /></defs>
          <rect fill="color-mix(in srgb, red 50%, blue)" />
          <rect stroke="color-mix(in oklch longer hue, #ff0000 30%, rgb(0 0 255 / 50%))" />
          <rect fill="color-mix(in display-p3, color(display-p3 1 0 0) calc(20% + 30%), transparent)" />
          <rect fill="url(#g) color-mix(in srgb, red 50%, blue)" />
          <rect fill="light-dark(#fff, #000)" />
          <rect fill="color-mix(in srgb, color-mix(in srgb, red, blue), white)" />
          <rect stroke="light-dark(color-mix(in srgb, red 50%, blue), color-mix(in srgb, #fff 80%, #000))" />
          <rect fill="color-mix(in oklch, light-dark(#fff, #000) 80%, transparent)" />
          <rect fill="url(#g) color-mix(in srgb, color-mix(in srgb, red, blue), white)" />
        </svg>
      `)
    )

    expect(output).toContain('fill="color-mix(in srgb, red 50%, blue)"')
    expect(output).toContain('stroke="color-mix(in oklch longer hue, #ff0000 30%, rgb(0 0 255 / 50%))"')
    expect(output).toContain('fill="color-mix(in display-p3, color(display-p3 1 0 0) calc(20% + 30%), transparent)"')
    expect(output).toContain('fill="url(#user-content-g) color-mix(in srgb, red 50%, blue)"')
    expect(output).toContain('fill="light-dark(#fff, #000)"')
    expect(output).toContain('fill="color-mix(in srgb, color-mix(in srgb, red, blue), white)"')
    expect(output).toContain(
      'stroke="light-dark(color-mix(in srgb, red 50%, blue), color-mix(in srgb, #fff 80%, #000))"'
    )
    expect(output).toContain('fill="color-mix(in oklch, light-dark(#fff, #000) 80%, transparent)"')
    expect(output).toContain('fill="url(#user-content-g) color-mix(in srgb, color-mix(in srgb, red, blue), white)"')

    const invalidPaints = [
      ['fill', 'color-mix()'],
      ['stroke', 'light-dark()'],
      ['fill', 'color-mix(in srgb, url(file:///outside/c.svg#c) 50%, blue)'],
      ['stroke', 'light-dark(url(https://attacker.example/a.svg#a), black)'],
      ['fill', 'color-mix(in srgb, var(--evil) 50%, blue)'],
      ['stroke', 'light-dark(var(--evil), #000)'],
      ['fill', 'color-mix(in srgb, env(safe-area-inset-top) 50%, blue)'],
      ['stroke', 'light-dark(env(safe-area-inset-top), #000)'],
      ['stroke', String.raw`\75rl(http://attacker.example/s.svg#s)`],
      ['stroke', String.raw`color-mix(in srgb, \75rl(http://attacker.example/s.svg#s), blue)`],
      ['fill', 'color-mix(in srgb, calc(1 /*)) url(#*/http://attacker.example/x), blue)'],
      ['stroke', 'color-mix(in srgb, red /* comment */, blue)'],
      ['fill', 'color-mix(in srgb, color-mix(), white)'],
      ['fill', 'color-mix(in srgb, color-mix(in srgb, url(file:///outside/c.svg#c), blue), white)'],
      ['stroke', 'light-dark(color-mix(in srgb, var(--evil), blue), #000)'],
      ['fill', 'color-mix(in srgb, light-dark(env(safe-area-inset-top), #000), white)'],
      [
        'stroke',
        String.raw`color-mix(in srgb, color-mix(in srgb, \75rl(http://attacker.example/s.svg#s), blue), white)`
      ],
      ['fill', 'color-mix(in srgb, color-mix(in srgb, red /* comment */, blue), white)'],
      ['fill', 'color-mix(in srgb, color-mix(in srgb, color-mix(in srgb, red, blue), white), black)']
    ]
    for (const [attr, value] of invalidPaints) {
      const output = String(await pipeline.process(`<svg><rect ${attr}="${value}" /></svg>`))
      expect(output, value).not.toContain(`${attr}=`)
      expect(output, value).toBe('<svg><rect></rect></svg>')
    }
  })
})

describe('additional link protocol injection', () => {
  it.each([false, true])('keeps injected knowledge hrefs (harden: %s)', async (withHarden) => {
    const { sanitize, harden } = defaultRehypePlugins as Record<string, any>
    const [sanitizeFn, schema] = sanitize
    const [hardenFn, hardenOptions] = harden
    const hrefs = ['zotero://select/items/Note', 'obsidian://new?vault=Notes', 'siyuan://blocks/Note']
    const html =
      hrefs.map((href) => `<a href="${href}">Note</a>`).join('') +
      '<a href="javascript:alert(1)">Bad</a><a href="file:///secret">Bad</a>' +
      '<img src="zotero://select/items/Note"><img src="data:image/png;base64,AA==">'
    for (const injected of [false, true]) {
      const extended = createMarkdownSanitizeSchema(
        schema,
        injected ? ['zotero', 'obsidian', 'siyuan', 'zotero'] : undefined
      )
      expect(extended.protocols?.src).toEqual(createMarkdownSanitizeSchema(schema).protocols?.src)
      expect(new Set(extended.protocols?.href).size).toBe(extended.protocols?.href?.length)
      const pipeline = unified().use(rehypeParse, { fragment: true }).use(sanitizeFn, extended)
      if (withHarden) pipeline.use(hardenFn, { ...hardenOptions, linkBlockPolicy: 'text-only' })
      const output = String(await pipeline.use(rehypeStringify).process(html))
      for (const href of hrefs) expect(output.includes(`href="${href}"`)).toBe(injected)
      expect(output).not.toContain('javascript:')
      expect(output).not.toContain('file:///')
      expect(output).not.toContain('src="zotero:')
      expect(output).toContain('src="data:image/png;base64,AA=="')
    }
  })
})
