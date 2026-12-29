import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../readableContentWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')

  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker(`${process.cwd()}/src/main/services/readableContent/readableContentWorker.ts`, {
        ...options,
        execArgv: ['--require', 'tsx/cjs']
      })
  }
})

import { ReadableContentService } from '../ReadableContentService'

const ARTICLE_HTML = `
  <!doctype html>
  <html>
    <head><title>Example article</title></head>
    <body>
      <nav>Navigation outside the article</nav>
      <article>
        <h1>Readable headline</h1>
        <p>The primary sentence is extracted from the article body.</p>
      </article>
      <footer>Footer outside the article</footer>
    </body>
  </html>
`

describe('ReadableContentService integration', () => {
  let service: ReadableContentService

  beforeEach(() => {
    service = new ReadableContentService()
  })

  it('extracts a title and readable markdown in a real worker', async () => {
    await expect(service.extractReadableMarkdown(ARTICLE_HTML)).resolves.toEqual({
      title: 'Example article',
      content: expect.stringContaining('The primary sentence is extracted from the article body.')
    })
  })

  it('resolves relative links against the fetched page URL', async () => {
    const { content } = await service.extractReadableMarkdown(
      `<article><p>The guide continues on the <a href="install">installation page</a> and in the
        <a href="/faq">FAQ</a>, which together cover every supported setup in detail.</p></article>`,
      { baseUrl: 'https://docs.example.com/guide/intro' }
    )

    expect(content).toContain('(https://docs.example.com/guide/install)')
    expect(content).toContain('(https://docs.example.com/faq)')
  })

  it('preserves which limit a value belongs to when an article table has empty cells', async () => {
    const { content } = await service.extractReadableMarkdown(`
      <article><p>The table lists minimum and maximum parcel weights for each shipping class.</p>
        <table><thead><tr><th>Class</th><th>Minimum</th><th>Maximum</th></tr></thead><tbody>
          <tr><td>Priority</td><td>125</td><td></td></tr>
          <tr><td>Economy</td><td></td><td>125</td></tr>
        </tbody></table>
      </article>`)

    expect(content).toContain(
      '| Class | Minimum | Maximum |\n| --- | --- | --- |\n| Priority | 125 |  |\n| Economy |  | 125 |'
    )
  })

  it('cleans and truncates preview text in a real worker', async () => {
    const body = `![hero](https://example.com/hero.png)\n[Visible](https://example.com/link)\nhttps://hidden.test --- ${'x'.repeat(110)}`

    await expect(service.extractPreviewText(body, { inputKind: 'text', maxLength: 100 })).resolves.toBe(
      `Visible ${'x'.repeat(92)}...`
    )
  })

  it('keeps astral characters whole when truncating preview text', async () => {
    const preview = await service.extractPreviewText(`${'a'.repeat(99)}😀tail`, {
      inputKind: 'text',
      maxLength: 100
    })

    expect(preview).toBe(`${'a'.repeat(99)}...`)
    expect(preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it.each([
    ['title and list', '<title>Foo</title><ul><li>Hello</li></ul>'],
    ['preformatted text', '<pre>Hello</pre>'],
    ['plain text', 'Hello']
  ])('extracts preview text from %s input through the HTML parser', async (_name, source) => {
    await expect(service.extractPreviewText(source, { inputKind: 'html', maxLength: 100 })).resolves.toBe('Hello')
  })

  it('keeps the main event loop responsive while parsing large HTML', async () => {
    const paragraph = '<p>Readable worker regression content.</p>'
    const html = `<!doctype html><html><body><article>${paragraph.repeat(10_000)}</article></body></html>`
    let settled = false

    const extraction = service.extractReadableMarkdown(html).finally(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(settled).toBe(false)
    await expect(extraction).resolves.toMatchObject({
      content: expect.stringContaining('Readable worker regression content')
    })
  })

  it('keeps the main event loop responsive while cleaning adversarial preview text', async () => {
    const token = '![unclosed'
    const source = token.repeat(Math.ceil((1024 * 1024) / token.length))
    let settled = false

    const extraction = service.extractPreviewText(source, { inputKind: 'text', maxLength: 100 }).finally(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(settled).toBe(false)
    await expect(extraction).resolves.toHaveLength(103)
  })
})
