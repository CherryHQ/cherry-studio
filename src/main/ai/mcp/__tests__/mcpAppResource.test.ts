import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { prepareMcpAppResource } from '../mcpAppResource'

const uri = 'ui://test/board'
const resource = {
  name: 'Board',
  uri,
  text: '<main>Board</main>',
  mimeType: 'text/html;profile=mcp-app',
  serverId: 'test',
  serverName: 'Test'
}

describe('prepareMcpAppResource', () => {
  it('keeps script sources and direct network destinations separate', () => {
    const prepared = prepareMcpAppResource(
      [
        {
          ...resource,
          _meta: {
            ui: {
              csp: {
                resourceDomains: ['https://static.example.com'],
                connectDomains: ['https://api.example.com'],
                frameDomains: ['https://frame.example.com']
              }
            }
          }
        }
      ],
      uri
    )

    expect(prepared.csp.split('; ')).toEqual(
      expect.arrayContaining([
        "script-src 'unsafe-inline' https://static.example.com",
        'connect-src https://api.example.com',
        "frame-src 'none'",
        "form-action 'none'"
      ])
    )
    expect(prepared.origins).toEqual(['https://static.example.com', 'https://api.example.com'])
  })

  it('does not load a legacy MIME type, the wrong URI, or ambiguous resources', () => {
    expect(() => prepareMcpAppResource([{ ...resource, mimeType: 'text/html+skybridge' }], uri)).toThrow()
    expect(() => prepareMcpAppResource([resource], 'ui://test/other')).toThrow()
    expect(() => prepareMcpAppResource([resource, resource], uri)).toThrow()
  })

  it('rejects wildcard and non-HTTPS network declarations', () => {
    for (const origin of [
      'https://*.example.com',
      'http://example.com',
      'https://127.0.0.1',
      'https://a.example.com/path'
    ]) {
      expect(() =>
        prepareMcpAppResource([{ ...resource, _meta: { ui: { csp: { connectDomains: [origin] } } } }], uri)
      ).toThrow()
    }
  })

  describe('dark canvas', () => {
    const prepare = (text: string) =>
      new JSDOM(prepareMcpAppResource([{ ...resource, text }], uri).html).window.document
    const hasDarkCanvas = (document: Document) => {
      const css = document.head.querySelector('style')!.textContent
      const [, selector] = /^@layer [\w-]+\{@media \(prefers-color-scheme:dark\)\{(.+)\{color-scheme:dark\}\}\}$/.exec(
        css
      )!
      return document.documentElement.matches(selector)
    }

    it.each([
      ['a fragment', '<main>Board</main>'],
      ['a document without a head', '<!doctype html><html lang="en"><body class="app">Board</body></html>'],
      [
        'a full document',
        '<!DOCTYPE html>\n<html lang="en"><head data-app="1"><style>p{margin:0}</style></head><body></body></html>'
      ],
      ['a comment before the doctype', '<!-- built <head> --><!doctype html><p>Board</p>'],
      ['a comment that ends in --!>', '<!-- built --!><!doctype html><p>Board</p>'],
      [
        'a > inside an attribute',
        `<!doctype html><html data-a="1>0" data-b='>'><head></head><body>Board</body></html>`
      ],
      ['a header element', '<!doctype html><header>Board</header>']
    ])('adds its style first and changes nothing else: %s', (_name, text) => {
      const before = new JSDOM(text).window.document
      const after = prepare(text)

      expect(after.compatMode).toBe(before.compatMode)
      expect(after.head.firstElementChild?.textContent).toContain('@layer cherry-mcp-app')
      after.head.firstElementChild?.remove()
      expect(after.documentElement.outerHTML).toBe(before.documentElement.outerHTML)
    })

    it.each([
      '<html data-theme="dark">',
      '<html class="app dark">',
      '<body data-color-mode="dark" data-dark-theme="dark">'
    ])('covers an app that marks itself dark: %s', (text) => {
      expect(hasDarkCanvas(prepare(text))).toBe(true)
    })

    it.each([
      '<div style="background:#fff">Issue created successfully</div>',
      '<body data-color-mode="light"><div class="dark">Board</div>'
    ])('leaves an app alone that does not: %s', (text) => {
      expect(hasDarkCanvas(prepare(text))).toBe(false)
    })

    it("yields to the app's own declaration, also one added by a script", () => {
      expect(hasDarkCanvas(prepare('<META NAME="Color-Scheme" CONTENT="light"><body class="dark">'))).toBe(false)

      const document = prepare('<body class="dark">')
      const meta = Object.assign(document.createElement('meta'), { name: 'color-scheme', content: 'light' })
      document.head.append(meta)
      expect(hasDarkCanvas(document)).toBe(false)
    })
  })
})
