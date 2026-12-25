import { describe, expect, it } from 'vitest'

import { extractHtmlText, KnowledgeHtmlReader } from '../KnowledgeHtmlReader'

describe('KnowledgeHtmlReader', () => {
  it('strips script, style, xml, and head subtrees including nested tags', async () => {
    const html = [
      '<html>',
      '<head><title>Hidden Title</title><style>body { color: red; }</style></head>',
      '<body>',
      '<script>const x = "<p>not text</p>";</script>',
      '<xml><meta><item>ignored</item></meta></xml>',
      '<article><h1>Heading</h1><p>Visible paragraph.</p></article>',
      '</body>',
      '</html>'
    ].join('')

    const text = await extractHtmlText(html)

    expect(text).toBe('Heading\n\nVisible paragraph.')
    expect(text).not.toContain('Hidden Title')
    expect(text).not.toContain('color: red')
    expect(text).not.toContain('not text')
    expect(text).not.toContain('ignored')
  })

  it('extracts body text when HTML5 omits the closing head tag', async () => {
    const html =
      '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Hidden Title</title><style>.a{color:red}</style><body><h1>Heading</h1><p>Visible body text.</p></body></html>'

    const text = await extractHtmlText(html)

    expect(text).toBe('Heading\n\nVisible body text.')
    expect(text).not.toContain('Hidden Title')
    expect(text).not.toContain('color:red')
  })

  it('keeps escaped markup entities intact', async () => {
    const text = await extractHtmlText('<p>Write &lt;div&gt; to start a block.</p>')
    expect(text).toBe('Write &lt;div&gt; to start a block.')
  })

  it('separates table cells with spaces and preserves block boundaries', async () => {
    const html = '<table><tr><th>Name</th><th>Value</th></tr><tr><td>Alpha</td><td>42</td></tr></table>'
    const text = await extractHtmlText(html)
    expect(text).toBe('Name Value\n\nAlpha 42')
  })

  it('parses a 5.2 MB / 11,304-heading HTML document quickly without blocking the event loop', async () => {
    const sectionBody = 'Lorem ipsum dolor sit amet consectetur adipiscing elit. '.repeat(7)
    const section = `<h2>Section Heading</h2><p>${sectionBody}</p>\n`
    const html = `<html><head><style>.h{color:blue}</style></head><body>${section.repeat(11_304)}</body></html>`
    expect(Buffer.byteLength(html, 'utf8')).toBeGreaterThan(4_500_000)

    let eventLoopTickedDuringParse = false
    const start = performance.now()
    const parsePromise = extractHtmlText(html)
    setImmediate(() => {
      eventLoopTickedDuringParse = true
    })
    const text = await parsePromise
    const elapsedMs = performance.now() - start

    expect(eventLoopTickedDuringParse).toBe(true)
    expect(elapsedMs).toBeLessThan(2_000)
    expect(text).toContain('Section Heading')
    expect(text).toContain('Lorem ipsum dolor sit amet')
    expect(text).not.toContain('color:blue')
  })

  it('rejects immediately when given an already-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled before parse'))

    await expect(extractHtmlText('<p>hello</p>', controller.signal)).rejects.toThrow('cancelled before parse')
  })

  it('aborts mid-parse for large HTML documents', async () => {
    const html = `<p>${'chunk '.repeat(200_000)}</p>`
    const controller = new AbortController()
    const reader = new KnowledgeHtmlReader(controller.signal)

    const parsePromise = reader.loadDataAsContent(new TextEncoder().encode(html))
    setImmediate(() => controller.abort(new Error('cancelled mid-parse')))

    await expect(parsePromise).rejects.toThrow('cancelled mid-parse')
  })
})
