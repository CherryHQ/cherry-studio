import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchRemoteBytesWithUrlMock = vi.hoisted(() => vi.fn())
const extractReadableMarkdownMock = vi.hoisted(() => vi.fn())

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    })
  }
}))

vi.mock('@main/utils/remoteFetch', () => ({
  fetchRemoteBytesWithUrl: fetchRemoteBytesWithUrlMock
}))

vi.mock('@main/services/readableContent', () => ({
  readableContentService: { extractReadableMarkdown: extractReadableMarkdownMock }
}))

import { fetchWebSearchContent } from '../fetchContent'

function htmlResponse(html: string, url = 'https://example.com/article') {
  return { body: Buffer.from(html), headers: { 'content-type': 'text/html; charset=utf-8' }, url }
}

describe('fetchWebSearchContent', () => {
  beforeEach(() => {
    fetchRemoteBytesWithUrlMock.mockReset()
    extractReadableMarkdownMock.mockReset()
    extractReadableMarkdownMock.mockResolvedValue({ title: '', content: '' })
  })

  it('keeps literal markup and indentation in fetched source code', async () => {
    const text = 'def page():\n    return "<script>start()</script>"\n'
    fetchRemoteBytesWithUrlMock.mockResolvedValue({
      body: Buffer.from(text),
      headers: { 'content-type': 'text/plain' },
      url: 'https://example.com/raw'
    })

    expect((await fetchWebSearchContent('https://example.com/raw')).content).toBe(text)
  })

  it('normalizes empty readability output to an empty string', async () => {
    fetchRemoteBytesWithUrlMock.mockResolvedValue(htmlResponse('<html><body><div></div></body></html>'))

    const result = await fetchWebSearchContent('https://example.com/article')

    expect(result).toEqual({
      title: 'https://example.com/article',
      url: 'https://example.com/article',
      content: '',
      sourceInput: 'https://example.com/article'
    })
  })

  it('parses fetched HTML in the shared worker and passes through the abort signal', async () => {
    const html = '<html><body><article><p>hello</p></article></body></html>'
    const controller = new AbortController()
    fetchRemoteBytesWithUrlMock.mockResolvedValue(htmlResponse(html))
    extractReadableMarkdownMock.mockResolvedValue({ title: 'Worker title', content: 'hello' })

    const result = await fetchWebSearchContent('https://example.com/article', { signal: controller.signal })

    expect(extractReadableMarkdownMock).toHaveBeenCalledWith(html, {
      baseUrl: 'https://example.com/article',
      signal: controller.signal
    })
    expect(result.title).toBe('Worker title')
    expect(result.content).toBe('hello')
  })

  it('follows a redirect and resolves page links against the final URL', async () => {
    // Mirrors fetchRemoteBytesWithUrl: hops are opt-in, and 0 turns any 3xx into an error.
    fetchRemoteBytesWithUrlMock.mockImplementation(async (_url: string, options: { maxRedirects?: number }) => {
      if (!options.maxRedirects) throw new Error('HTTP error: 301')
      return htmlResponse('<html><body><article><p>hello</p></article></body></html>', 'https://www.example.com/a/')
    })
    extractReadableMarkdownMock.mockResolvedValue({ title: 'Moved article', content: 'hello' })

    await expect(fetchWebSearchContent('https://example.com/article')).resolves.toMatchObject({
      title: 'Moved article',
      content: 'hello'
    })
    expect(extractReadableMarkdownMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ baseUrl: 'https://www.example.com/a/' })
    )
  })

  it('throws when fetching content fails', async () => {
    fetchRemoteBytesWithUrlMock.mockRejectedValue(new Error('HTTP error: 500'))

    await expect(fetchWebSearchContent('https://example.com/article')).rejects.toThrow('HTTP error: 500')
  })

  it('propagates remote fetch safety errors', async () => {
    fetchRemoteBytesWithUrlMock.mockRejectedValue(
      new Error('Unsafe remote url: local or private addresses are not allowed')
    )

    await expect(fetchWebSearchContent('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/local or private/)
  })

  it('propagates caller aborts from the shared worker', async () => {
    const abortError = Object.assign(new Error('request aborted'), { name: 'AbortError' })
    fetchRemoteBytesWithUrlMock.mockResolvedValue(
      htmlResponse('<html><body><article><p>hello</p></article></body></html>')
    )
    extractReadableMarkdownMock.mockRejectedValue(abortError)

    await expect(fetchWebSearchContent('https://example.com/article')).rejects.toBe(abortError)
  })
})
