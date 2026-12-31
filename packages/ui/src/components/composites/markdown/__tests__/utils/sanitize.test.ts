import type { Element, Root } from 'hast'
import rehypeParse from 'rehype-parse'
import rehypeStringify from 'rehype-stringify'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'

import {
  createMarkdownSanitizeSchema,
  defaultMarkdownRehypePlugins as defaultRehypePlugins,
  rehypePrefixSvgReferences
} from '../..'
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
