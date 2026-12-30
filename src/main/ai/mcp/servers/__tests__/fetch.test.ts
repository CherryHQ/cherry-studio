import { beforeEach, describe, expect, it, vi } from 'vitest'

import { decodeRemoteDocument } from '@main/utils/decodeRemoteText'

const fetchRemoteTextMock = vi.hoisted(() => vi.fn())

vi.mock('@main/utils/remoteFetch', () => ({
  fetchRemoteDocument: fetchRemoteTextMock
}))

import { createFetchServer } from '../fetch'
import { callBuiltinTool, toolText } from './builtinMcpClient'

const callFetchTool = (name: string, args: Record<string, unknown>) => callBuiltinTool(createFetchServer, name, args)

describe('fetch MCP server', () => {
  beforeEach(() => {
    fetchRemoteTextMock.mockReset()
  })

  it('fetches HTML through the strict remote target helper with caller headers', async () => {
    fetchRemoteTextMock.mockResolvedValue({ text: '<html><body><h1>Hello</h1></body></html>', inputKind: 'html' })

    const result = await callFetchTool('fetch_html', {
      url: 'https://example.com/page',
      headers: { 'X-Test': 'yes' }
    })

    expect(result.isError).toBeFalsy()
    expect(toolText(result)).toBe('<html><body><h1>Hello</h1></body></html>')
    const [url, options] = fetchRemoteTextMock.mock.calls[0] as [string, { headers: Headers }]
    expect(url).toBe('https://example.com/page')
    expect(options.headers.get('X-Test')).toBe('yes')
  })

  it('follows a redirect instead of failing the tool call', async () => {
    // Mirrors fetchRemoteText: hops are opt-in, and 0 turns any 3xx into an error.
    fetchRemoteTextMock.mockImplementation(async (_url: string, options: { maxRedirects?: number }) => {
      if (!options.maxRedirects) throw new Error('HTTP error: 301')
      return { text: '<h1>Skill</h1>', inputKind: 'html' }
    })

    const result = await callFetchTool('fetch_html', { url: 'https://officecli.ai/SKILL.md' })

    expect(result.isError).toBeFalsy()
    expect(toolText(result)).toBe('<h1>Skill</h1>')
  })

  it.each(['fetch_markdown', 'fetch_txt'])('preserves literal text in %s', async (tool) => {
    const text = '# Setup\n\n    client.login(<token>)\n    client.run()\n'
    fetchRemoteTextMock.mockResolvedValue({ text, inputKind: 'text' })

    expect(toolText(await callFetchTool(tool, { url: 'https://example.com/raw' }))).toBe(text)
  })

  it('returns compact JSON, markdown and plain text renderings', async () => {
    fetchRemoteTextMock.mockResolvedValueOnce({ text: '{ "ok": true }', inputKind: 'text' })
    expect(toolText(await callFetchTool('fetch_json', { url: 'https://example.com/data.json' }))).toBe('{"ok":true}')

    const html =
      '<html><head><style>p{}</style></head><body><h1>Title</h1><script>x()</script><p>Body  text</p></body></html>'
    fetchRemoteTextMock.mockResolvedValueOnce({ text: html, inputKind: 'html' })
    expect(toolText(await callFetchTool('fetch_markdown', { url: 'https://example.com' }))).toBe(
      'Title\n=====\n\nBody text'
    )

    fetchRemoteTextMock.mockResolvedValueOnce({ text: html, inputKind: 'html' })
    expect(toolText(await callFetchTool('fetch_txt', { url: 'https://example.com' }))).toBe('TitleBody text')
  })

  it('reports fetch failures, unparsable JSON and invalid URLs as tool errors', async () => {
    fetchRemoteTextMock.mockRejectedValueOnce(new Error('HTTP error: 500'))
    const failed = await callFetchTool('fetch_html', { url: 'https://example.com' })
    expect(failed.isError).toBe(true)
    expect(toolText(failed)).toContain('HTTP error: 500')

    fetchRemoteTextMock.mockResolvedValueOnce({ text: 'not json', inputKind: 'text' })
    expect((await callFetchTool('fetch_json', { url: 'https://example.com' })).isError).toBe(true)

    const invalid = await callFetchTool('fetch_html', { url: 'not a url' })
    expect(invalid.isError).toBe(true)
    expect(fetchRemoteTextMock).toHaveBeenCalledTimes(2)
  })

  describe('fetch_txt Content-Type classification', () => {
    const yamlDocument = [
      'service:',
      '  name: demo',
      '  template: |',
      '    <div class="note">hello</div>',
      '    <script>alert(1)</script>',
      '    line 2'
    ].join('\n')

    it.each([
      'application/x-yaml',
      'application/x-yaml; charset=utf-8',
      'Application/X-YAML',
      'Application/X-YAML; charset=utf-8',
      'application/yaml',
      'application/vnd.oai.openapi+yaml',
      'text/plain'
    ])('returns YAML verbatim for %s', async (contentType) => {
      fetchRemoteTextMock.mockImplementationOnce(async () =>
        decodeRemoteDocument(Buffer.from(yamlDocument), contentType)
      )

      const result = await callFetchTool('fetch_txt', { url: 'https://example.com/config.yaml' })

      expect(result.isError).toBeFalsy()
      expect(toolText(result)).toBe(yamlDocument)
    })

    it('keeps HTML extraction for text/html, missing, malformed, and misdeclared Content-Type', async () => {
      const html =
        '<html><head><style>p{}</style></head><body><h1>Title</h1><script>x()</script><p>Body  text</p></body></html>'

      fetchRemoteTextMock.mockImplementationOnce(async () => decodeRemoteDocument(Buffer.from(html), 'text/html'))
      const htmlResult = await callFetchTool('fetch_txt', { url: 'https://example.com/page.html' })
      expect(htmlResult.isError).toBeFalsy()
      expect(toolText(htmlResult)).toBe('TitleBody text')

      fetchRemoteTextMock.mockImplementationOnce(async () => decodeRemoteDocument(Buffer.from(html), undefined))
      const missingResult = await callFetchTool('fetch_txt', { url: 'https://example.com/missing' })
      expect(missingResult.isError).toBeFalsy()
      expect(toolText(missingResult)).toBe('TitleBody text')

      fetchRemoteTextMock.mockImplementationOnce(async () => decodeRemoteDocument(Buffer.from(html), 'not a mime type'))
      const malformedResult = await callFetchTool('fetch_txt', { url: 'https://example.com/malformed' })
      expect(malformedResult.isError).toBeFalsy()
      expect(toolText(malformedResult)).toBe('TitleBody text')

      fetchRemoteTextMock.mockImplementationOnce(async () =>
        decodeRemoteDocument(Buffer.from(yamlDocument), 'text/html')
      )
      const misdeclaredResult = await callFetchTool('fetch_txt', { url: 'https://example.com/wrong-type.yaml' })
      expect(misdeclaredResult.isError).toBeFalsy()
      expect(toolText(misdeclaredResult)).toBe('service: name: demo template: | hello line 2')
    })
  })
})
