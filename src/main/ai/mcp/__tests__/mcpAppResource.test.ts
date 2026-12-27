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

  describe('color scheme', () => {
    const prepare = (text: string) => prepareMcpAppResource([{ ...resource, text }], uri).html
    const colorScheme = (document: Document) =>
      document.head.querySelector('meta[name="color-scheme"]')?.getAttribute('content')

    it.each([
      ['a fragment', '<main>Board</main>'],
      ['a document without a head', '<!doctype html><html lang="en"><body class="app">Board</body></html>'],
      [
        'a full document',
        '<!DOCTYPE html>\n<html lang="en"><head data-app="1"><title>Board</title></head><body></body></html>'
      ],
      ['a comment before the doctype', '<!-- built <head> --><!doctype html><p>Board</p>'],
      ['the words only inside a script', `<!doctype html><script>'<meta name="color-scheme" content="light">'</script>`]
    ])('lets an app that declares none follow the host theme: %s', (_name, text) => {
      const before = new JSDOM(text).window.document
      const after = new JSDOM(prepare(text)).window.document

      expect(colorScheme(after)).toBe('light dark')
      expect(after.compatMode).toBe(before.compatMode)
      after.head.querySelector('meta[name="color-scheme"]')?.remove()
      expect(after.documentElement.outerHTML).toBe(before.documentElement.outerHTML)
    })

    it.each([
      '<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light"></head></html>',
      '<META NAME="Color-Scheme" CONTENT="only light"><p>Board</p>'
    ])("keeps the app's own declaration: %s", (text) => {
      expect(prepare(text)).toBe(text)
    })
  })
})
